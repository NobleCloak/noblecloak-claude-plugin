/**
 * scripts/lib/device-flow.mjs against a scripted stub authorization server.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';

import {
  DEVICE_CLIENT_ID,
  DEVICE_CODE_GRANT,
  DeviceFlowError,
  SLOW_DOWN_STEP_MS,
  deviceInstructions,
  newDeviceKey,
  pollForTokens,
  pollerLooksDead,
  requestDeviceCode,
} from '../scripts/lib/device-flow.mjs';
import { jwkThumbprint, publicJwkOf } from '../scripts/lib/dpop.mjs';

/** The two halves login.mjs runs (it splits them across a detached worker), run back to back. */
async function deviceSignIn({ endpoints, resource, scope, env, log = () => {}, sleep, now = Date.now }) {
  const grant = await requestDeviceCode({ endpoints, resource, scope, env });
  for (const line of deviceInstructions(grant)) log(line);
  const dpop = newDeviceKey();
  const tokens = await pollForTokens({
    tokenEndpoint: endpoints.token_endpoint,
    deviceCode: grant.deviceCode,
    clientId: grant.clientId,
    resource,
    expiresAt: now() + grant.expiresInS * 1000,
    intervalS: grant.intervalS,
    dpop,
    sleep,
    now,
  });
  return { tokens, dpop, clientId: grant.clientId };
}

const ACCESS_TOKEN = 'secret-access-token-value';

