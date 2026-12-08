export type Coordinate = [longitude: number, latitude: number];
export type Bounds = [west: number, south: number, east: number, north: number];

export interface TrackPoint {
  coordinate: Coordinate;
  elevation?: number;
  time?: number;
}

export interface Activity {
  title: string;
  segments: TrackPoint[][];
  bounds: Bounds;
  distance: number;
  elevationGain?: number;
}

export interface MapPack {
  base: string;
  terrain: string;
  bounds: Bounds;
  baseMaxZoom: number;
  terrainMaxZoom: number;
  terrainAttribution?: string;
}

export interface Scene {
  activity: Activity;
  pack: MapPack;
  basemap?: Basemap;
  imagery?: RegionalImagery;
}

export interface RegionalImagery {
  archive: string;
  bounds: Bounds;
  maxZoom: number;
  attribution: string;
  standalone?: boolean;
}

export type Basemap = 'satellite' | 'terrain';

export interface Telemetry {
  distance: number;
  speed?: number;
  elevation?: number;
}

export interface Status {
  state: 'working' | 'ready' | 'failed';
  message: string;
  progress: number;
}

export interface ReplayStatus {
  id: string;
  preparation: Status;
  scene?: Scene;
  export?: Status;
}

export const DURATION = 30;
export const FPS = 30;
export const FRAME_COUNT = DURATION * FPS;
export const WIDTH = 1080;
export const HEIGHT = 1920;
export const MAX_GPX_BYTES = 10 * 1024 * 1024;

const radians = Math.PI / 180;
const earthRadius = 6_371_008.8;

export function distanceBetween(a: Coordinate, b: Coordinate): number {
  const latitude = (b[1] - a[1]) * radians;
  const longitude = (b[0] - a[0]) * radians;
  const value = Math.sin(latitude / 2) ** 2
    + Math.cos(a[1] * radians) * Math.cos(b[1] * radians) * Math.sin(longitude / 2) ** 2;
  return 2 * earthRadius * Math.asin(Math.sqrt(Math.min(1, value)));
}

export function buildTimeline(activity: Activity) {
  const recordedPace = activity.segments.every((segment) => segment.every((point, index) =>
    point.time !== undefined && (index === 0 || point.time > segment[index - 1].time!)));
  let distance = 0;
  let elapsed = 0;
  const segments = activity.segments.map((segment) => {
    const points = segment.map((point, index) => {
      if (index > 0) {
        const previous = segment[index - 1];
        distance += distanceBetween(previous.coordinate, point.coordinate);
        if (recordedPace) elapsed += point.time! - previous.time!;
      }
      return { coordinate: point.coordinate, elevation: point.elevation, distance, elapsed };
    });
    return points;
  });

  function position(points: typeof segments[number], at: number, axis: 'distance' | 'elapsed') {
    if (at <= points[0][axis]) return points[0];
    if (at >= points.at(-1)![axis]) return points.at(-1)!;
    let low = 1;
    let high = points.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (points[middle][axis] < at) low = middle + 1;
      else high = middle;
    }
    const a = points[low - 1];
    const b = points[low];
    const fraction = (at - a[axis]) / (b[axis] - a[axis]);
    const coordinate: Coordinate = [
      a.coordinate[0] + (b.coordinate[0] - a.coordinate[0]) * fraction,
      a.coordinate[1] + (b.coordinate[1] - a.coordinate[1]) * fraction,
    ];
    const elevation = a.elevation === undefined || b.elevation === undefined
      ? undefined : a.elevation + (b.elevation - a.elevation) * fraction;
    return {
      coordinate,
      elevation,
      distance: a.distance + (b.distance - a.distance) * fraction,
      elapsed: a.elapsed + (b.elapsed - a.elapsed) * fraction,
    };
  }

  function sampleAxis(at: number, axis: 'distance' | 'elapsed') {
    let low = 0;
    let high = segments.length - 1;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (segments[middle].at(-1)![axis] <= at) low = middle + 1;
      else high = middle;
    }
    return { ...position(segments[low], at, axis), segmentIndex: low };
  }

  function sample(progress: number) {
    const fraction = Math.max(0, Math.min(1, progress));
    return recordedPace ? sampleAxis(fraction * elapsed, 'elapsed') : sampleAxis(fraction * distance, 'distance');
  }

  return {
    sample,
    recordedPace,
    atDistance: (metres: number, segmentIndex?: number) =>
      segmentIndex === undefined
        ? sampleAxis(metres, 'distance')
        : position(segments[segmentIndex], metres, 'distance'),
    telemetry: (point: ReturnType<typeof sample>): Telemetry => {
      if (!recordedPace) return { distance: point.distance, elevation: point.elevation };
      const segment = segments[point.segmentIndex];
      const a = position(segment, point.elapsed - 12500, 'elapsed');
      const b = position(segment, point.elapsed + 12500, 'elapsed');
      const seconds = (b.elapsed - a.elapsed) / 1000;
      return { distance: point.distance, elevation: point.elevation,
        speed: seconds > 0 ? (b.distance - a.distance) / seconds * 3.6 : undefined };
    },
  };
}
