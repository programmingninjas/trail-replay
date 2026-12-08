import '@fontsource/barlow-condensed/latin-700.css';
import '@fontsource/dm-sans/latin-500.css';
import '@fontsource/dm-sans/latin-700.css';
import 'maplibre-gl/dist/maplibre-gl.css';
import './style.css';
import { createScene, hasSatellite } from './map.js';
import { telemetryDisplay } from './telemetry.js';
import { distanceBetween, DURATION, MAX_GPX_BYTES } from './replay.js';
import type { Activity, Basemap, ReplayStatus, Scene, Status } from './replay.js';

function element<T extends HTMLElement>(id: string) {
  return document.getElementById(id)! as T;
}

const uploader = element<HTMLInputElement>('file');
const dropzone = element<HTMLButtonElement>('dropzone');
const demo = element<HTMLButtonElement>('demo');
const retry = element<HTMLButtonElement>('retry');
const play = element<HTMLButtonElement>('play');
const reset = element<HTMLButtonElement>('reset-view');
const overview = element<HTMLButtonElement>('overview');
const satellite = element<HTMLButtonElement>('satellite-view');
const terrain = element<HTMLButtonElement>('terrain-view');
const seek = element<HTMLInputElement>('seek');
const previewSpeed = element<HTMLSelectElement>('preview-speed');
const elapsed = element<HTMLOutputElement>('elapsed');
const profilePanel = element('profile');
const exportButton = element<HTMLButtonElement>('export');
const download = element<HTMLAnchorElement>('download');
const mapMessage = element('map-message');
const mapCredits = element('map-credits');
const updateTelemetry = telemetryDisplay(element('telemetry'));
let player: ReturnType<typeof createScene> | undefined;
let currentScene: Scene | undefined;
let replayId: string | undefined;
let failedMapId: string | undefined;
let currentDemo = true;
let loading = false;
let exporting = false;
let animation = 0;
let seconds = 0;

async function request(path: string, options?: RequestInit): Promise<ReplayStatus> {
  const response = await fetch(path, options);
  const body = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(body?.message || 'Could not reach the Trail Replay host. Try again.');
  return body as ReplayStatus;
}

function showStatus(area: 'import' | 'export', status?: Status) {
  const feedback = element(area + '-feedback');
  const text = element(area + '-status');
  const progress = element<HTMLProgressElement>(area + '-progress');
  feedback.hidden = !status;
  text.classList.toggle('error', status?.state === 'failed');
  const percent = status?.state === 'working' && status.progress > 0 ? ` · ${Math.floor(status.progress * 100)}%` : '';
  const message = (status?.message || '') + percent;
  if (text.textContent !== message) text.textContent = message;
  progress.hidden = status?.state !== 'working';
  if (status?.progress) progress.value = status.progress;
  else progress.removeAttribute('value');
}