/** A stub AS. `tokenScript` is consumed one entry per token poll; the last repeats. */
async function authServer({ tokenScript, startStatus = 200, startBody } = {}) {
  const requests = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf-8')));
      requests.push({ path: req.url, headers: req.headers, form });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/device_authorization') {
        res.writeHead(startStatus);
        res.end(
          JSON.stringify(
            startBody ?? {
              device_code: 'dev-code',
              user_code: 'BCDF-GHJK',
              verification_uri: 'https://as.example/auth/oauth/device',
              verification_uri_complete: 'https://as.example/auth/oauth/device?user_code=BCDF-GHJK',
              expires_in: 600,
              interval: 5,
            }
          )
        );
        return;
      }
      const polls = requests.filter((r) => r.path === '/token').length;
      const step = tokenScript[Math.min(polls, tokenScript.length) - 1];
      res.writeHead(step.status);
      res.end(JSON.stringify(step.body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    requests,
    endpoints: { device_authorization_endpoint: `${url}/device_authorization`, token_endpoint: `${url}/token` },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const pending = { status: 400, body: { error: 'authorization_pending' } };
const approved = { status: 200, body: { access_token: ACCESS_TOKEN, refresh_token: 'r', expires_in: 3600, token_type: 'DPoP' } };

function harness() {
  const lines = [];
  const sleeps = [];
  return { lines, sleeps, log: (l) => lines.push(l), sleep: async (ms) => void sleeps.push(ms) };
}

const common = { resource: 'https://mcp.example', scope: 'mcp offline_access', env: {} };

test('shows the code and link, polls at the interval, grows it on slow_down, and returns the tokens with the key that signed the polls', async () => {
  const as = await authServer({ tokenScript: [pending, { status: 400, body: { error: 'slow_down' } }, pending, approved] });
  const h = harness();
  try {
    const out = await deviceSignIn({ ...common, endpoints: as.endpoints, log: h.log, sleep: h.sleep });
    assert.equal(out.tokens.access_token, ACCESS_TOKEN);
    assert.equal(out.clientId, DEVICE_CLIENT_ID);
    assert.deepEqual(h.sleeps, [5000, 5000, 5000 + SLOW_DOWN_STEP_MS, 5000 + SLOW_DOWN_STEP_MS], 'slow_down adds 5 s to every later wait');

    const start = as.requests[0];
    assert.deepEqual(start.form, { client_id: DEVICE_CLIENT_ID, scope: 'mcp offline_access', resource: 'https://mcp.example' });

    const polls = as.requests.filter((r) => r.path === '/token');
    assert.equal(polls.length, 4);
    for (const p of polls) {
      assert.equal(p.form.grant_type, DEVICE_CODE_GRANT);
      assert.equal(p.form.device_code, 'dev-code');
      assert.equal(p.form.client_id, DEVICE_CLIENT_ID);
      const header = JSON.parse(Buffer.from(p.headers.dpop.split('.')[0], 'base64url').toString('utf-8'));
      assert.equal(jwkThumbprint(header.jwk), jwkThumbprint(publicJwkOf(out.dpop.privateJwk)), 'every poll is signed by the returned key');
    }
    assert.equal(new Set(polls.map((p) => p.headers.dpop)).size, 4, 'each poll has its own proof');

    const shown = h.lines.join('\n');
    assert.match(shown, /BCDF-GHJK/);
    assert.match(shown, /https:\/\/as\.example\/auth\/oauth\/device\?user_code=BCDF-GHJK/);
    assert.doesNotMatch(shown, new RegExp(ACCESS_TOKEN), 'the token is never printed');
    assert.doesNotMatch(shown, /dev-code/, 'the device code is never printed');
  } finally {
    await as.close();
  }
});

test('access_denied and expired_token end the sign-in with their own message', async () => {
  for (const [error, code] of [
    ['access_denied', /denied/],
    ['expired_token', /expired/],
  ]) {
    const as = await authServer({ tokenScript: [pending, { status: 400, body: { error } }] });
    try {
      await assert.rejects(
        deviceSignIn({ ...common, endpoints: as.endpoints, ...harness() }),
        (err) => err instanceof DeviceFlowError && err.code === error && code.test(err.message)
      );
      assert.equal(as.requests.filter((r) => r.path === '/token').length, 2, 'no poll after the terminal answer');
    } finally {
      await as.close();
    }
  }
});

test('the code expiring on the clock stops the poll without another token request', async () => {
  const as = await authServer({ tokenScript: [pending], startBody: { device_code: 'd', user_code: 'U', verification_uri: 'https://as.example/d', expires_in: 10, interval: 5 } });
  let t = 0;
  const h = harness();
  try {
    await assert.rejects(
      deviceSignIn({ ...common, endpoints: as.endpoints, log: h.log, sleep: async (ms) => void (t += ms), now: () => t }),
      (err) => err.code === 'expired_token'
    );
    assert.equal(as.requests.filter((r) => r.path === '/token').length, 1, 'polled once at 5 s, stopped at 10 s');
    assert.match(h.lines.join('\n'), /Enter the code U there/, 'without a complete URI the code is shown on its own line');
  } finally {
    await as.close();
  }
});

test('a client the AS refuses for the device grant fails with the AS error, before any poll', async () => {
  const as = await authServer({ tokenScript: [pending], startStatus: 400, startBody: { error: 'unauthorized_client', error_description: 'client may not use the device grant' } });
  try {
    await assert.rejects(
      deviceSignIn({ ...common, endpoints: as.endpoints, ...harness() }),
      (err) => err.code === 'unauthorized_client' && /refused this client/.test(err.message)
    );
    assert.equal(as.requests.filter((r) => r.path === '/token').length, 0);
  } finally {
    await as.close();
  }
});

test('no device endpoint in the metadata, or no resource indicator, is a clear error and no request', async () => {
  const as = await authServer({ tokenScript: [pending] });
  try {
    await assert.rejects(deviceSignIn({ ...common, endpoints: { token_endpoint: as.endpoints.token_endpoint }, ...harness() }), (e) => e.code === 'no_device_endpoint');
    await assert.rejects(deviceSignIn({ ...common, resource: null, endpoints: as.endpoints, ...harness() }), (e) => e.code === 'invalid_target');
    assert.equal(as.requests.length, 0);
  } finally {
    await as.close();
  }
});

test('a transient 5xx on a poll is retried; three in a row end the sign-in', async () => {
  const boom = { status: 503, body: { error: 'temporarily_unavailable' } };
  const ok = await authServer({ tokenScript: [boom, boom, approved] });
  try {
    const out = await deviceSignIn({ ...common, endpoints: ok.endpoints, ...harness() });
    assert.equal(out.tokens.access_token, ACCESS_TOKEN);
  } finally {
    await ok.close();
  }
  const dead = await authServer({ tokenScript: [boom] });
  try {
    await assert.rejects(deviceSignIn({ ...common, endpoints: dead.endpoints, ...harness() }), (e) => e.code === 'temporarily_unavailable');
    assert.equal(dead.requests.filter((r) => r.path === '/token').length, 3);
  } finally {
    await dead.close();
  }
});

test('NOBLECLOAK_CLIENT_ID overrides the first-party client id', async () => {
  const as = await authServer({ tokenScript: [approved] });
  try {
    const out = await deviceSignIn({ ...common, env: { NOBLECLOAK_CLIENT_ID: 'pre-registered' }, endpoints: as.endpoints, ...harness() });
    assert.equal(out.clientId, 'pre-registered');
    assert.equal(as.requests[0].form.client_id, 'pre-registered');
  } finally {
    await as.close();
  }
});

test('onPoll is called before every poll with the current interval (the slow_down growth included)', async () => {
  const as = await authServer({ tokenScript: [pending, { status: 400, body: { error: 'slow_down' } }, approved] });
  try {
    const seen = [];
    const h = harness();
    const grant = await requestDeviceCode({ endpoints: as.endpoints, resource: common.resource, scope: common.scope, env: {} });
    await pollForTokens({
      tokenEndpoint: as.endpoints.token_endpoint,
      deviceCode: grant.deviceCode,
      clientId: grant.clientId,
      resource: common.resource,
      expiresAt: Date.now() + 600_000,
      intervalS: 5,
      dpop: newDeviceKey(),
      sleep: h.sleep,
      onPoll: ({ intervalMs }) => seen.push({ intervalMs, polled: as.requests.filter((r) => r.path === '/token').length }),
    });
    assert.deepEqual(seen, [
      { intervalMs: 5000, polled: 0 },
      { intervalMs: 5000, polled: 1 },
      { intervalMs: 5000 + SLOW_DOWN_STEP_MS, polled: 2 },
    ]);
  } finally {
    await as.close();
  }
});

test('pollerLooksDead: alive within three intervals + 25 s of the last poll (or of the start, before the first poll); dead after', () => {
  const now = Date.UTC(2026, 11, 23, 12, 0, 0);
  const base = { intervalS: 5, startedAt: new Date(now - 10_000).toISOString() };
  assert.equal(pollerLooksDead(base, now), false, 'before the first poll, measured from startedAt');
  assert.equal(pollerLooksDead({ ...base, startedAt: new Date(now - 41_000).toISOString() }, now), true, 'no poll ever, past 3 x 5 s + 25 s');
  assert.equal(pollerLooksDead({ ...base, lastPollAt: now - 39_000 }, now), false);
  assert.equal(pollerLooksDead({ ...base, lastPollAt: now - 41_000 }, now), true);
  assert.equal(pollerLooksDead({ ...base, lastPollAt: now - 41_000, intervalS: 10 }, now), false, 'the window scales with the interval');
  assert.equal(pollerLooksDead({ intervalS: 5 }, now), true, 'no timestamps at all');
});
