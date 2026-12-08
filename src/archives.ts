import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Bounds, MapPack } from './replay.js';

const baseUrl = process.env.BASEMAP_ARCHIVE_URL || 'https://data.source.coop/protomaps/openstreetmap/v4.pmtiles';
const terrainUrl = process.env.TERRAIN_ARCHIVE_URL || 'https://download.mapterhorn.com/planet.pmtiles';
const maxTransfer = 100_000_000;
const maxCache = 1_000_000_000;
const extractTimeout = 3 * 60_000;
const worldEdge = 85.05112878;
const demoBounds: Bounds = [7.71, 46.58, 8.01, 46.80];

export const demoPack: MapPack = {
  base: '/demo/base.pmtiles',
  terrain: '/demo/terrain.pmtiles',
  bounds: demoBounds,
  baseMaxZoom: 13,
  terrainMaxZoom: 12,
  terrainAttribution: '© swisstopo',
};

export class MapSetupError extends Error {}

interface PackMetadata {
  bounds: Bounds;
  baseMaxZoom: number;
  terrainMaxZoom: number;
}

type Progress = (progress: number, message: string) => void;

export function extractBounds([west, south, east, north]: Bounds): Bounds {
  const latitudePad = 0.12;
  const latitude = Math.max(Math.abs(south), Math.abs(north));
  const longitudePad = latitudePad / Math.cos(latitude * Math.PI / 180);
  const cell = 0.05;
  return [
    Math.max(-180, Math.floor((west - longitudePad) / cell) * cell),
    Math.max(-worldEdge, Math.floor((south - latitudePad) / cell) * cell),
    Math.min(180, Math.ceil((east + longitudePad) / cell) * cell),
    Math.min(worldEdge, Math.ceil((north + latitudePad) / cell) * cell),
  ].map((value) => Number(value.toFixed(8))) as Bounds;
}

function pmtiles(args: string[], report?: (percent: number) => void) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(process.env.PMTILES_BIN || 'pmtiles', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: extractTimeout,
    });
    let output = '';
    function capture(chunk: string) {
      output = (output + chunk).slice(-16_384);
      const matches = [...chunk.matchAll(/fetching chunks\s+(\d+)%/g)];
      if (matches.length) report?.(Number(matches.at(-1)![1]));
    }
    child.stdout.setEncoding('utf8').on('data', capture);
    child.stderr.setEncoding('utf8').on('data', capture);
    child.once('error', (error: NodeJS.ErrnoException) => {
      const message = error.code === 'ENOENT'
        ? 'The host needs the PMTiles command. See the setup instructions.'
        : 'Could not start the map download. Try again.';
      reject(new MapSetupError(message));
    });
    child.once('close', (code) => {
      if (code === 0) {
        resolve(output);
        return;
      }
      const message = /x509:|failed to verify certificate/i.test(output)
        ? 'The host could not verify the map provider’s certificate. Check the host’s certificate store and retry.'
        : 'The map archive did not respond. Check the host’s internet connection and retry.';
      reject(new MapSetupError(message));
    });
  });
}

function transferBytes(output: string) {
  const estimate = output.match(/Extract transferred ([\d.]+)\s*(B|kB|MB|GB|TB)/);
  if (!estimate) throw new MapSetupError('The map download size could not be checked. Verify the host’s PMTiles version.');
  return Number(estimate[1]) * 1000 ** ['B', 'kB', 'MB', 'GB', 'TB'].indexOf(estimate[2]);
}

function mapPack(key: string, metadata: PackMetadata): MapPack {
  return {
    base: `/maps/${key}/base.pmtiles`,
    terrain: `/maps/${key}/terrain.pmtiles`,
    ...metadata,
  };
}

