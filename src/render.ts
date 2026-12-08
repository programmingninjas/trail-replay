import '@fontsource/dm-sans/latin-500.css';
import '@fontsource/dm-sans/latin-700.css';
import 'maplibre-gl/dist/maplibre-gl.css';
import '@fontsource/barlow-condensed/latin-700.css';
import './style.css';
import { createScene } from './map.js';
import { telemetryDisplay } from './telemetry.js';
import type { Scene } from './replay.js';

declare global {
  interface Window {
    replayScene?: Scene;
    replayRender?: { ready: Promise<void>; frame: (progress: number) => Promise<void> };
  }
}

if (window.replayScene) {
  const scene = window.replayScene;
  const map = createScene(document.querySelector<HTMLElement>('#render-map')!, scene, false,
    telemetryDisplay(document.querySelector<HTMLElement>('#render-telemetry')!));
  const credits = document.querySelector<HTMLElement>('#render-credit-detail')!;
  const terrainCredit = document.querySelector<HTMLElement>('#render-terrain-credit')!;
  terrainCredit.textContent = scene.pack.terrainAttribution ? ` · ${scene.pack.terrainAttribution}` : '';
  terrainCredit.hidden = !terrainCredit.textContent;
  const globalImagery = scene.basemap === 'satellite' && !scene.imagery?.standalone;
  document.querySelector<HTMLElement>('#render-satellite-credit')!.hidden = !globalImagery;
  const regionalCredit = document.querySelector<HTMLElement>('#render-regional-credit')!;
  regionalCredit.textContent = scene.basemap === 'satellite' ? scene.imagery?.attribution ?? '' : '';
  regionalCredit.hidden = !regionalCredit.textContent;
  window.replayRender = {
    ready: Promise.all([map.ready, document.fonts.ready]).then(() => {}),
    frame: (progress) => {
      credits.hidden = progress < 0.90;
      return map.capture(progress);
    },
  };
}
