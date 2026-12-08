import { Map as MapLibreMap, Marker, NavigationControl, addProtocol, setWorkerCount, setWorkerUrl } from 'maplibre-gl';
import type { LayerSpecification, StyleSpecification } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { Protocol } from 'pmtiles';
import { flyover } from './camera.js';
import { DURATION, HEIGHT, WIDTH } from './replay.js';
import type { Basemap, Scene, Telemetry } from './replay.js';

const protocol = new Protocol();
setWorkerUrl(workerUrl);
setWorkerCount(2);
addProtocol('pmtiles', protocol.tile);

function token(name: string) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export async function hasSatellite({ activity, imagery }: Scene) {
  const [longitude, latitude] = activity.segments[0][0].coordinate;
  if (imagery) {
    const [west, south, east, north] = imagery.bounds;
    if (longitude >= west && longitude <= east && latitude >= south && latitude <= north) return true;
    if (imagery.standalone) return false;
  }
  const z = 13;
  const scale = 2 ** z;
  const x = Math.min(scale - 1, Math.floor((longitude + 180) / 360 * scale));
  const y = Math.max(0, Math.min(scale - 1,
    Math.floor((1 - Math.asinh(Math.tan(latitude * Math.PI / 180)) / Math.PI) / 2 * scale)));
  try {
    const response = await fetch(`/imagery/${z}/${x}/${y}`, { signal: AbortSignal.timeout(4200) });
    await response.body?.cancel();
    return response.ok && response.headers.get('content-type')?.includes('image/jpeg') === true;
  } catch {
    return false;
  }
}

