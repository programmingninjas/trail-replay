import { randomUUID } from 'node:crypto';
import { openAsBlob } from 'node:fs';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Express } from 'express';
import { PMTiles, TileType } from 'pmtiles';
import type { Bounds, RegionalImagery } from './replay.js';

const imagery = 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless_3857/default/GoogleMapsCompatible';
const maxBytes = 200_000_000;
const maxTileBytes = 1_000_000;

export async function readRegionalImagery(path: string, endpoint: string): Promise<RegionalImagery | undefined> {
  try {
    const file = await openAsBlob(path);
    const archive = new PMTiles({
      getKey: () => path,
      getBytes: async (offset, length) => ({ data: await file.slice(offset, offset + length).arrayBuffer() }),
    });
    const header = await archive.getHeader();
    if (![TileType.Jpeg, TileType.Png, TileType.Webp, TileType.Avif].includes(header.tileType) || !header.numAddressedTiles) {
      throw new Error('Expected a nonempty PMTiles raster archive');
    }
    const metadata = await archive.getMetadata() as { attribution?: unknown };
    const attribution = typeof metadata.attribution === 'string' ? metadata.attribution.trim() : '';
    if (!attribution) throw new Error('The imagery archive needs an attribution in its metadata');
    const bounds: Bounds = [header.minLon, header.minLat, header.maxLon, header.maxLat];
    return { archive: endpoint, bounds, maxZoom: header.maxZoom, attribution };
  } catch (error) {
    // openAsBlob reports a generic error when the optional file is absent.
    if (await stat(path).catch(() => undefined)) console.warn('Could not load regional satellite imagery:', error);
    return undefined;
  }
}

export function registerSatellite(app: Express, directory: string) {
  const pending = new Map<string, Promise<Buffer>>();
  const waiting: (() => void)[] = [];
  let active = 0;
  let writes = 0;
  let trimming = false;

  async function trim() {
    if (trimming) return;
    trimming = true;
    try {
      const names = (await readdir(directory)).filter((name) => /^\d+-\d+-\d+\.jpg$/.test(name));
      const tiles: { path: string; size: number; mtime: number }[] = [];
      for (let i = 0; i < names.length; i += 32) {
        await Promise.all(names.slice(i, i + 32).map(async (name) => {
          const path = join(directory, name);
          const file = await stat(path).catch(() => undefined);
          if (file) tiles.push({ path, size: file.size, mtime: file.mtimeMs });
        }));
      }
      let bytes = tiles.reduce((sum, tile) => sum + tile.size, 0);
      if (bytes <= maxBytes) return;
      tiles.sort((a, b) => a.mtime - b.mtime);
      for (const tile of tiles) {
        if (bytes <= maxBytes) break;
        await rm(tile.path, { force: true });
        bytes -= tile.size;
      }
    } finally {
      trimming = false;
    }
  }

  async function fetchTile(z: number, x: number, y: number) {
    if (active >= 4) {
      if (waiting.length >= 80) throw new Error('Satellite request queue is full');
      await new Promise<void>((ready) => waiting.push(ready));
    } else {
      active++;
    }
    try {
      const response = await fetch(`${imagery}/${z}/${y}/${x}.jpg`, {
        signal: AbortSignal.timeout(7000),
        headers: { 'User-Agent': 'TrailReplay/0.1 (local GPX replay)' },
      });
      if (!response.ok || !response.headers.get('content-type')?.startsWith('image/jpeg')
        || Number(response.headers.get('content-length')) > maxTileBytes) {
        await response.body?.cancel();
        throw new Error('Satellite tile unavailable');
      }
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length > maxTileBytes || data[0] !== 255 || data[1] !== 216) throw new Error('Invalid satellite tile');
      return data;
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  }

  async function tile(z: number, x: number, y: number) {
    const key = `${z}-${x}-${y}`;
    const path = join(directory, key + '.jpg');
    const cached = await readFile(path).catch(() => undefined);
    if (cached) return cached;
    const existing = pending.get(key);
    if (existing) return existing;
    const request = (async () => {
      const data = await fetchTile(z, x, y);
      const partial = path + '.' + randomUUID() + '.tmp';
      try {
        await mkdir(directory, { recursive: true });
        await writeFile(partial, data);
        await rename(partial, path);
        if (++writes % 64 === 1) void trim().catch(() => {});
      } catch {
        await rm(partial, { force: true }).catch(() => {});
      }
      return data;
    })().finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }

  app.get('/imagery/:z/:x/:y', async (req, res) => {
    const { z, x, y } = req.params;
    if (![z, x, y].every((value) => /^\d{1,5}$/.test(value))) {
      res.sendStatus(404);
      return;
    }
    const zoom = Number(z);
    const column = Number(x);
    const row = Number(y);
    if (zoom > 14 || column >= 2 ** zoom || row >= 2 ** zoom) {
      res.sendStatus(404);
      return;
    }
    try {
      const data = await tile(zoom, column, row);
      res.set('Cache-Control', 'public, max-age=86400').type('image/jpeg').send(data);
    } catch {
      res.set('Cache-Control', 'no-store').sendStatus(503);
    }
  });
}
