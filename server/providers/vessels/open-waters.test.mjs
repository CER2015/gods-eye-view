import test from 'node:test';
import assert from 'node:assert/strict';
import {
  openWatersBoxes,
  openWatersRows,
  openWatersProxy,
} from './open-waters.js';
import { createVesselSource } from '../../../src/sources/live/standalone.js';
import { aisLiveProxy } from './ais-live.js';

const NOW = Date.parse('2026-12-04T22:00:00Z');
const AREA = '?lat=40.7&lon=-74&radius_km=50&maxRows=500';
const feature = (properties = {}, coordinates = [-74, 40.7]) => ({
  type: 'Feature',
  geometry: { type: 'Point', coordinates },
  properties: {
    mmsi: 123456789,
    kind: 'vessel',
    seen: new Date(NOW - 1000).toISOString(),
    name: 'FIXTURE',
    type: 70,
    sog: 4,
    cog: 30,
    heading: 511,
    source: 'digitraffic',
    ...properties,
  },
});
const collection = (...features) => ({ type: 'FeatureCollection', features });

function setup(fetchImpl = async () => Response.json(collection(feature()))) {
  let handler;
  let clock = NOW;
  const plugin = openWatersProxy({ fetchImpl, now: () => clock });
  plugin.configureServer({
    middlewares: {
      use: (_, value) => {
        handler = value;
      },
    },
  });
  const request = async (url = '/' + AREA, overrides = {}) => {
    const headers = new Map();
    let body;
    const res = {
      statusCode: 200,
      setHeader: (key, value) => headers.set(key.toLowerCase(), String(value)),
      end: (value) => {
        body = JSON.parse(value);
      },
    };
    await handler(
      {
        url,
        method: 'GET',
        headers: { host: 'localhost' },
        socket: { remoteAddress: '127.0.0.1' },
        ...overrides,
      },
      res,
    );
    return { status: res.statusCode, headers, body };
  };
  return {
    request,
    plugin,
    advance: (ms) => {
      clock += ms;
    },
  };
}

test('every anonymous box stays below 100 square degrees, including poles and dateline', () => {
  for (const lat of [-90, -89.9, -75, 0, 55, 89.9, 90]) {
    for (const lon of [-180, -179.9, 0, 179.9, 180]) {
      for (const radius of [1, 50, 450, 20000]) {
        const boxes = openWatersBoxes(lat, lon, radius);
        let area = 0;
        for (const [south, west, north, east] of boxes) {
          assert.ok(south >= -90 && north <= 90 && south < north);
          assert.ok(west >= -180 && east <= 180 && west < east);
          area += (north - south) * (east - west);
        }
        assert.ok(area <= 99.0001, `area=${area}`);
      }
    }
  }
});

test('normalization preserves fix age, classifications and provenance, rejecting invalid or non-ship data', () => {
  const rows = openWatersRows(
    collection(
      feature(),
      feature({ seen: new Date(NOW - 2000).toISOString(), name: 'OLDER' }),
      feature({ mmsi: 222222222, kind: 'aton' }),
      feature({ mmsi: 333333333, seen: new Date(NOW - 1800001).toISOString() }),
      feature({ mmsi: 444444444, seen: new Date(NOW + 61000).toISOString() }),
      feature({ mmsi: 555555555 }, [181, 91]),
      feature({ mmsi: 'not-an-mmsi' }),
      feature({ mmsi: 666666666 }, [null, 40]),
      null,
    ),
    NOW,
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].type, 'CARGO');
  assert.equal(rows[0].name, 'FIXTURE');
  assert.equal(rows[0].speed, 4);
  assert.equal(rows[0].heading, null);
  assert.equal(rows[0].dataSource, 'digitraffic');
  assert.equal(rows[0].last_position_epoch, (NOW - 1000) / 1000);
  assert.throws(() => openWatersRows({ features: [] }, NOW));
});

test('construction, global views, counts and track reads never start upstream requests', async () => {
  const s = setup(() => assert.fail('must not fetch'));
  for (const hook of ['configureServer', 'configurePreviewServer'])
    assert.equal(
      s.plugin[hook]({
        middlewares: { use: () => () => assert.fail('not a post-hook') },
      }),
      undefined,
    );
  assert.equal(s.plugin.api.readLayerCount(), null);
  const wide = await s.request('/');
  assert.equal(wide.status, 200);
  assert.equal(wide.body.status, 'zoom-required');
  assert.equal(wide.body.complete, false);
  const track = await s.request('/track?mmsi=123456789');
  assert.deepEqual(track.body.samples, []);
});

