import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import express from 'express';
import type { ErrorRequestHandler, Request } from 'express';
import { createArchiveStore, demoPack, MapSetupError } from './archives.js';
import { exportVideo } from './export-video.js';
import { GpxError, parseGpx } from './gpx.js';
import { MAX_GPX_BYTES } from './replay.js';
import type { Activity, Basemap, MapPack, ReplayStatus, Scene, Status } from './replay.js';
import { readRegionalImagery, registerSatellite } from './satellite.js';

const app = express();
const files = resolve('dist/client');
const demoDirectory = resolve('demo');
const data = resolve(process.env.TRAIL_REPLAY_DATA || '.data');
const cache = join(data, 'maps');
const imageryDirectory = join(data, 'imagery');
const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || '127.0.0.1';
const temporary = await mkdtemp(join(tmpdir(), 'trail-replay-'));
const demoActivity = parseGpx(await readFile(join(demoDirectory, 'harder-kulm.gpx')));
const [demoImagery, regionalImagery] = await Promise.all([
  readRegionalImagery(join(demoDirectory, 'imagery.pmtiles'), '/demo/imagery.pmtiles'),
  readRegionalImagery(join(imageryDirectory, 'region.pmtiles'), '/imagery/region.pmtiles'),
]);
const demoScene: Scene = {
  activity: demoActivity, pack: demoPack,
  imagery: demoImagery && { ...demoImagery, standalone: true },
};
const expiry = 60 * 60_000;

interface Replay {
  status: ReplayStatus;
  activity: Activity;
  exports?: Partial<Record<Basemap, Status>>;
  touched: number;
}

const replays = new Map<string, Replay>();
const archives = createArchiveStore(cache, (key) => {
  return [...replays.values()].some(({ status }) => status.scene?.pack.base === `/maps/${key}/base.pmtiles`);
});
let runningExport: string | undefined;

const video = (id: string, basemap: Basemap) => join(temporary, id + '-' + basemap + '.mp4');
const working = (message: string) => ({ state: 'working' as const, progress: 0, message });
const ready = (message: string) => ({ state: 'ready' as const, progress: 1, message });
const failed = (message: string) => ({ state: 'failed' as const, progress: 0, message });

function getReplay(req: Request) {
  const id = req.params.id;
  const replay = typeof id === 'string' ? replays.get(id) : undefined;
  if (replay) replay.touched = Date.now();
  return replay;
}

function basemapFor(req: Request): Basemap | undefined {
  const mode = req.query.basemap;
  if (mode === 'satellite') return 'satellite';
  if (mode === 'terrain' || mode === undefined) return 'terrain';
  return undefined;
}

function statusFor(replay: Replay, basemap: Basemap, summary: boolean): ReplayStatus {
  const { id, preparation, scene } = replay.status;
  return { id, preparation, scene: summary ? undefined : scene, export: replay.exports?.[basemap] };
}

function makeScene(activity: Activity, pack: MapPack): Scene {
  const [west, south, east, north] = activity.bounds;
  const imagery = regionalImagery?.bounds;
  if (imagery && west <= imagery[2] && south <= imagery[3] && east >= imagery[0] && north >= imagery[1]) {
    return { activity, pack, imagery: regionalImagery };
  }
  return { activity, pack };
}

async function prepare(replay: Replay) {
  replay.status.preparation = working('Preparing your map');
  try {
    const pack = await archives.prepare(replay.activity.bounds, (progress, message) => {
      replay.status.preparation = { state: 'working', progress, message };
    });
    replay.status.scene = makeScene(replay.activity, pack);
    replay.status.preparation = ready('Map ready');
  } catch (error) {
    if (!(error instanceof MapSetupError)) console.error('Map preparation failed:', error);
    replay.status.preparation = failed(error instanceof MapSetupError ? error.message : 'Could not prepare this map. Try again.');
  }
}

function expireIdle() {
  const cutoff = Date.now() - expiry;
  for (const [id, replay] of replays) {
    if (replay.touched >= cutoff || replay.status.preparation.state === 'working' || runningExport === id) continue;
    replays.delete(id);
    void rm(video(id, 'terrain'), { force: true }).catch(() => {});
    void rm(video(id, 'satellite'), { force: true }).catch(() => {});
  }
}

function isPreparingLimitReached() {
  return [...replays.values()].filter(({ status }) => status.preparation.state === 'working').length >= 2;
}

const sweeper = setInterval(expireIdle, 60_000);
sweeper.unref();

app.disable('x-powered-by');
app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const origin = req.get('origin');
  if (req.method === 'POST' && (req.get('sec-fetch-site') === 'cross-site'
    || (origin && origin !== `http://${req.get('host')}` && origin !== `https://${req.get('host')}`))) {
    res.status(403).json({ message: 'Open Trail Replay directly and try again.' });
    return;
  }
  next();
});

app.get('/health', (_req, res) => { res.json({ ok: true }); });
if (regionalImagery) {
  app.get(regionalImagery.archive, (_req, res, next) => {
    res.sendFile('region.pmtiles', { root: imageryDirectory }, (error) => { if (error) next(error); });
  });
}
registerSatellite(app, imageryDirectory);
app.use('/demo', express.static(demoDirectory, { immutable: true, maxAge: '1d', index: false }));
app.get('/maps/:key/:asset', (req, res, next) => {
  if (!/^[a-f0-9]{24}$/.test(req.params.key) || !['base.pmtiles', 'terrain.pmtiles'].includes(req.params.asset)) {
    res.sendStatus(404);
    return;
  }
  const path = join(req.params.key, req.params.asset);
  res.sendFile(path, { root: cache, immutable: true, maxAge: '1d' }, (error) => { if (error) next(error); });
});

