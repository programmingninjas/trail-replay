import { SaxesParser } from 'saxes';
import { distanceBetween, MAX_GPX_BYTES } from './replay.js';
import type { Activity, Bounds, TrackPoint } from './replay.js';

const namespaces = new Set(['', 'http://www.topografix.com/GPX/1/0', 'http://www.topografix.com/GPX/1/1']);
const maxPoints = 150_000;
const maxLatitude = 85.05112878;
const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

export class GpxError extends Error {}

function number(text: string) {
  const value = text.trim();
  return decimal.test(value) ? Number(value) : NaN;
}

export function parseGpx(bytes: Uint8Array, fallbackTitle = 'Workout trail'): Activity {
  if (bytes.length > MAX_GPX_BYTES) throw new GpxError('Upload a GPX file smaller than 10 MB.');
  if (!bytes.length) throw new GpxError('The GPX file is empty. Export a GPS-recorded activity and try again.');

  const parser = new SaxesParser({ xmlns: true });
  const path: string[] = [];
  const segments: TrackPoint[][] = [];
  let namespace = '';
  let title = '';
  let metadataTitle = '';
  let segment: TrackPoint[] = [];
  let point: TrackPoint | undefined;
  let field: 'name' | 'metadataName' | 'elevation' | 'time' | undefined;
  let fieldDepth = 0;
  let content = '';
  let count = 0;

  parser.on('doctype', () => { throw new GpxError('This GPX contains an unsupported XML document type.'); });
  parser.on('opentag', (tag) => {
    if (path.length === 0) {
      if (tag.local !== 'gpx' || !namespaces.has(tag.uri)) {
        throw new GpxError('Choose a GPX file exported from a GPS activity.');
      }
      namespace = tag.uri;
    }
    if (path.length > 64) throw new GpxError('This GPX contains too many nested XML elements.');
    path.push(tag.uri === namespace ? tag.local : '');
    switch (path.join('/')) {
      case 'gpx/trk/trkseg':
      case 'gpx/rte':
        segment = [];
        break;
      case 'gpx/trk/trkseg/trkpt':
      case 'gpx/rte/rtept': {
        if (++count > maxPoints) throw new GpxError('This track exceeds 150,000 GPS points. Split the GPX and try again.');
        const longitude = number(tag.attributes.lon?.value ?? '');
        const latitude = number(tag.attributes.lat?.value ?? '');
        if (!Number.isFinite(longitude) || Math.abs(longitude) > 180 || !Number.isFinite(latitude) || Math.abs(latitude) > 90) {
          throw new GpxError('This GPX contains invalid GPS coordinates.');
        }
        if (Math.abs(latitude) > maxLatitude) throw new GpxError('The map does not cover this polar route.');
        point = { coordinate: [longitude, latitude] };
        break;
      }
      case 'gpx/trk/name':
      case 'gpx/rte/name':
        field = 'name';
        break;
      case 'gpx/name':
      case 'gpx/metadata/name':
        field = 'metadataName';
        break;
      case 'gpx/trk/trkseg/trkpt/ele':
      case 'gpx/rte/rtept/ele':
        field = 'elevation';
        break;
      case 'gpx/trk/trkseg/trkpt/time':
      case 'gpx/rte/rtept/time':
        field = 'time';
        break;
    }
    if (field && !fieldDepth) {
      fieldDepth = path.length;
      content = '';
    }
  });
  function accumulate(text: string) {
    if (field && path.length === fieldDepth && content.length < 200) {
      content += text.slice(0, 200 - content.length);
    }
  }
  parser.on('text', accumulate);
  parser.on('cdata', accumulate);
  parser.on('closetag', () => {
    if (field && path.length === fieldDepth) {
      if (field === 'name') title ||= content.trim();
      if (field === 'metadataName') metadataTitle ||= content.trim();
      if (field === 'elevation' && point) {
        const elevation = number(content);
        if (Number.isFinite(elevation)) point.elevation = elevation;
      }
      if (field === 'time' && point && /^\d{4}-\d\d-\d\dT/.test(content.trim())) {
        const time = Date.parse(content.trim());
        if (Number.isFinite(time)) point.time = time;
      }
      field = undefined;
      fieldDepth = 0;
    }
    switch (path.join('/')) {
      case 'gpx/trk/trkseg/trkpt':
      case 'gpx/rte/rtept':
        if (point) {
          const previous = segment.at(-1);
          const timedStop = point.time !== undefined && previous?.time !== undefined && point.time > previous.time;
          if (!previous || timedStop || distanceBetween(previous.coordinate, point.coordinate) > 0.01) segment.push(point);
        }
        point = undefined;
        break;
      case 'gpx/trk/trkseg':
      case 'gpx/rte':
        if (segment.length > 1 && segment.some((point) => distanceBetween(segment[0].coordinate, point.coordinate) > 0.01)) {
          segments.push(segment);
        }
        break;
    }
    path.pop();
  });
  try {
    parser.write(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).close();
  } catch (error) {
    if (error instanceof GpxError) throw error;
    throw new GpxError('This GPX could not be read. Export a fresh copy and try again.');
  }
  if (!segments.length) throw new GpxError('No GPS track was found. Choose an activity recorded outdoors with GPS.');

  const bounds: Bounds = [Infinity, Infinity, -Infinity, -Infinity];
  let distance = 0;
  let gain = 0;
  let hasElevationPairs = false;
  for (const points of segments) {
    let previous: TrackPoint | undefined;
    for (const current of points) {
      const [lon, lat] = current.coordinate;
      bounds[0] = Math.min(bounds[0], lon);
      bounds[1] = Math.min(bounds[1], lat);
      bounds[2] = Math.max(bounds[2], lon);
      bounds[3] = Math.max(bounds[3], lat);
      if (previous) {
        distance += distanceBetween(previous.coordinate, current.coordinate);
        if (previous.elevation !== undefined && current.elevation !== undefined) {
          hasElevationPairs = true;
          gain += Math.max(0, current.elevation - previous.elevation);
        }
      }
      previous = current;
    }
  }
  if (bounds[2] - bounds[0] > 180) {
    throw new GpxError('This route crosses the map’s date line. Split the track at the crossing and import either part.');
  }
  const cleanedTitle = (title || metadataTitle || fallbackTitle).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120);
  return { title: cleanedTitle || 'Workout trail', segments, bounds, distance, elevationGain: hasElevationPairs ? gain : undefined };
}