test('bounded proxy never forwards credentials, accepts redirects, or claims worldwide completeness', async () => {
  let calls = 0;
  const s = setup(async (url, options) => {
    calls++;
    assert.equal(url.origin, 'https://ais.openwaters.io');
    assert.equal(url.pathname, '/v1/vessels');
    assert.equal(url.searchParams.get('kind'), 'vessel');
    assert.equal(url.searchParams.get('max_age'), '30m');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.Authorization, undefined);
    assert.equal(options.headers.Cookie, undefined);
    assert.match(options.headers['User-Agent'], /GodsEyeView\/0.3.*https:/);
    return Response.json(
      collection(feature(), feature({ mmsi: 222222222 }, [50, 50])),
    );
  });
  const result = await s.request('/' + AREA, {
    headers: {
      host: 'localhost',
      authorization: 'fixture-only',
      cookie: 'fixture-only',
    },
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.rows.length, 1);
  assert.equal(result.body.complete, false);
  assert.equal(result.body.coverage.worldwide, false);
  assert.equal(result.body.reasonCode, 'limited-area-personal');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.headers.get('x-feed-source'), 'Open Waters');
  await s.request();
  assert.equal(calls, 1, 'repeat view is cached');
  const track = await s.request('/track?mmsi=123456789');
  assert.equal(track.body.samples.length, 1);
  assert.equal(track.body.samples[0].t, (NOW - 1000) / 1000);
  assert.equal(s.plugin.api.readLayerCount().complete, false);
});

test('same-origin HTTPS behind the private proxy works; cross-site and opaque origins fail before fetch', async () => {
  const s = setup();
  for (const headers of [
    {
      host: 'app.example',
      origin: 'https://other.example',
      'x-forwarded-proto': 'https',
    },
    { host: 'app.example', origin: 'null', 'x-forwarded-proto': 'https' },
    {
      host: 'app.example',
      origin: 'https://app.example',
      'sec-fetch-site': 'cross-site',
      'x-forwarded-proto': 'https',
    },
    {
      host: 'app.example',
      origin: 'https://app.example',
      'sec-fetch-site': 'same-site',
      'x-forwarded-proto': 'https',
    },
  ])
    assert.equal((await s.request('/' + AREA, { headers })).status, 403);
  assert.equal(
    (
      await s.request('/' + AREA, {
        headers: {
          host: 'app.example',
          origin: 'https://app.example',
          'sec-fetch-site': 'same-origin',
          'x-forwarded-proto': 'https',
        },
      })
    ).status,
    200,
  );
});

test('bad paths, duplicated parameters, non-finite areas, URL injection and write methods never fetch', async () => {
  const s = setup(() => assert.fail('must not fetch'));
  for (const query of [
    '?lat=NaN&lon=0&radius_km=1',
    '?lat=91&lon=0&radius_km=1',
    '?lat=0&lon=181&radius_km=1',
    '?lat=0&lon=0&radius_km=-1',
    '?lat=0&lon=0&radius_km=20001',
    '?lat=0',
    '?lat=&lon=0&radius_km=1',
    '?url=http://127.0.0.1',
    '?maxRows=Infinity',
    '?maxRows=0',
    '?maxRows=12001',
    '?maxRows=2.5',
    AREA + '&lat=42',
  ])
    assert.equal((await s.request('/' + query)).status, 400, query);
  assert.equal((await s.request('/track?mmsi=../../../secret')).status, 400);
  assert.equal(
    (await s.request('/track?mmsi=123456789&mmsi=123456789')).status,
    400,
  );
  assert.equal((await s.request('/track/extra?mmsi=123456789')).status, 404);
  assert.equal((await s.request('/extra')).status, 404);
  assert.equal((await s.request('/' + AREA, { method: 'POST' })).status, 405);
});

test('identical concurrent requests coalesce, other areas cannot fan out', async () => {
  let release;
  let calls = 0;
  const s = setup(() => {
    calls++;
    return new Promise((resolve) => {
      release = resolve;
    });
  });
  const first = s.request();
  const second = s.request();
  assert.equal((await s.request('/?lat=40&lon=-74&radius_km=50')).status, 429);
  release(Response.json(collection(feature())));
  assert.equal((await first).status, 200);
  assert.equal((await second).status, 200);
  assert.equal(calls, 1);
});