function errorStatus(error: unknown): Status {
  return { state: 'failed', progress: 0, message: error instanceof Error ? error.message : 'Something went wrong. Try again.' };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function position(time: number) {
  seconds = Math.min(Math.max(time, 0), DURATION);
  const progress = seconds / DURATION;
  seek.value = String(seconds);
  const fill = `${progress * 100}%`;
  seek.style.setProperty('--replay-progress', fill);
  const display = `0:${String(Math.floor(seconds)).padStart(2, '0')}`;
  if (elapsed.value !== display) elapsed.value = display;
  seek.setAttribute('aria-valuetext', `${Math.floor(seconds)} of ${DURATION} seconds`);
  const distanceProgress = player?.show(progress) ?? progress;
  profilePanel.style.setProperty('--replay-progress', `${distanceProgress * 100}%`);
}

function pause() {
  cancelAnimationFrame(animation);
  animation = 0;
  play.classList.remove('playing');
  play.setAttribute('aria-label', 'Play replay');
}

function start() {
  if (!player) return;
  if (seconds >= DURATION) position(0);
  let previousFrame = performance.now();
  play.classList.add('playing');
  play.setAttribute('aria-label', 'Pause replay');
  function tick(now: number) {
    const interval = Math.min(100, Math.max(0, now - previousFrame));
    previousFrame = now;
    position(seconds + interval / 1000 * Number(previewSpeed.value));
    if (seconds < DURATION) animation = requestAnimationFrame(tick);
    else pause();
  }
  animation = requestAnimationFrame(tick);
}

function refreshControls() {
  play.disabled = !player || !replayId;
  seek.disabled = play.disabled;
  previewSpeed.disabled = play.disabled;
  reset.disabled = play.disabled;
  overview.disabled = play.disabled;
  satellite.disabled = !replayId || loading || exporting;
  terrain.disabled = satellite.disabled;
  satellite.setAttribute('aria-pressed', String(player?.basemap === 'satellite'));
  terrain.setAttribute('aria-pressed', String(player?.basemap === 'terrain'));
  exportButton.disabled = !replayId || loading || exporting;
  dropzone.disabled = loading || exporting;
  demo.disabled = dropzone.disabled;
  demo.hidden = currentDemo && Boolean(replayId);
  retry.hidden = !failedMapId || loading;
}

function elevationProfile(activity: Activity) {
  const canvas = element<HTMLCanvasElement>('elevation');
  profilePanel.hidden = activity.elevationGain === undefined;
  if (profilePanel.hidden) return;
  let minimum = Infinity;
  let maximum = -Infinity;
  let at = 0;
  const profile = activity.segments.map((segment) => segment.map((point, index) => {
    if (index) at += distanceBetween(segment[index - 1].coordinate, point.coordinate);
    const elevation = point.elevation;
    if (elevation !== undefined) {
      minimum = Math.min(minimum, elevation);
      maximum = Math.max(maximum, elevation);
    }
    return { distance: at, elevation };
  }));
  const context = canvas.getContext('2d');
  if (!context) return;
  canvas.width = 620;
  canvas.height = 154;
  const baseline = canvas.height - 4;
  const height = baseline - 7;
  const css = getComputedStyle(document.documentElement);
  const gradient = context.createLinearGradient(0, 0, 0, baseline);
  gradient.addColorStop(0, css.getPropertyValue('--color-plot-top').trim());
  gradient.addColorStop(1, css.getPropertyValue('--color-plot-bottom').trim());
  const area = new Path2D();
  const line = new Path2D();
  const guides = new Path2D();
  for (const y of [7, 7 + height / 2, baseline]) {
    guides.moveTo(0, y);
    guides.lineTo(canvas.width, y);
  }
  context.lineWidth = 1.5;
  context.strokeStyle = css.getPropertyValue('--color-plot-guide').trim();
  context.stroke(guides);
  for (const segment of profile) {
    let lastX: number | undefined;
    for (const point of segment) {
      if (point.elevation === undefined) {
        if (lastX !== undefined) {
          area.lineTo(lastX, baseline);
          area.closePath();
        }
        lastX = undefined;
        continue;
      }
      const x = point.distance / activity.distance * canvas.width;
      const y = 7 + (1 - (point.elevation - minimum) / Math.max(1, maximum - minimum)) * height;
      if (lastX === undefined) {
        line.moveTo(x, y);
        area.moveTo(x, baseline);
      } else {
        line.lineTo(x, y);
      }
      area.lineTo(x, y);
      lastX = x;
    }
    if (lastX !== undefined) {
      area.lineTo(lastX, baseline);
      area.closePath();
    }
  }
  context.fillStyle = gradient;
  context.fill(area);
  context.lineWidth = 4;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.strokeStyle = css.getPropertyValue('--color-accent').trim();
  context.stroke(line);
  const low = Math.round(minimum).toLocaleString();
  const high = Math.round(maximum).toLocaleString();
  element('elevation-range').textContent = `${low}–${high} m`;
  canvas.setAttribute('aria-label', `Route elevation profile, from ${low} to ${high} metres`);
}

async function renderMap(scene: Scene, basemap: Basemap) {
  player?.remove();
  player = undefined;
  mapCredits.hidden = true;
  mapMessage.textContent = basemap === 'satellite' ? 'Loading satellite imagery' : 'Loading terrain map';
  mapMessage.hidden = false;
  download.hidden = true;
  exportButton.hidden = false;
  showStatus('export');
  try {
    player = createScene(element('map'), { ...scene, basemap }, true, updateTelemetry);
    await player.ready;
  } catch (error) {
    console.error(error);
    player?.remove();
    player = undefined;
    throw new Error('The 3D map could not load. Try again in a browser with WebGL enabled.');
  }
  mapCredits.hidden = false;
  const terrainCredit = element('terrain-credit');
  terrainCredit.textContent = scene.pack.terrainAttribution ? ` · ${scene.pack.terrainAttribution}` : '';
  terrainCredit.hidden = !terrainCredit.textContent;
  element('satellite-credit').hidden = basemap !== 'satellite' || scene.imagery?.standalone === true;
  const regionalCredit = element('regional-credit');
  regionalCredit.textContent = basemap === 'satellite' ? scene.imagery?.attribution ?? '' : '';
  regionalCredit.hidden = !regionalCredit.textContent;
  mapMessage.hidden = true;
  const pace = element('pace-mode');
  pace.textContent = player.recordedPace ? 'Recorded pace' : 'Even pace';
  pace.hidden = false;
  position(seconds);
}

async function openScene(id: string, scene: Scene, isDemo: boolean) {
  pause();
  replayId = undefined;
  refreshControls();
  const { activity } = scene;
  element('distance-value').textContent = (activity.distance / 1000).toFixed(2);
  element('distance-unit').hidden = false;
  element('gain-value').textContent = activity.elevationGain === undefined
    ? '—' : Math.round(activity.elevationGain).toLocaleString();
  element('gain-unit').hidden = activity.elevationGain === undefined;
  elevationProfile(activity);
  seconds = 0;
  await renderMap(scene, scene.imagery && await hasSatellite(scene) ? 'satellite' : 'terrain');
  currentScene = scene;
  replayId = id;
  currentDemo = isDemo;
  const link = new URL(window.location.href);
  if (isDemo) link.searchParams.delete('replay');
  else link.searchParams.set('replay', id);
  history.replaceState(null, '', link);
}

async function switchBasemap(basemap: Basemap) {
  if (!currentScene || loading || exporting || player?.basemap === basemap) return;
  pause();
  loading = true;
  refreshControls();
  try {
    if (basemap === 'satellite' && !(await hasSatellite(currentScene))) {
      showStatus('import', errorStatus(new Error('Satellite imagery is unavailable right now. The terrain map is still available.')));
      return;
    }
    await renderMap(currentScene, basemap);
    showStatus('import');
  } catch (error) {
    showStatus('import', errorStatus(error));
  } finally {
    loading = false;
    refreshControls();
  }
}

async function loadReplay(path: string, isDemo: boolean, file?: File, restore = false) {
  if (loading || exporting) return;
  loading = true;
  failedMapId = undefined;
  refreshControls();
  try {
    if (!isDemo) showStatus('import', { state: 'working',
      message: restore ? 'Opening your replay' : file ? 'Reading your GPX' : 'Retrying map download', progress: 0 });
    const options: RequestInit = { method: restore ? 'GET' : 'POST' };
    if (file) {
      options.headers = { 'Content-Type': 'application/gpx+xml' };
      options.body = file;
    }
    let result = await request(path, options);
    while (result.preparation.state === 'working') {
      showStatus('import', result.preparation);
      await wait(900);
      result = await request(`/api/replays/${result.id}`);
    }
    if (result.preparation.state === 'failed') {
      failedMapId = result.id;
      showStatus('import', result.preparation);
    } else if (result.scene) {
      await openScene(result.id, result.scene, isDemo);
      showStatus('import');
    }
  } catch (error) {
    const status = errorStatus(error);
    showStatus('import', status);
    if (!player) {
      mapMessage.textContent = status.message;
      mapMessage.hidden = false;
    }
  } finally {
    loading = false;
    refreshControls();
  }
}

function importFile(file: File) {
  if (loading || exporting) return;
  failedMapId = undefined;
  refreshControls();
  if (!/\.gpx$/i.test(file.name)) {
    showStatus('import', errorStatus(new Error('Choose a file with the .gpx extension.')));
  } else if (file.size > MAX_GPX_BYTES) {
    showStatus('import', errorStatus(new Error('Choose a GPX file smaller than 10 MB.')));
  } else {
    void loadReplay('/api/replays', false, file);
  }
}

async function beginExport() {
  if (!replayId || !player || exporting || loading) return;
  const id = replayId;
  const query = `basemap=${player.basemap}`;
  exporting = true;
  refreshControls();
  showStatus('export', { state: 'working', message: 'Starting the video renderer', progress: 0 });
  try {
    let result = await request(`/api/replays/${id}/export?${query}`, { method: 'POST' });
    while (result.export?.state === 'working') {
      showStatus('export', result.export);
      await wait(1200);
      result = await request(`/api/replays/${id}?summary=1&${query}`);
    }
    showStatus('export', result.export);
    if (result.export?.state === 'ready') {
      download.href = `/api/replays/${id}/video?${query}`;
      download.hidden = false;
      exportButton.hidden = true;
      download.focus();
    }
  } catch (error) {
    showStatus('export', errorStatus(error));
  } finally {
    exporting = false;
    refreshControls();
  }
}

dropzone.addEventListener('click', () => uploader.click());
uploader.addEventListener('change', () => {
  const file = uploader.files?.[0];
  if (file) importFile(file);
  uploader.value = '';
});
dropzone.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (!dropzone.disabled) dropzone.classList.add('dragging');
});
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragging'));
dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  dropzone.classList.remove('dragging');
  const file = event.dataTransfer?.files[0];
  if (file) importFile(file);
});
demo.addEventListener('click', () => { void loadReplay('/api/replays/demo', true); });
retry.addEventListener('click', () => {
  if (failedMapId) void loadReplay(`/api/replays/${failedMapId}/retry`, false);
});
play.addEventListener('click', () => { if (animation) pause(); else start(); });
reset.addEventListener('click', () => { pause(); position(seconds); });
overview.addEventListener('click', () => { pause(); player?.overview(); });
satellite.addEventListener('click', () => { void switchBasemap('satellite'); });
terrain.addEventListener('click', () => { void switchBasemap('terrain'); });
seek.addEventListener('input', () => { pause(); position(Number(seek.value)); });
exportButton.addEventListener('click', () => { void beginExport(); });
const requestedReplay = new URLSearchParams(window.location.search).get('replay');
if (requestedReplay && /^[0-9a-f-]{36}$/i.test(requestedReplay)) {
  void loadReplay(`/api/replays/${requestedReplay}`, false, undefined, true).then(() => {
    if (!replayId && !failedMapId) void loadReplay('/api/replays/demo', true);
  });
} else {
  void loadReplay('/api/replays/demo', true);
}
