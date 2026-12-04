/**
 * Exercise the private Caddy gateway, first against a local fixture and then
 * against the real loopback app. Requires Caddy >= 2.11.9; no real credentials.
 * node scripts/qa-private-access.mjs --caddy /path/to/caddy --upstream http://127.0.0.1:4174
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket, { WebSocketServer } from 'ws';
import { SMART_LAYERS_STORAGE_KEY } from '../src/smartLayers/preference.js';
import {
  admitSameSiteRequest,
  hasProxySignals,
} from '../src/localRequestGate.mjs';

const option = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const caddy = option('--caddy', 'caddy');
const upstream = new URL(option('--upstream', 'http://127.0.0.1:4174'));
assert.ok(
  upstream.protocol === 'http:' &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(upstream.hostname) &&
    !upstream.username &&
    !upstream.password &&
    upstream.pathname === '/' &&
    !upstream.search &&
    !upstream.hash,
  'The app upstream must be loopback-only HTTP',
);
const config = fileURLToPath(
  new URL('../deploy/private/Caddyfile', import.meta.url),
);

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function unusedPort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function upgrade(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const client = new WebSocket(url.replace(/^http/, 'ws') + '/events', {
      headers,
    });
    const timer = setTimeout(() => {
      client.terminate();
      reject(new Error('WebSocket probe timed out'));
    }, 5000);
    const finish = (result) => {
      clearTimeout(timer);
      client.terminate();
      resolve(result);
    };
    client.on('unexpected-response', (_request, response) => {
      response.resume();
      finish({ status: response.statusCode });
    });
    client.on('message', (data) =>
      finish({ status: 101, body: data.toString() }),
    );
    client.on('error', () => {
      clearTimeout(timer);
      reject(new Error('WebSocket probe failed'));
    });
  });
}

async function main() {
  let checks = 0;
  const check = (condition, name) => {
    assert.ok(condition, name);
    checks++;
    console.log(`PASS ${name}`);
  };
  const stateDir = await mkdtemp(join(tmpdir(), 'gev-private-'));
  const password = randomBytes(32).toString('base64url');
  const authorization = `Basic ${Buffer.from(`owner:${password}`).toString('base64')}`;
  const usersFile = join(stateDir, 'users.caddy');
  const gateways = [];
  const requests = [];
  const fixture = createServer((req, res) => {
    requests.push(req.headers);
    if (req.url.startsWith('/api/air-quality/openaq')) {
      const verdict = admitSameSiteRequest({
        hostHeader: req.headers.host,
        origin: req.headers.origin,
        secFetchSite: req.headers['sec-fetch-site'],
        proxyHeaders: req.headers,
      });
      if (!verdict.ok) res.statusCode = verdict.status;
    }
    res.setHeader('Content-Type', 'text/plain');
    res.end('private fixture');
  });
  const sockets = new WebSocketServer({ server: fixture, path: '/events' });
  sockets.on('connection', (client, request) => {
    requests.push(request.headers);
    client.send('private fixture upgrade');
  });

  const startGateway = async (target, users = usersFile) => {
    const port = await unusedPort();
    const url = `http://127.0.0.1:${port}`;
    const child = spawn(
      caddy,
      ['run', '--config', config, '--adapter', 'caddyfile'],
      {
        env: {
          PATH: process.env.PATH,
          HOME: stateDir,
          XDG_DATA_HOME: stateDir,
          XDG_CONFIG_HOME: stateDir,
          GEV_PRIVATE_SITE: url,
          GEV_PRIVATE_UPSTREAM: target,
          GEV_PRIVATE_USERS_FILE: users,
        },
        // Caddy diagnostics can contain config. Never print them with credentials.
        stdio: ['ignore', 'ignore', 'ignore'],
      },
    );
    const state = { child, url, exited: false };
    child.on('error', () => {});
    state.closed = new Promise((resolve) =>
      child.once('close', (code) => {
        state.exited = true;
        resolve(code);
      }),
    );
    gateways.push(state);
    return state;
  };
  const ready = async (gateway) => {
    const deadline = Date.now() + 10000;
    do {
      if (gateway.exited)
        throw new Error(
          'Caddy exited before becoming ready; diagnostics withheld',
        );
      try {
        const response = await fetch(gateway.url, {
          redirect: 'manual',
          signal: AbortSignal.timeout(500),
        });
        await response.text();
        if (response.status === 401) return;
      } catch {
        // The child has not bound its listener yet.
      }
      await delay(50);
    } while (Date.now() < deadline);
    throw new Error(
      'Caddy did not produce the required authentication challenge',
    );
  };
  const stop = async (gateway) => {
    if (!gateway.exited) {
      gateway.child.kill('SIGTERM');
      await Promise.race([gateway.closed, delay(3000)]);
      if (!gateway.exited) gateway.child.kill('SIGKILL');
    }
    await gateway.closed;
  };

  try {
    const hash = spawnSync(
      caddy,
      [
        'hash-password',
        '--algorithm',
        'argon2id',
        '--argon2id-memory',
        '65536',
        '--argon2id-time',
        '3',
      ],
      {
        input: `${password}\n`,
        encoding: 'utf8',
        timeout: 15000,
      },
    );
    check(
      hash.status === 0 && hash.stdout.trim().startsWith('$argon2id$'),
      'Caddy generated an Argon2id credential without a command-line password',
    );
    await writeFile(usersFile, `owner ${hash.stdout.trim()}\n`, {
      mode: 0o600,
    });
    const fixturePort = await listen(fixture);
    const gateway = await startGateway(`127.0.0.1:${fixturePort}`);
    await ready(gateway);

    for (const path of [
      '/',
      '/assets/app.js',
      '/api/flights',
      '/api/air-quality/openaq',
      '/api/realtime/token',
      '/api/setup/keys',
      '/mcp',
      '/%2e%2e/.env',
      '/api%2frealtime/token',
      '/missing',
    ]) {
      const response = await fetch(gateway.url + path, { redirect: 'manual' });
      const body = await response.text();
      check(
        response.status === 401 &&
          /^Basic /.test(response.headers.get('www-authenticate') || '') &&
          !body.includes('private fixture'),
        `Unauthenticated ${path} stays outside the backend`,
      );
      check(
        response.headers.get('cache-control') === 'no-store',
        `Private challenge is not cacheable: ${path}`,
      );
    }
    const wrong = await fetch(gateway.url, {
      headers: {
        Authorization: `Basic ${Buffer.from('owner:wrong').toString('base64')}`,
      },
    });
    await wrong.text();
    check(
      wrong.status === 401 && requests.length === 0,
      'Wrong credentials never reach the backend',
    );
    check(
      (await upgrade(gateway.url)).status === 401,
      'Unauthenticated WebSocket upgrade is refused',
    );
    const response = await fetch(gateway.url, {
      headers: { Authorization: authorization },
    });
    check(
      response.status === 200 && (await response.text()) === 'private fixture',
      'Valid credentials reach the protected HTTP backend',
    );
    check(
      response.headers.get('cache-control') === 'no-store',
      'Authenticated content is not cacheable',
    );
    const upgraded = await upgrade(gateway.url, {
      Authorization: authorization,
    });
    check(
      upgraded.status === 101 && upgraded.body === 'private fixture upgrade',
      'Valid credentials permit a protected WebSocket upgrade',
    );
    check(
      requests.length === 2 &&
        requests.every((headers) => !headers.authorization),
      'Private login credentials are stripped from HTTP and WebSocket upstream requests',
    );
    check(
      requests.every(
        (headers) =>
          headers['x-forwarded-proto'] === 'https' &&
          headers['x-forwarded-for'] &&
          headers['x-forwarded-host'],
      ),
      'Proxy signals remain present; no loopback impersonation',
    );
    const publicOrigin = `https://${new URL(gateway.url).host}`;
    const observedBefore = requests.length;
    const airQuality = await fetch(
      `${gateway.url}/api/air-quality/openaq?view=-74.1,40.6,-73.8,40.9,-74,40.75`,
      {
        headers: {
          Authorization: authorization,
          Origin: publicOrigin,
          'Sec-Fetch-Site': 'same-origin',
          Forwarded: 'for=spoofed',
          Via: 'spoofed',
          'X-Forwarded-For': 'spoofed',
          'X-Forwarded-Host': 'spoofed',
          'X-Forwarded-Port': 'spoofed',
          'X-Forwarded-Proto': 'spoofed',
          'X-Real-IP': 'spoofed',
          'CF-Connecting-IP': 'spoofed',
          'CF-Ray': 'spoofed',
        },
      },
    );
    await airQuality.text();
    check(
      airQuality.status === 200 && requests.length === observedBefore + 1,
      'Authenticated same-origin OpenAQ reaches the unchanged application gate',
    );
    check(
      !hasProxySignals(requests.at(-1)) &&
        !requests.at(-1).authorization &&
        requests.at(-1).origin === gateway.url &&
        requests.at(-1)['sec-fetch-site'] === 'same-origin',
      'Only the free-feed route terminates proxy signals and maps its validated HTTPS origin to the HTTP hop',
    );
    for (const [origin, site] of [
      ['https://foreign.example', 'same-origin'],
      ['null', 'same-origin'],
      [`${publicOrigin}/foreign`, 'same-origin'],
      [gateway.url, 'same-origin'],
      [publicOrigin, 'cross-site'],
      [publicOrigin, 'same-site'],
      [undefined, 'cross-site'],
    ]) {
      const before = requests.length;
      const refused = await fetch(`${gateway.url}/api/air-quality/openaq`, {
        headers: {
          Authorization: authorization,
          ...(origin === undefined ? {} : { Origin: origin }),
          'Sec-Fetch-Site': site,
        },
      });
      await refused.text();
      check(
        refused.status === 403 &&
          requests.length ===
            before + (origin !== undefined && origin !== publicOrigin ? 0 : 1),
        `OpenAQ refuses ${origin ?? 'absent Origin'} with ${site}`,
      );
    }
    const adjacent = await fetch(
      `${gateway.url}/api/air-quality/openaq-extra`,
      { headers: { Authorization: authorization } },
    );
    await adjacent.text();
    check(
      adjacent.status === 403 && hasProxySignals(requests.at(-1)),
      'An adjacent path cannot inherit the OpenAQ exception',
    );
    await stop(gateway);

    const missing = await startGateway(
      `127.0.0.1:${fixturePort}`,
      join(stateDir, 'missing.caddy'),
    );
    const missingExit = await Promise.race([
      missing.closed,
      delay(5000).then(() => 'timeout'),
    ]);
    check(
      missingExit !== 'timeout' && missingExit !== 0,
      'Missing users file fails startup closed',
    );

    const app = await startGateway(upstream.host);
    await ready(app);
    const appResponse = await fetch(app.url, {
      headers: { Authorization: authorization },
    });
    const html = await appResponse.text();
    check(
      appResponse.status === 200 && /<html[\s>]/i.test(html),
      'Authenticated gateway serves the real app',
    );
    check(
      !html.includes(password) && !html.includes(hash.stdout.trim()),
      'App document contains no private login credential',
    );
    for (const [path, method, allowed] of [
      ['/api/realtime/token', 'GET', [403]],
      ['/api/setup/status', 'GET', [403, 404]],
      ['/api/setup/keys', 'POST', [403, 404]],
      ['/mcp', 'GET', [403]],
      ['/api/air-quality/openaq?unexpected=1', 'GET', [400]],
      ['/api/air-quality/openaq', 'POST', [405]],
    ]) {
      const refused = await fetch(app.url + path, {
        method,
        headers: {
          Authorization: authorization,
          Origin: `https://${new URL(app.url).host}`,
          'Sec-Fetch-Site': 'same-origin',
          ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      await refused.text();
      check(
        allowed.includes(refused.status),
        `Signed-in owner retains the real app's route protection: ${method} ${path}`,
      );
    }
    const rail = await fetch(app.url + '/api/rail/feeds', {
      headers: {
        Authorization: authorization,
        Origin: `https://${new URL(app.url).host}`,
        'Sec-Fetch-Site': 'same-origin',
      },
    });
    await rail.text();
    check(
      rail.status === 200 &&
        /application\/json/.test(rail.headers.get('content-type') || ''),
      'A same-origin authenticated browser can still read the real keyless rail catalog',
    );
    const keyless = await fetch(app.url + '/api/unknown-private-gate-check', {
      headers: { Authorization: authorization },
    });
    await keyless.text();
    check(
      keyless.status === 404,
      'Authenticated unknown API routes retain their JSON 404 behavior',
    );
    if (process.argv.includes('--browser')) {
      const { default: puppeteer } = await import('puppeteer');
      const browser = await puppeteer.launch({
        headless: true,
        args: ['--no-sandbox', '--disable-dev-shm-usage'],
      });
      try {
        const page = await browser.newPage();
        const protocol = await page.createCDPSession();
        await protocol.send('Fetch.enable', {
          handleAuthRequests: true,
          patterns: [{ urlPattern: `${app.url}/*` }],
        });
        protocol.on('Fetch.requestPaused', ({ requestId }) => {
          void protocol
            .send('Fetch.continueRequest', { requestId })
            .catch(() => {});
        });
        protocol.on('Fetch.authRequired', ({ requestId, request }) => {
          void protocol
            .send('Fetch.continueWithAuth', {
              requestId,
              authChallengeResponse:
                new URL(request.url).origin === app.url
                  ? {
                      response: 'ProvideCredentials',
                      username: 'owner',
                      password,
                    }
                  : { response: 'CancelAuth' },
            })
            .catch(() => {});
        });
        await page.evaluateOnNewDocument(
          ({ key, origin }) => {
            if (window.top === window && location.origin === origin)
              localStorage.setItem(key, '0');
          },
          { key: SMART_LAYERS_STORAGE_KEY, origin: app.url },
        );
        await page.goto(`${app.url}/?welcome=0`, {
          waitUntil: 'domcontentloaded',
        });
        await page.waitForFunction(() => window.__godsEyeView?.sceneDirector, {
          timeout: 60000,
        });
        check(
          true,
          'The real app initializes behind the private gateway in Chromium',
        );
        const credentials = await page.evaluate(async () => ({
          omitted: (await fetch('/api/rail/feeds', { credentials: 'omit' }))
            .status,
          sameOrigin: (
            await fetch('/api/rail/feeds', { credentials: 'same-origin' })
          ).status,
        }));
        check(
          credentials.omitted === 401,
          'Browser credential omission cannot silently bypass the gateway',
        );
        check(
          credentials.sameOrigin === 200,
          'Browser same-origin credentials reach the keyless catalog',
        );
        const assetResponse = page.waitForResponse(
          (response) =>
            new URL(response.url()).pathname ===
            '/scene-assets/private-auth-probe.geojson',
        );
        await page.evaluate(async () => {
          const director = window.__godsEyeView.sceneDirector;
          try {
            await director._dataPacks.apply(
              {
                dataPacks: [
                  {
                    id: 'private-auth-probe',
                    version: 1,
                    format: 'geojson',
                    source: {
                      adapter: 'assets',
                      path: 'private-auth-probe.geojson',
                    },
                    attribution: {
                      text: 'Synthetic access probe',
                      license: 'CC0-1.0',
                    },
                    placement: { altitudeReference: 'ellipsoid' },
                  },
                ],
              },
              { dataPackIds: ['private-auth-probe'] },
            );
          } catch {
            // The synthetic file deliberately does not exist; its HTTP status decides.
          }
          director._dataPacks.clear();
        });
        check(
          [200, 404].includes((await assetResponse).status()),
          'The installed scene-asset adapter reaches the backend asset response instead of a gateway 401',
        );
      } finally {
        await browser.close();
      }
    }
    console.log(`RESULT ${checks} private-access checks passed`);
  } finally {
    await Promise.all(gateways.map(stop));
    for (const client of sockets.clients) client.terminate();
    await new Promise((resolve) => sockets.close(resolve));
    fixture.closeAllConnections();
    await new Promise((resolve) => fixture.close(resolve));
    await rm(stateDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(`Private-access gate failed: ${error.message}`);
  process.exitCode = 1;
});