app.post('/api/replays/demo', (_req, res) => {
  expireIdle();
  if (replays.size >= 24) {
    res.status(503).json({ message: 'This host is busy. Try again shortly.' });
    return;
  }
  const id = randomUUID();
  const status: ReplayStatus = { id, preparation: ready('Map ready'), scene: demoScene };
  replays.set(id, { status, activity: demoActivity, touched: Date.now() });
  res.status(201).json(status);
});

app.post('/api/replays', express.raw({ type: 'application/gpx+xml', limit: MAX_GPX_BYTES, inflate: false }), (req, res) => {
  expireIdle();
  if (!Buffer.isBuffer(req.body)) {
    res.status(400).json({ message: 'Choose a GPX file to import.' });
    return;
  }
  if (replays.size >= 24 || isPreparingLimitReached()) {
    res.status(503).json({ message: 'This host is preparing other maps. Try again shortly.' });
    return;
  }
  const activity = parseGpx(req.body);
  const id = randomUUID();
  const replay: Replay = { status: { id, preparation: working('Preparing your map') }, activity, touched: Date.now() };
  replays.set(id, replay);
  void prepare(replay);
  res.status(202).json(replay.status);
});

app.get('/api/replays/:id', (req, res) => {
  const replay = getReplay(req);
  const mode = basemapFor(req);
  if (!mode) res.status(400).json({ message: 'Choose a supported map view.' });
  else if (replay) res.json(statusFor(replay, mode, req.query.summary === '1'));
  else res.status(404).json({ message: 'This replay expired. Import the GPX again.' });
});

app.post('/api/replays/:id/retry', (req, res) => {
  const replay = getReplay(req);
  if (!replay) {
    res.status(404).json({ message: 'This replay expired. Import the GPX again.' });
    return;
  }
  if (replay.status.preparation.state === 'failed') {
    if (isPreparingLimitReached()) {
      res.status(503).json({ message: 'This host is preparing other maps. Try again shortly.' });
      return;
    }
    void prepare(replay);
  }
  res.status(202).json(replay.status);
});

app.post('/api/replays/:id/export', (req, res) => {
  const mode = basemapFor(req);
  if (!mode) {
    res.status(400).json({ message: 'Choose a supported map view.' });
    return;
  }
  const replay = getReplay(req);
  if (!replay) {
    res.status(404).json({ message: 'This replay expired. Import the GPX again.' });
    return;
  }
  const { scene, id } = replay.status;
  if (!scene) {
    res.status(409).json({ message: 'Wait for the map before exporting.' });
    return;
  }
  const exports = replay.exports ??= {};
  if (exports[mode]?.state === 'ready' || (exports[mode]?.state === 'working' && runningExport === id)) {
    res.json(statusFor(replay, mode, true));
    return;
  }
  if (runningExport) {
    res.status(409).json({ message: 'Another video is exporting. Try again when it finishes.' });
    return;
  }
  runningExport = id;
  exports[mode] = working('Starting the video renderer');
  const renderOrigin = `http://127.0.0.1:${port}`;
  void exportVideo(`${renderOrigin}/render.html`, { ...scene, basemap: mode }, video(id, mode), (progress, message) => {
    exports[mode] = { state: 'working', progress, message };
  }).then(() => {
    exports[mode] = ready('Your MP4 is ready');
  }).catch((error: unknown) => {
    console.error('Video export failed:', error);
    exports[mode] = failed('Video export failed. Try again or check the host’s FFmpeg and Chromium setup.');
  }).finally(() => {
    replay.touched = Date.now();
    runningExport = undefined;
  });
  res.status(202).json(statusFor(replay, mode, true));
});

app.get('/api/replays/:id/video', (req, res) => {
  const replay = getReplay(req);
  const mode = basemapFor(req);
  if (!mode || replay?.exports?.[mode]?.state !== 'ready') {
    res.status(404).json({ message: 'This video is not available.' });
    return;
  }
  const filename = replay.activity.title.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 70).toLowerCase();
  res.download(video(replay.status.id, mode), `${filename || 'trail-replay'}.mp4`);
});

app.use(express.static(files, { index: 'index.html' }));
const errorHandler: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }
  if (error instanceof GpxError) {
    res.status(422).json({ message: error.message });
    return;
  }
  if (error.type === 'entity.too.large') {
    res.status(413).json({ message: 'Upload a GPX file smaller than 10 MB.' });
    return;
  }
  if (error.status && error.status < 500) {
    res.status(error.status).json({ message: 'Could not read the requested file.' });
    return;
  }
  console.error('Request failed:', error);
  res.status(500).json({ message: 'Trail Replay could not complete this request.' });
};
app.use(errorHandler);

const server = app.listen(port, host, () => console.log(`Trail Replay is available at http://${host}:${port}`));

function shutdown() {
  server.close();
  void rm(temporary, { recursive: true, force: true }).catch(() => {}).finally(() => process.exit());
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
