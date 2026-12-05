import { admitSameSiteKeyless } from '../common/same-site.js';
import { readResponseJsonCapped, discardBody } from '../common/http.js';
import { requiredFiniteQueryNumber } from '../common/query.js';
import { msg } from '../../../src/i18n/marker.js';
import { normalizeVesselType } from '../../../src/data/vesselTypes.js';

const ENDPOINT = 'https://ais.openwaters.io/v1/vessels';
const USER_AGENT = 'GodsEyeView/0.3 (https://github.com/CER2015/gods-eye-view)';
const CACHE_MS = 60_000;
const MAX_ROWS = 12_000;
const MAX_AGE_MS = 30 * 60_000;

/** Anonymous-tier boxes in minLat,minLon,maxLat,maxLon order, including the dateline. */
export function openWatersBoxes(lat, lon, radiusKm) {
  let dy = Math.min(radiusKm, 450) / 111.32;
  let dx = dy / Math.max(0.01, Math.cos((lat * Math.PI) / 180));
  const scale = Math.min(1, Math.sqrt(99 / (4 * dx * dy)));
  dy *= scale;
  dx = Math.min(179, dx * scale);
  const south = Math.max(-90, lat - dy);
  const north = Math.min(90, lat + dy);
  const west = lon - dx;
  const east = lon + dx;
  if (west < -180)
    return [
      [south, west + 360, north, 180],
      [south, -180, north, east],
    ];
  if (east > 180)
    return [
      [south, west, north, 180],
      [south, -180, north, east - 360],
    ];
  return [[south, west, north, east]];
}

const number = (value) =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;
const text = (value) =>
  typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 160)
    : '';

/** Convert published GeoJSON positions without replacing their observation timestamps. */
export function openWatersRows(payload, now = Date.now()) {
  if (payload?.type !== 'FeatureCollection' || !Array.isArray(payload.features))
    throw new Error('invalid-feed');
  const rows = new Map();
  for (const feature of payload.features) {
    const p = feature?.properties;
    const point = feature?.geometry;
    if (point?.type !== 'Point' || !Array.isArray(point.coordinates) || !p)
      continue;
    const [lon, lat] = point.coordinates;
    const seen = Date.parse(p.seen);
    const mmsi = String(p.mmsi ?? '');
    if (
      !/^\d{9}$/.test(mmsi) ||
      number(lat) === null ||
      number(lon) === null ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180 ||
      !Number.isFinite(seen) ||
      seen > now + 60_000 ||
      seen < now - MAX_AGE_MS ||
      p.kind !== 'vessel'
    )
      continue;
    const previous = rows.get(mmsi);
    if (previous && previous.last_position_epoch >= seen / 1000) continue;
    rows.set(mmsi, {
      mmsi,
      lat,
      lon,
      name: text(p.name),
      type: normalizeVesselType(p.type),
      destination: text(p.destination),
      speed: p.sog >= 0 && p.sog < 102.3 ? number(p.sog) : null,
      course: p.cog >= 0 && p.cog < 360 ? number(p.cog) : null,
      heading: p.heading >= 0 && p.heading < 360 ? number(p.heading) : null,
      length: number(p.length),
      beam: number(p.beam),
      last_position_epoch: seen / 1000,
      dataSource: text(p.source),
    });
    if (rows.size >= MAX_ROWS) break;
  }
  return [...rows.values()];
}