test('a shared 10/minute budget cannot be bypassed with spoofed forwarding addresses', async () => {
  let calls = 0;
  const s = setup(async () => {
    calls++;
    return Response.json(collection());
  });
  for (let i = 0; i < 10; i++)
    assert.equal(
      (await s.request(`/?lat=40&lon=${i}&radius_km=10`)).status,
      200,
    );
  assert.equal(
    (
      await s.request('/?lat=40&lon=30&radius_km=10', {
        headers: { host: 'localhost', 'x-forwarded-for': '192.0.2.222' },
      })
    ).status,
    429,
  );
  assert.equal(calls, 10);
  s.advance(60001);
  assert.equal((await s.request('/?lat=40&lon=30&radius_km=10')).status, 200);
});

test('hourly budget stops at 300 upstream calls, even with cache churn', async () => {
  let calls = 0;
  const s = setup(async () => {
    calls++;
    return Response.json(collection());
  });
  for (let i = 0; i < 300; i++) {
    assert.equal(
      (await s.request(`/?lat=40&lon=${i % 100}&radius_km=10`)).status,
      200,
    );
    s.advance(6001);
  }
  assert.equal((await s.request('/?lat=40&lon=130&radius_km=10')).status, 429);
  assert.equal(calls, 300);
  s.advance(3600001);
  assert.equal((await s.request('/?lat=40&lon=130&radius_km=10')).status, 200);
});

test('upstream denials, malformed bodies, large bodies and network errors are sanitized', async () => {
  for (const fetchImpl of [
    async () => new Response('private upstream detail', { status: 403 }),
    async () => new Response('private upstream detail'),
    async () => Response.json({ features: [] }),
    async () =>
      new Response('private upstream detail', {
        headers: { 'Content-Length': String(4 * 1024 * 1024 + 1) },
      }),
    async () => {
      throw new Error('private upstream detail');
    },
  ]) {
    const s = setup(fetchImpl);
    const result = await s.request();
    assert.equal(result.status, 503);
    assert.equal(
      JSON.stringify(result.body).includes('private upstream detail'),
      false,
    );
    assert.deepEqual(result.body.rows, []);
  }
});

test('429 Retry-After is honored globally without retrying the upstream', async () => {
  let calls = 0;
  const s = setup(async () => {
    calls++;
    return new Response('', { status: 429, headers: { 'Retry-After': '120' } });
  });
  assert.equal((await s.request()).status, 429);
  s.advance(60001);
  assert.equal((await s.request('/?lat=41&lon=-74&radius_km=50')).status, 429);
  assert.equal(calls, 1);
  s.advance(60001);
  await s.request();
  assert.equal(calls, 2);
});

test('expired cache is not re-stamped or served as fresh when its refresh fails', async () => {
  let calls = 0;
  const s = setup(async () => {
    if (++calls > 1) throw new Error('offline');
    return Response.json(collection(feature()));
  });
  assert.equal((await s.request()).body.rows.length, 1);
  s.advance(60001);
  const result = await s.request();
  assert.equal(result.status, 503);
  assert.deepEqual(result.body.rows, []);
  s.advance(1800000);
  assert.deepEqual((await s.request('/track?mmsi=123456789')).body.samples, []);
});

test('the client preserves partial coverage and its visible limitation through the existing source contract', async () => {
  const s = setup();
  const source = createVesselSource({
    origin: () => 'http://localhost',
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      const result = await s.request(
        parsed.pathname.replace('/api/vessels', '') + parsed.search,
      );
      return Response.json(result.body, {
        status: result.status,
        headers: Object.fromEntries(result.headers),
      });
    },
  });
  const snapshot = await source.getSnapshot({
    area: { lat: 40.7, lon: -74, radiusKm: 50 },
  });
  assert.equal(snapshot.source, 'Open Waters');
  assert.equal(snapshot.complete, false);
  assert.equal(snapshot.records.length, 1);
  assert.match(snapshot.reason, /personal use/);
  assert.equal(snapshot.records[0].observedAtMs, NOW - 1000);
});

test('explicit provider selection replaces the AISStream plugin without requiring its key', () => {
  const previous = process.env.GEV_VESSEL_PROVIDER;
  try {
    process.env.GEV_VESSEL_PROVIDER = 'openwaters';
    assert.equal(aisLiveProxy().name, 'open-waters-vessels');
  } finally {
    if (previous === undefined) delete process.env.GEV_VESSEL_PROVIDER;
    else process.env.GEV_VESSEL_PROVIDER = previous;
  }
});