export function createArchiveStore(directory: string, inUse: (key: string) => boolean) {
  const pending = new Map<string, { result: Promise<MapPack>; listeners: Set<Progress> }>();
  let pruning = Promise.resolve();

  async function trimCache() {
    const entries = await readdir(directory, { withFileTypes: true });
    const archives = [];
    let total = 0;
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{24}$/.test(entry.name)) continue;
      const path = join(directory, entry.name);
      const sizes = await Promise.all(['base.pmtiles', 'terrain.pmtiles', 'pack.json'].map((name) => stat(join(path, name)))).catch(() => undefined);
      if (!sizes) continue;
      const size = sizes[0].size + sizes[1].size;
      total += size;
      archives.push({ key: entry.name, path, size, used: sizes[2].mtimeMs });
    }
    archives.sort((a, b) => a.used - b.used);
    for (const archive of archives) {
      if (total <= maxCache) break;
      if (pending.has(archive.key) || inUse(archive.key)) continue;
      await rm(archive.path, { recursive: true, force: true });
      total -= archive.size;
    }
  }

  async function download(key: string, bounds: Bounds, progress: Progress) {
    await mkdir(directory, { recursive: true });
    const destination = join(directory, key);
    const manifest = join(destination, 'pack.json');
    const cached = await readFile(manifest, 'utf8').catch(() => undefined);
    if (cached) {
      const now = new Date();
      await utimes(manifest, now, now);
      return mapPack(key, JSON.parse(cached) as PackMetadata);
    }

    if (bounds[2] - bounds[0] > 30 || bounds[3] - bounds[1] > 20) {
      throw new MapSetupError('This route covers a very large area. Split it into shorter tracks and try again.');
    }
    const staging = await mkdtemp(join(directory, 'work-'));
    try {
      const extract = (url: string, filename: string, zoom: number, extra: string[] = [], report?: (percent: number) => void) =>
        pmtiles(['extract', url, join(staging, filename), `--bbox=${bounds.join(',')}`, `--maxzoom=${zoom}`, ...extra], report);

      for (const [baseMaxZoom, terrainMaxZoom] of [[15, 12], [14, 12], [13, 12], [11, 11], [9, 9]]) {
        progress(0.08, 'Checking map download size');
        const estimates = await Promise.allSettled([
          extract(baseUrl, 'base.pmtiles', baseMaxZoom, ['--dry-run']),
          extract(terrainUrl, 'terrain.pmtiles', terrainMaxZoom, ['--dry-run']),
        ]);
        const bytes = estimates.map((estimate) => {
          if (estimate.status === 'rejected') throw estimate.reason;
          return transferBytes(estimate.value);
        });
        if (bytes[0] + bytes[1] > maxTransfer) continue;
        if (bytes.some((size) => size === 0)) {
          throw new MapSetupError('The map archive has no coverage for this route.');
        }

        const downloaded = [0, 0];
        const total = bytes[0] + bytes[1];
        const report = (index: number) => (percent: number) => {
          downloaded[index] = Math.max(downloaded[index], percent / 100);
          const portion = (downloaded[0] * bytes[0] + downloaded[1] * bytes[1]) / total;
          progress(0.12 + portion * 0.84, 'Downloading map and terrain');
        };
        progress(0.12, 'Downloading map and terrain');
        const downloads = await Promise.allSettled([
          extract(baseUrl, 'base.pmtiles', baseMaxZoom, [], report(0)),
          extract(terrainUrl, 'terrain.pmtiles', terrainMaxZoom, [], report(1)),
        ]);
        for (const result of downloads) {
          if (result.status === 'rejected') throw result.reason;
        }
        const [baseHeader, terrainHeader] = await Promise.all(['base.pmtiles', 'terrain.pmtiles'].map(async (name) =>
          JSON.parse(await pmtiles(['show', join(staging, name), '--header-json'])) as { maxzoom: number }));
        const metadata = { bounds, baseMaxZoom: baseHeader.maxzoom, terrainMaxZoom: terrainHeader.maxzoom };
        await writeFile(join(staging, 'pack.json'), JSON.stringify(metadata));
        await rename(staging, destination);
        pruning = pruning.then(trimCache).catch(() => {});
        return mapPack(key, metadata);
      }
      throw new MapSetupError('This route needs too much map data. Split it into shorter tracks and try again.');
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  async function prepare(routeBounds: Bounds, progress: Progress) {
    const bounds = extractBounds(routeBounds);
    const key = createHash('sha256').update(JSON.stringify([baseUrl, terrainUrl, bounds, 2])).digest('hex').slice(0, 24);
    let current = pending.get(key);
    if (!current) {
      const listeners = new Set<Progress>();
      const result = download(key, bounds, (value, message) => {
        for (const listener of listeners) listener(value, message);
      }).finally(() => pending.delete(key));
      current = { result, listeners };
      pending.set(key, current);
    }
    current.listeners.add(progress);
    try {
      return await current.result;
    } finally {
      current.listeners.delete(progress);
    }
  }

  return { prepare };
}
