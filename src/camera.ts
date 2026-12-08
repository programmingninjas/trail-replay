import { buildTimeline, distanceBetween, FRAME_COUNT } from './replay.js';
import type { Activity, Coordinate } from './replay.js';

function bearingBetween(from: Coordinate, to: Coordinate): number {
  const radians = Math.PI / 180;
  const a = from[1] * radians;
  const b = to[1] * radians;
  const delta = (to[0] - from[0]) * radians;
  return Math.atan2(Math.sin(delta) * Math.cos(b),
    Math.cos(a) * Math.sin(b) - Math.sin(a) * Math.cos(b) * Math.cos(delta)) / radians;
}

function signedAngle(value: number) {
  return ((value % 360 + 540) % 360) - 180;
}

const limit = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

export function flyover(activity: Activity) {
  const timeline = buildTimeline(activity);
  const count = 150;
  const averageAdvance = activity.distance / count;
  const gradeWindow = limit(activity.distance / 85, 45, 170);
  const headingWindow = limit(averageAdvance * 0.52, 18, 42);
  const headingRadius = 4;
  let previousHeading = 0;
  let previousSegment = -1;
  const headings = Array.from({ length: FRAME_COUNT + 1 }, (_, index) => {
    const { coordinate, distance, segmentIndex } = timeline.sample(index / FRAME_COUNT);
    const before = timeline.atDistance(distance - headingWindow, segmentIndex).coordinate;
    const after = timeline.atDistance(distance + headingWindow, segmentIndex).coordinate;
    const target = distanceBetween(before, after) > 2 ? bearingBetween(before, after)
      : distanceBetween(coordinate, after) > 2 ? bearingBetween(coordinate, after) : previousHeading;
    const heading = segmentIndex === previousSegment
      ? previousHeading + signedAngle(target - previousHeading) : target;
    previousSegment = segmentIndex;
    previousHeading = heading;
    return { heading, segmentIndex };
  });
  // Center the smoothing on the current frame so the arrow can turn with the route.
  const smoothedHeadings = headings.map(({ segmentIndex }, index) => {
    let sum = 0;
    let samples = 0;
    for (let offset = -headingRadius; offset <= headingRadius; offset++) {
      const neighbour = headings[limit(index + offset, 0, FRAME_COUNT)];
      if (neighbour.segmentIndex !== segmentIndex) continue;
      sum += neighbour.heading;
      samples++;
    }
    return sum / samples;
  });

  let previousBearing = 0;
  let pitch = 55;
  let widen = 0;
  const keys = Array.from({ length: count + 1 }, (_, index) => {
    const progress = index / count;
    const point = timeline.sample(progress);
    const before = timeline.atDistance(point.distance - gradeWindow, point.segmentIndex);
    const after = timeline.atDistance(point.distance + gradeWindow, point.segmentIndex);
    const horizontal = distanceBetween(before.coordinate, after.coordinate);
    const targetBearing = horizontal > 4 ? bearingBetween(before.coordinate, after.coordinate) : previousBearing;
    const delta = signedAngle(targetBearing - previousBearing);
    const bearing = index ? previousBearing + limit(delta * 0.25, -5, 5) : targetBearing;
    previousBearing = bearing;
    const grade = horizontal > 15 && before.elevation !== undefined && after.elevation !== undefined
      ? limit((after.elevation - before.elevation) / horizontal, -0.24, 0.24) : 0;
    const rear = timeline.sample((index - 2) / count).distance;
    const forward = timeline.sample((index + 2) / count).distance;
    const speed = (forward - rear) / Math.max(averageAdvance * 4, 1);
    const weight = index === 0 ? 1 : 0.25;
    pitch += (55 - grade * 37 - pitch) * weight;
    widen += (Math.abs(grade) * 1.5 + limit(speed - 1, 0, 2) * 0.10 - widen) * weight;
    return { bearing, pitch, widen };
  });

  function frame(progress: number) {
    const location = timeline.sample(progress);
    const fraction = limit(progress, 0, 1);
    const key = fraction * count;
    const a = keys[Math.floor(key)];
    const b = keys[Math.ceil(key)];
    const t = key % 1;
    const bearing = a.bearing + (b.bearing - a.bearing) * t;
    const headingKey = fraction * FRAME_COUNT;
    const start = Math.floor(headingKey);
    const end = Math.ceil(headingKey);
    const before = smoothedHeadings[start];
    const after = smoothedHeadings[end];
    const heading = headings[start].segmentIndex === headings[end].segmentIndex
      ? before + (after - before) * (headingKey % 1)
      : location.segmentIndex === headings[start].segmentIndex ? before : after;
    const pitch = a.pitch + (b.pitch - a.pitch) * t;
    const widen = a.widen + (b.widen - a.widen) * t;
    return { location, bearing, heading, pitch, widen };
  }

  return { frame, timeline };
}