/** Bounded, keyless personal-use provider; constructing it starts no requests. */
export function openWatersProxy({
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
} = {}) {
  const cache = new Map();
  const pending = new Map();
  const tracks = new Map();
  const requests = [];
  let retryAt = 0;

  const answer = (res, status, payload) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Feed-Source', 'Open Waters');
    res.end(JSON.stringify(payload));
  };

  function remember(rows) {
    const cutoff = now() / 1000 - MAX_AGE_MS / 1000;
    for (const [id, samples] of tracks) {
      const live = samples.filter((sample) => sample.t >= cutoff);
      if (live.length) tracks.set(id, live);
      else tracks.delete(id);
    }
    for (const row of rows) {
      const samples = tracks.get(row.mmsi) || [];
      if (!samples.length || samples.at(-1).t < row.last_position_epoch)
        samples.push({
          lat: row.lat,
          lon: row.lon,
          t: row.last_position_epoch,
        });
      tracks.delete(row.mmsi);
      tracks.set(row.mmsi, samples.slice(-60));
    }
    while (tracks.size > MAX_ROWS) tracks.delete(tracks.keys().next().value);
  }

  async function load(key, boxes) {
    const at = now();
    const cached = cache.get(key);
    if (cached && at - cached.at < CACHE_MS) return cached;
    if (pending.has(key)) return pending.get(key);
    while (requests.length && requests[0] <= at - 3_600_000) requests.shift();
    if (
      at < retryAt ||
      requests.length >= 300 ||
      requests.filter((time) => time > at - 60_000).length >= 10 ||
      pending.size >= 1
    )
      throw Object.assign(new Error('rate-limited'), { status: 429 });
    requests.push(at);
    const promise = (async () => {
      const url = new URL(ENDPOINT);
      for (const box of boxes)
        url.searchParams.append('bbox', box.map((n) => n.toFixed(6)).join(','));
      url.searchParams.set('max_age', '30m');
      url.searchParams.set('max_age_moving', '30m');
      url.searchParams.set('kind', 'vessel');
      const signal = AbortSignal.timeout(8000);
      const response = await fetchImpl(url, {
        signal,
        redirect: 'error',
        credentials: 'omit',
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      });
      if (!response.ok) {
        if (response.status === 429) {
          const delay = Number(response.headers.get('retry-after'));
          retryAt =
            now() +
            Math.max(60, Math.min(3600, Number.isFinite(delay) ? delay : 60)) *
              1000;
        } else retryAt = now() + CACHE_MS;
        await discardBody(response);
        throw Object.assign(new Error('upstream-unavailable'), {
          status: response.status === 429 ? 429 : 503,
        });
      }
      const payload = await readResponseJsonCapped(
        response,
        4 * 1024 * 1024,
        signal,
      );
      const rows = openWatersRows(payload, now()).filter((row) =>
        boxes.some(
          ([south, west, north, east]) =>
            row.lat >= south &&
            row.lat <= north &&
            row.lon >= west &&
            row.lon <= east,
        ),
      );
      remember(rows);
      const entry = { at: now(), rows };
      cache.delete(key);
      cache.set(key, entry);
      while (cache.size > 4) cache.delete(cache.keys().next().value);
      return entry;
    })();
    pending.set(key, promise);
    try {
      return await promise;
    } finally {
      pending.delete(key);
    }
  }

  async function handler(req, res) {
    if (admitSameSiteKeyless(req, res)) return;
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      answer(res, 405, { error: 'method-not-allowed', rows: [] });
      return;
    }
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/track') {
      const mmsi = url.searchParams.get('mmsi');
      if (
        !/^\d{9}$/.test(mmsi || '') ||
        [...url.searchParams.keys()].some((key) => key !== 'mmsi') ||
        url.searchParams.getAll('mmsi').length !== 1
      ) {
        answer(res, 400, { error: 'invalid-mmsi', samples: [] });
        return;
      }
      answer(res, 200, {
        mmsi,
        source: 'Open Waters (accumulated since server start)',
        samples: (tracks.get(mmsi) || []).filter(
          (sample) => sample.t >= (now() - MAX_AGE_MS) / 1000,
        ),
        complete: false,
      });
      return;
    }
    if (url.pathname !== '/' && url.pathname !== '') {
      answer(res, 404, { error: 'not-found', rows: [] });
      return;
    }
    const allowed = new Set(['lat', 'lon', 'radius_km', 'maxRows']);
    if (
      [...url.searchParams.keys()].some(
        (key) => !allowed.has(key) || url.searchParams.getAll(key).length !== 1,
      )
    ) {
      answer(res, 400, { error: 'invalid-query', rows: [] });
      return;
    }
    const supplied = ['lat', 'lon', 'radius_km'].some((key) =>
      url.searchParams.has(key),
    );
    const lat = requiredFiniteQueryNumber(url.searchParams, 'lat');
    const lon = requiredFiniteQueryNumber(url.searchParams, 'lon');
    const radius = requiredFiniteQueryNumber(url.searchParams, 'radius_km');
    const maxRows = url.searchParams.has('maxRows')
      ? requiredFiniteQueryNumber(url.searchParams, 'maxRows')
      : MAX_ROWS;
    if (
      !Number.isInteger(maxRows) ||
      maxRows < 1 ||
      maxRows > MAX_ROWS ||
      (supplied &&
        (lat === null ||
          lon === null ||
          radius === null ||
          Math.abs(lat) > 90 ||
          Math.abs(lon) > 180 ||
          radius <= 0 ||
          radius > 20_000))
    ) {
      answer(res, 400, { error: 'invalid-area', rows: [] });
      return;
    }
    if (!supplied) {
      answer(res, 200, {
        rows: [],
        status: 'zoom-required',
        complete: false,
        reason: msg('Coverage limited — zoom in'),
      });
      return;
    }
    const boxes = openWatersBoxes(lat, lon, radius);
    const key = JSON.stringify(boxes);
    try {
      const entry = await load(key, boxes);
      const rows = entry.rows.slice(0, maxRows);
      answer(res, 200, {
        rows,
        source: 'Open Waters',
        status: 'live',
        complete: false,
        reasonCode: 'limited-area-personal',
        newestPositionAt: rows.length
          ? Math.max(...rows.map((row) => row.last_position_epoch)) * 1000
          : null,
        lastMessageAt: entry.at,
        coverage: { boxes, worldwide: false, maxAreaSquareDegrees: 100 },
        attribution: 'https://openwaters.io/ais/#license',
      });
    } catch (error) {
      res.setHeader(
        'Retry-After',
        String(Math.max(60, Math.ceil((retryAt - now()) / 1000))),
      );
      answer(res, error.status === 429 ? 429 : 503, {
        rows: [],
        status: 'down',
        complete: false,
        error: msg('feed down'),
      });
    }
  }

  const install = (server) => {
    server.middlewares.use('/api/vessels', handler);
  };
  return {
    name: 'open-waters-vessels',
    api: {
      readLayerCount: () =>
        cache.size
          ? {
              count: [...tracks.values()].filter(
                (samples) => samples.at(-1).t >= (now() - MAX_AGE_MS) / 1000,
              ).length,
              at: Math.max(...[...cache.values()].map((entry) => entry.at)),
              complete: false,
            }
          : null,
    },
    configureServer: install,
    configurePreviewServer: install,
  };
}
