/**
 * Exercise the private Caddy gateway, first against a local fixture and then
 * against the real loopback app. Requires Caddy >= 2.11.9; no real credentials.
 * node scripts/qa-private-access.mjs --caddy /path/to/caddy --upstream http://127.0.0.1:4174
 */
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, stat, rm } from 'node:fs/promises';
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
  const viewers = Array.from({ length: 5 }, (_, i) => ({
    username: `viewer${i + 1}`,
    password: randomBytes(32).toString('base64url'),
  }));
  const credentialEnvironment = {
    PATH: process.env.PATH,
    GEV_PRIVATE_PASSWORD: password,
    ...Object.fromEntries(
      viewers.map((viewer, i) => [
        `GEV_VIEWER${i + 1}_PASSWORD`,
        viewer.password,
      ]),
    ),
  };
  const prepareUsers = fileURLToPath(
    new URL('../deploy/private/prepare-users.mjs', import.meta.url),
  );
  const usersFile = join(stateDir, 'users.caddy');
  const unsafeOutputs = ['public', 'dist', 'src'].map((directory) =>
    fileURLToPath(
      new URL(
        `../${directory}/${stateDir.split('/').at(-1)}-users.caddy`,
        import.meta.url,
      ),
    ),
  );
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
    const prepare = (file, environment) =>
      spawnSync(
        process.execPath,
        [prepareUsers, '--caddy', caddy, '--output', file],
        {
          env: environment,
          encoding: 'utf8',
          timeout: 60000,
        },
      );
    for (const [name, value] of [
      ['missing', undefined],
      ['short', 'short'],
      ['duplicate', password],
      ['control-character', `${viewers[0].password}\n`],
    ]) {
      const invalidFile = join(stateDir, `${name}.caddy`);
      const result = prepare(invalidFile, {
        ...credentialEnvironment,
        GEV_VIEWER1_PASSWORD: value,
      });
      check(
        result.status !== 0 &&
          (await stat(invalidFile).catch(() => null)) === null,
        `${name} credentials fail before a credential file is created`,
      );
    }
    const prepared = prepare(usersFile, credentialEnvironment);
    for (const output of unsafeOutputs) {
      const rejected = prepare(output, credentialEnvironment);
      check(
        rejected.status !== 0 &&
          (await stat(output).catch(() => null)) === null,
        'The helper refuses a credential file inside a served checkout directory',
      );
    }
    const usersText = await readFile(usersFile, 'utf8');
    const hashes = usersText
      .trim()
      .split('\n')
      .map((line) => line.split(' ')[1]);
    check(
      prepared.status === 0 &&
        hashes.length === 6 &&
        hashes.every((hash) => hash.startsWith('$argon2id$')) &&
        [
          password,
          ...viewers.map((viewer) => viewer.password),
          ...hashes,
        ].every(
          (value) => !`${prepared.stdout}${prepared.stderr}`.includes(value),
        ),
      'The preparation helper generates six Argon2id credentials without printing passwords or hashes',
    );
    check(
      ((await stat(usersFile)).mode & 0o777) === 0o600,
      'The generated credential file is owner-readable and writable only',
    );
    const previousUsers = await readFile(usersFile, 'utf8');
    const invalidReplacement = prepare(usersFile, {
      ...credentialEnvironment,
      GEV_VIEWER1_PASSWORD: password,
    });
    check(
      invalidReplacement.status !== 0 &&
        (await readFile(usersFile, 'utf8')) === previousUsers,
      'Invalid replacement credentials leave the existing credential file unchanged',
    );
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
    const ownerWrite = await fetch(gateway.url + '/api/admin/users', {
      method: 'POST',
      headers: { Authorization: authorization },
    });
    await ownerWrite.text();
    check(
      ownerWrite.status === 200,
      'Only the owner can reach a fixture administrative write; application guards still apply separately',
    );
    const ownerAdmin = await fetch(gateway.url + '/api/setup/status', {
      headers: { Authorization: authorization },
    });
    await ownerAdmin.text();
    check(
      ownerAdmin.status === 200,
      'The owner retains gateway access to administrative reads',
    );
    for (const viewer of viewers) {
      const viewerAuthorization = `Basic ${Buffer.from(`${viewer.username}:${viewer.password}`).toString('base64')}`;
      for (const method of ['GET', 'HEAD', 'OPTIONS']) {
        const read = await fetch(gateway.url + '/assets/app.js', {
          method,
          headers: { Authorization: viewerAuthorization },
        });
        await read.text();
        check(
          read.status === 200 && !requests.at(-1).authorization,
          `${viewer.username} can use ${method} without forwarding credentials`,
        );
      }
      for (const path of [
        '/admin',
        '/admin/users',
        '/api/admin/users',
        '/api/setup',
        '/api/setup/status?role=admin',
        '/api%2fsetup/status',
        '/API/SETUP/status',
        '/mcp',
        '/mcp/tools',
        '/__conformance/references/probe.png',
      ]) {
        const before = requests.length;
        const denied = await fetch(gateway.url + path, {
          headers: {
            Authorization: viewerAuthorization,
            'X-User': 'owner',
            'X-Role': 'admin',
            'X-Forwarded-User': 'owner',
            Cookie: 'role=admin; username=owner',
          },
        });
        await denied.text();
        check(
          denied.status === 403 && requests.length === before,
          `${viewer.username} cannot access ${path} or spoof an owner role`,
        );
      }
      for (const [method, path] of [
        ['POST', '/api/admin/users'],
        ['PUT', '/api/setup/keys'],
        ['PATCH', '/settings'],
        ['DELETE', '/anything'],
        ['POST', '/anything'],
        ['POST', '/api/overpass-extra'],
        ['PUT', '/api/overpass'],
        ['POST', '/api/radio/click'],
        ['DELETE', '/api/radio/click/example'],
      ]) {
        const before = requests.length;
        const denied = await fetch(gateway.url + path, {
          method,
          headers: { Authorization: viewerAuthorization },
        });
        await denied.text();
        check(
          denied.status === 403 && requests.length === before,
          `${viewer.username} cannot issue ${method} ${path}`,
        );
      }
      for (const path of ['/api/overpass', '/api/radio/click/example']) {
        const query = await fetch(gateway.url + path, {
          method: 'POST',
          headers: { Authorization: viewerAuthorization },
        });
        await query.text();
        check(
          query.status === 200 &&
            hasProxySignals(requests.at(-1)) &&
            !requests.at(-1).authorization,
          `${viewer.username} retains the bounded POST interaction ${path}`,
        );
      }
      const viewerAirQuality = await fetch(
        gateway.url + '/api/air-quality/openaq',
        {
          headers: { Authorization: viewerAuthorization },
        },
      );
      await viewerAirQuality.text();
      check(
        viewerAirQuality.status === 200 &&
          !hasProxySignals(requests.at(-1)) &&
          !requests.at(-1).authorization,
        `${viewer.username} retains the authenticated free OpenAQ exception`,
      );
      for (const [origin, site] of [
        ['https://foreign.example', 'same-origin'],
        [`https://${new URL(gateway.url).host}`, 'cross-site'],
      ]) {
        const refused = await fetch(gateway.url + '/api/air-quality/openaq', {
          headers: {
            Authorization: viewerAuthorization,
            Origin: origin,
            'Sec-Fetch-Site': site,
          },
        });
        await refused.text();
        check(
          refused.status === 403,
          `${viewer.username} cannot bypass the OpenAQ ${site} origin check`,
        );
      }
      const viewerUpgrade = await upgrade(gateway.url, {
        Authorization: viewerAuthorization,
      });
      check(
        viewerUpgrade.status === 101,
        `${viewer.username} retains authenticated WebSocket upgrades`,
      );
      const swapped = await fetch(gateway.url, {
        headers: {
          Authorization: `Basic ${Buffer.from(`${viewer.username}:${password}`).toString('base64')}`,
        },
      });
      await swapped.text();
      check(
        swapped.status === 401,
        `${viewer.username} cannot log in with the owner's password`,
      );
    }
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
      [password, ...viewers.map((viewer) => viewer.password), ...hashes].every(
        (value) => !html.includes(value),
      ),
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
    for (const viewer of viewers) {
      const headers = {
        Authorization: `Basic ${Buffer.from(`${viewer.username}:${viewer.password}`).toString('base64')}`,
        Origin: `https://${new URL(app.url).host}`,
        'Sec-Fetch-Site': 'same-origin',
      };
      for (const path of ['/', '/api/rail/feeds']) {
        const allowed = await fetch(app.url + path, { headers });
        await allowed.text();
        check(
          allowed.status === 200,
          `${viewer.username} can read the real application at ${path}`,
        );
      }
      for (const [path, method] of [
        ['/api/setup/status', 'GET'],
        ['/api/setup/keys', 'POST'],
        ['/api/admin/users', 'GET'],
        ['/mcp', 'GET'],
        ['/api/realtime/token', 'GET'],
      ]) {
        const denied = await fetch(app.url + path, { method, headers });
        await denied.text();
        check(
          denied.status === 403,
          `${viewer.username} retains the real app's protection: ${method} ${path}`,
        );
      }
      const query = await fetch(app.url + '/api/overpass', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'text/plain' },
        body: '',
      });
      await query.text();
      check(
        [400, 503].includes(query.status),
        `${viewer.username} reaches Overpass validation without administrative write access`,
      );
    }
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
    await Promise.all(unsafeOutputs.map((file) => rm(file, { force: true })));
  }
}

main().catch((error) => {
  console.error(`Private-access gate failed: ${error.message}`);
  process.exitCode = 1;
});