function mapStyle(scene: Scene): StyleSpecification {
  const { pack, activity, imagery } = scene;
  const satellite = scene.basemap === 'satellite';
  const regional = satellite && imagery;
  const globalImagery = satellite && !imagery?.standalone;
  const color = (name: string) => token('--color-map-' + name);
  const placePaint = (haloWidth: number) => ({
    'text-color': color(satellite ? 'satellite-place' : 'label'),
    'text-halo-color': color(satellite ? 'satellite-place-halo' : 'label-halo'),
    'text-halo-width': satellite ? 2.6 : haloWidth,
    'text-halo-blur': satellite ? 0.35 : 0,
  });
  const url = (path: string) => 'pmtiles://' + new URL(path, window.location.origin).href;
  const land: LayerSpecification = {
    id: 'landcover', type: 'fill', source: 'cover', 'source-layer': 'landcover',
    paint: { 'fill-color': ['match', ['get', 'kind'],
      'forest', color('forest'), 'farmland', color('farmland'), 'urban_area', color('built'),
      'glacier', color('snow'), 'barren', color('rock'), ['grassland', 'scrub'], color('grass'), color('land')],
      'fill-opacity': ['interpolate', ['linear'], ['zoom'], 7, 0.78, 12, 0.34],
    },
  };
  const routeLayout = { 'line-cap': 'round', 'line-join': 'round' } as const;
  const roadCasing: LayerSpecification = {
    id: 'road-casing', type: 'line', source: 'base', 'source-layer': 'roads', minzoom: 13,
    filter: ['in', ['get', 'kind'], ['literal', ['highway', 'major_road', 'medium_road', 'minor_road']]],
    layout: routeLayout,
    paint: { 'line-color': color('road-outline'),
      'line-opacity': ['interpolate', ['linear'], ['zoom'], 13, 0, 16, 0.62],
      'line-width': ['interpolate', ['linear'], ['zoom'], 13, 1.8, 17,
        ['match', ['get', 'kind'], 'minor_road', 5.1, 7.4]] },
  };
  return {
    version: 8,
    transition: { duration: 0, delay: 0 },
    sources: {
      base: { type: 'vector', url: url(pack.base), bounds: pack.bounds, maxzoom: pack.baseMaxZoom },
      cover: { type: 'vector', url: url(pack.base), bounds: pack.bounds, maxzoom: 7 },
      terrain: { type: 'raster-dem', url: url(pack.terrain), encoding: 'terrarium',
        tileSize: 512, bounds: pack.bounds, maxzoom: pack.terrainMaxZoom },
      relief: { type: 'raster-dem', url: url(pack.terrain), encoding: 'terrarium',
        tileSize: 512, bounds: pack.bounds, maxzoom: pack.terrainMaxZoom },
      route: {
        type: 'geojson',
        data: { type: 'Feature', properties: {}, geometry: {
          type: 'MultiLineString', coordinates: activity.segments.map((segment) => segment.map((point) => point.coordinate)),
        } },
      },
      ...(globalImagery ? { satellite: { type: 'raster' as const,
        tiles: [window.location.origin + '/imagery/{z}/{x}/{y}'], tileSize: 256, maxzoom: 14 } } : {}),
      ...(regional ? { 'regional-satellite': { type: 'raster' as const,
        url: url(regional.archive), tileSize: 256, bounds: regional.bounds } } : {}),
    },
    terrain: { source: 'terrain', exaggeration: 1.08 },
    layers: [
      { id: 'ground', type: 'background', paint: { 'background-color': color('land') } },
      land,
      { id: 'local-land-cover', type: 'fill', source: 'base', 'source-layer': 'landuse', minzoom: 8,
        paint: { 'fill-color': ['match', ['get', 'kind'],
          ['forest', 'wood'], color('forest'), ['farmland', 'orchard'], color('farmland'),
          ['grass', 'meadow', 'scrub', 'park'], color('grass'), 'wetland', color('wetland'),
          'bare_rock', color('rock'), 'glacier', color('snow'), ['sand', 'beach'], color('sand'),
          ['residential', 'commercial', 'industrial'], color('built'), 'transparent'],
          'fill-opacity': ['match', ['get', 'kind'], ['wood', 'forest', 'glacier', 'bare_rock'], 0.84, 0.58] } },
      { id: 'buildings', type: 'fill', source: 'base', 'source-layer': 'buildings',
        minzoom: 12, paint: { 'fill-color': color('building'), 'fill-outline-color': color('building-outline'),
          'fill-opacity': ['interpolate', ['linear'], ['zoom'], 12, 0.28, 16, 0.82] } },
      { id: 'hillshade', type: 'hillshade', source: 'relief',
        paint: { 'hillshade-exaggeration': ['interpolate', ['linear'], ['zoom'], 11, 0.39, 15.8, 0.07],
          'hillshade-shadow-color': color('shade'),
          'hillshade-highlight-color': color('highlight'), 'hillshade-accent-color': color('accent'),
          'hillshade-illumination-anchor': 'map', 'hillshade-illumination-direction': 315 } },
      { id: 'water', type: 'fill', source: 'base', 'source-layer': 'water',
        filter: ['==', ['geometry-type'], 'Polygon'], paint: { 'fill-color': color('water') } },
      { id: 'streams', type: 'line', source: 'base', 'source-layer': 'water',
        filter: ['==', ['geometry-type'], 'LineString'], paint: { 'line-color': color('river'), 'line-width': 1.1,
          'line-opacity': ['match', ['get', 'kind_detail'], 'river', 0.82, 0.50] } },
      ...(globalImagery ? [{ id: 'satellite-imagery', type: 'raster' as const, source: 'satellite',
        paint: { 'raster-fade-duration': 0, 'raster-contrast': 0.06, 'raster-saturation': 0.04 } }] : []),
      ...(regional ? [{ id: 'regional-imagery', type: 'raster' as const, source: 'regional-satellite',
        paint: { 'raster-fade-duration': 0 } }] : []),
      ...(satellite ? [] : [roadCasing]),
      { id: 'side-streets', type: 'line', source: 'base', 'source-layer': 'roads', minzoom: 11.5,
        filter: ['in', ['get', 'kind'], ['literal', ['minor_road', 'path']]],
        layout: routeLayout, paint: { 'line-color': color(satellite ? 'road-satellite' : 'road'),
          'line-opacity': satellite ? 0.23 : ['interpolate', ['linear'], ['zoom'], 12, 0.58, 15.5, 1],
          'line-width': satellite ? ['interpolate', ['linear'], ['zoom'], 11.5, 0.4, 15, 1.5]
            : ['interpolate', ['linear'], ['zoom'], 11.5, 0.4, 13, 0.95, 17, 3.7] } },
      { id: 'roads', type: 'line', source: 'base', 'source-layer': 'roads', minzoom: 7,
        filter: ['in', ['get', 'kind'], ['literal', ['highway', 'major_road', 'medium_road']]],
        layout: routeLayout, paint: { 'line-color': color(satellite ? 'road-satellite' : 'road'),
          'line-opacity': satellite ? 0.36 : ['interpolate', ['linear'], ['zoom'], 12, 0.83, 15.5, 1],
          'line-width': satellite ? ['interpolate', ['linear'], ['zoom'], 7, 0.5, 14, 1.75]
            : ['interpolate', ['linear'], ['zoom'], 7, 0.5, 13, 1.65, 17, 5.7] } },
      { id: 'trail-outline', type: 'line', source: 'route', layout: routeLayout,
        paint: { 'line-color': color('trail-outline'), 'line-opacity': 0.85,
          'line-width': ['interpolate', ['linear'], ['zoom'], 9, 5.75, 15, 8.75] } },
      { id: 'trail', type: 'line', source: 'route', layout: routeLayout,
        paint: { 'line-color': color('trail'), 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 3, 15, 6] } },
      { id: 'places', type: 'symbol', source: 'base', 'source-layer': 'places', minzoom: 7,
        filter: ['all', ['has', 'name'], ['in', ['get', 'kind_detail'], ['literal', ['city', 'town', 'village']]]],
        layout: { 'text-field': ['get', 'name'], 'text-font': ['sans-serif'],
          'text-size': satellite ? 24 : ['interpolate', ['linear'], ['zoom'], 8, 11, 14, 15],
          'symbol-sort-key': ['coalesce', ['get', 'min_zoom'], 12], 'text-padding': 7 },
        paint: placePaint(1.35) },
      { id: 'neighbourhoods', type: 'symbol', source: 'base', 'source-layer': 'places', minzoom: 12.3,
        filter: ['all', ['has', 'name'], ['in', ['get', 'kind'], ['literal', ['neighbourhood', 'macrohood']]]],
        layout: { 'text-field': ['get', 'name'], 'text-font': ['sans-serif'],
          'text-size': satellite ? 30 : ['interpolate', ['linear'], ['zoom'], 12.3, 12, 16, 17],
          'text-padding': satellite ? 13 : 8 },
        paint: placePaint(1.25) },
      { id: 'landmark-names', type: 'symbol', source: 'base', 'source-layer': 'pois', minzoom: 12.8,
        filter: ['all', ['has', 'name'], ['in', ['get', 'kind'], ['literal', ['peak', 'viewpoint', 'landmark', 'station', 'park']]]],
        layout: { visibility: satellite ? 'none' : 'visible',
          'text-field': ['concat', '• ', ['get', 'name']], 'text-font': ['sans-serif'], 'text-size': 11, 'text-padding': 8 },
        paint: { 'text-color': color(satellite ? 'imagery-label' : 'label'),
          'text-halo-color': color(satellite ? 'imagery-halo' : 'label-halo'), 'text-halo-width': 1.25 } },
      { id: 'lake-labels', type: 'symbol', source: 'base', 'source-layer': 'water', minzoom: 8,
        filter: ['all', ['has', 'name'], ['==', ['geometry-type'], 'Point'], ['any',
          ['==', ['get', 'kind'], 'lake'], ['in', ['get', 'kind_detail'], ['literal', ['lake', 'reservoir']]]]],
        layout: { 'text-field': ['get', 'name'], 'text-font': ['sans-serif'], 'text-size': 12, 'text-padding': 6 },
        paint: { 'text-color': color(satellite ? 'imagery-label' : 'water-label'),
          'text-halo-color': color(satellite ? 'imagery-halo' : 'water'), 'text-halo-width': 1.2 } },
    ],
  };
}

