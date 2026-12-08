import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseGpx } from '../src/gpx.js';
import { buildTimeline } from '../src/replay.js';
import { flyover } from '../src/camera.js';
import { readRegionalImagery } from '../src/satellite.js';

const gpx = (content: string) => Buffer.from(`<gpx xmlns="http://www.topografix.com/GPX/1/1">${content}</gpx>`);

test('the offline demo has a complete route without timestamps', () => {
  const activity = parseGpx(readFileSync('demo/harder-kulm.gpx'));
  assert.equal(activity.title, 'Harder Kulm Loop');
  assert.ok(activity.distance > 4_000);
  assert.ok(activity.elevationGain && activity.elevationGain > 700);
  const { sample } = buildTimeline(activity);
  assert.deepEqual(sample(0).coordinate, activity.segments[0][0].coordinate);
  assert.deepEqual(sample(1).coordinate, activity.segments[0].at(-1)?.coordinate);
});

test('the bundled swisstopo archive covers the offline demo route', async () => {
  const activity = parseGpx(readFileSync('demo/harder-kulm.gpx'));
  const imagery = await readRegionalImagery('demo/imagery.pmtiles', '/demo/imagery.pmtiles');
  assert.ok(imagery);
  assert.match(imagery.attribution, /swisstopo/);
  const [west, south, east, north] = imagery.bounds;
  const [routeWest, routeSouth, routeEast, routeNorth] = activity.bounds;
  assert.ok(west < routeWest && south < routeSouth && east > routeEast && north > routeNorth);
});

test('accepts Strava-style points and uses even pace when timestamps are incomplete', () => {
  const activity = parseGpx(gpx(`
    <metadata><name>Morning activity</name></metadata>
    <trk><name>Lunch Ride</name><trkseg>
      <trkpt lat="1" lon="2"><time>2026-12-08T10:00:00Z</time></trkpt>
      <trkpt lat="1" lon="2"/>
      <trkpt lat="1" lon="2.01"><extensions><ele>999</ele></extensions></trkpt>
    </trkseg></trk>
  `));
  assert.equal(activity.title, 'Lunch Ride');
  assert.equal(activity.segments[0].length, 2);
  assert.equal(activity.elevationGain, undefined);
  assert.ok(activity.distance > 1100 && activity.distance < 1120);
  assert.equal(buildTimeline(activity).recordedPace, false);
});

test('uses recorded pace, retains timed stops and follows climbs with the camera', () => {
  const activity = parseGpx(gpx(`
    <trk><trkseg>
      <trkpt lat="1" lon="2"><ele>110</ele><time>2026-12-08T10:00:00Z</time></trkpt>
      <trkpt lat="1" lon="2"><ele>110</ele><time>2026-12-08T10:00:10Z</time></trkpt>
      <trkpt lat="1" lon="2.001"><ele>130</ele><time>2026-12-08T10:00:12Z</time></trkpt>
      <trkpt lat="1" lon="2.002"><ele>150</ele><time>2026-12-08T10:00:30Z</time></trkpt>
    </trkseg></trk>
  `));
  const camera = flyover(activity);
  const { timeline } = camera;
  assert.equal(timeline.recordedPace, true);
  assert.equal(timeline.sample(0.2).distance, 0);
  assert.ok(timeline.sample(0.4).distance > activity.distance * 0.49);
  assert.ok(timeline.telemetry(timeline.sample(0.75)).speed! > 0);
  assert.ok(camera.frame(0.7).pitch < 56);
  assert.ok(Math.abs(camera.frame(0.7).heading - 90) < 1);
  assert.deepEqual(camera.frame(0.7).location, timeline.sample(0.7));
});

test('smooths the arrow heading across noisy GPS points and scrubs deterministically', () => {
  const noisyTrack = Array.from({ length: 80 }, (_, index) =>
    `<trkpt lat="${1 + 0.00004 * (index % 2)}" lon="${2 + index * 0.000075}"/>`).join('');
  const camera = flyover(parseGpx(gpx(`<trk><trkseg>${noisyTrack}</trkseg></trk>`)));
  const first = camera.frame(0.47);
  for (let index = 1; index < 900; index++) {
    const previous = camera.frame((index - 1) / 899);
    const current = camera.frame(index / 899);
    assert.ok(Math.abs(current.heading - previous.heading) < 2.6);
    assert.ok(Math.abs(current.heading - 90) < 17);
  }
  assert.deepEqual(camera.frame(0.47), first);
});

test('the arrow turns with a corner instead of catching up after it', () => {
  const camera = flyover(parseGpx(gpx(`
    <rte><rtept lat="0" lon="0"/><rtept lat="0" lon="0.01"/><rtept lat="0.01" lon="0.01"/></rte>
  `)));
  assert.ok(camera.frame(0.495).heading > 45);
  assert.ok(camera.frame(0.505).heading < 45);
  assert.ok(camera.frame(0.52).heading < 5);
});

test('samples only along recorded segments and excludes GPS gaps from distance', () => {
  const activity = parseGpx(gpx(`
    <trk>
      <trkseg><trkpt lat="1" lon="2"/><trkpt lat="1" lon="2.01"/></trkseg>
      <trkseg><trkpt lat="1" lon="3"/><trkpt lat="1" lon="3.01"/></trkseg>
    </trk>
  `));
  assert.ok(activity.distance > 2200 && activity.distance < 2240);
  const { sample } = buildTimeline(activity);
  assert.ok(sample(0.49).coordinate[0] < 2.01);
  assert.ok(sample(0.51).coordinate[0] > 3);
});

test('accepts GPX routes and rejects XML errors, empty tracks and invalid points', () => {
  assert.equal(parseGpx(gpx('<rte><rtept lat="1" lon="2"/><rtept lat="1" lon="2.01"/></rte>')).segments.length, 1);
  assert.throws(() => parseGpx(Buffer.from('<gpx><trk>')), /could not be read/);
  assert.throws(() => parseGpx(gpx('<trk><trkseg/></trk>')), /No GPS track/);
  assert.throws(() => parseGpx(gpx('<rte><rtept lat="" lon="2"/></rte>')), /invalid GPS coordinates/);
  assert.throws(() => parseGpx(Buffer.from('<!DOCTYPE gpx><gpx/>')), /unsupported XML document type/);
});