export function createScene(container: HTMLElement, scene: Scene, interactive: boolean, onTelemetry?: (value: Telemetry) => void) {
  const { activity } = scene;
  const { frame, timeline } = flyover(activity);
  const basemap: Basemap = scene.basemap ?? 'terrain';
  const [west, south, east, north] = activity.bounds;
  const zoom = basemap === 'satellite' ? 14.45 : 16;
  const satellitePitch = basemap === 'satellite' ? 46 : undefined;
  const padding = { top: Math.round(HEIGHT * 0.24), right: 0, bottom: 0, left: 0 };
  const preview = interactive ? container.parentElement : null;
  function scalePreview(stage: HTMLElement) {
    const scale = Math.max(1, stage.getBoundingClientRect().width) / WIDTH;
    container.style.setProperty('--preview-scale', String(scale));
    return Math.min(1, scale * window.devicePixelRatio);
  }
  if (preview) {
    // Keep the same camera projection and label placement as the video at any display size.
    container.style.width = `${WIDTH}px`;
    container.style.height = `${HEIGHT}px`;
  }
  const first = frame(0);
  const map = new MapLibreMap({
    container,
    style: mapStyle(scene),
    center: first.location.coordinate,
    zoom: zoom - first.widen,
    pitch: satellitePitch ?? first.pitch,
    bearing: first.bearing,
    interactive,
    attributionControl: false,
    fadeDuration: 0,
    renderWorldCopies: false,
    minZoom: interactive ? 3 : 0,
    maxZoom: 17,
    maxPitch: 64,
    pixelRatio: preview ? scalePreview(preview) : undefined,
    canvasContextAttributes: { antialias: true },
  });
  map.setPadding(padding);
  const markerElement = document.createElement('div');
  markerElement.className = 'route-marker';
  markerElement.setAttribute('aria-hidden', 'true');
  const marker = new Marker({ element: markerElement, opacityWhenCovered: '1', subpixelPositioning: true })
    .setLngLat(first.location.coordinate).addTo(map);
  const telemetryInterval = 0.8 / DURATION;
  let sampledSpeed: number | undefined;
  let speedStep = -1;
  let speedSegment = -1;
  function reportTelemetry(progress: number, location: typeof first.location) {
    if (!onTelemetry) return;
    const step = progress >= 1 ? Infinity : Math.floor(progress / telemetryInterval);
    if (step !== speedStep || location.segmentIndex !== speedSegment) {
      speedStep = step;
      speedSegment = location.segmentIndex;
      const sample = timeline.sample(Math.min(1, step * telemetryInterval));
      sampledSpeed = timeline.telemetry(sample.segmentIndex === location.segmentIndex ? sample : location).speed;
    }
    onTelemetry({ distance: location.distance, speed: sampledSpeed });
  }
  reportTelemetry(0, first.location);

  let trackHeading = first.heading;

  function aimMarker() {
    const radians = Math.PI / 180;
    const heading = (trackHeading - map.getBearing()) * radians;
    const pitch = map.getPitch() * radians;
    const angle = Math.atan2(Math.sin(heading), Math.cos(heading) * Math.cos(pitch)) / radians;
    markerElement.style.setProperty('--marker-heading', `${angle}deg`);
  }

  aimMarker();
  map.once('idle', aimMarker);

  let previewSize: ResizeObserver | undefined;
  if (preview) {
    map.addControl(new NavigationControl({ visualizePitch: true }), 'top-right');
    previewSize = new ResizeObserver(() => map.setPixelRatio(scalePreview(preview)));
    previewSize.observe(preview);
    map.on('move', aimMarker);
  }

  function update(progress: number) {
    const { location, bearing, heading, pitch, widen } = frame(progress);
    trackHeading = heading;
    map.jumpTo({ center: location.coordinate, zoom: zoom - widen, pitch: satellitePitch ?? pitch, bearing, padding });
    marker.setLngLat(location.coordinate);
    if (!interactive) aimMarker();
    reportTelemetry(progress, location);
    return location.distance / activity.distance;
  }

  function paint(change?: () => void) {
    return new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        unsubscribe();
        reject(new Error('The map took too long to render.'));
      }, 25_000);
      function unsubscribe() {
        clearTimeout(timer);
        map.off('idle', settled);
        map.off('error', onError);
        map.off('remove', removed);
      }
      function settled() { unsubscribe(); resolve(); }
      function onError(event: { sourceId?: string; error: { message: string } }) {
        if (event.sourceId === 'satellite' || event.sourceId === 'regional-satellite'
          || event.error.message.includes('/imagery/')) return;
        unsubscribe();
        reject(new Error(event.error.message));
      }
      function removed() { unsubscribe(); reject(new Error('The map was closed.')); }
      map.on('idle', settled);
      map.on('error', onError);
      map.on('remove', removed);
      change?.();
      map.triggerRepaint();
    });
  }

  return {
    basemap,
    recordedPace: timeline.recordedPace,
    ready: paint(),
    show: update,
    overview: () => {
      map.fitBounds([[west, south], [east, north]], { padding: 74, maxZoom: 13.7, bearing: 0, pitch: 30, duration: 550 });
    },
    capture: (progress: number) => paint(() => update(progress)),
    remove: () => {
      previewSize?.disconnect();
      map.remove();
    },
  };
}
