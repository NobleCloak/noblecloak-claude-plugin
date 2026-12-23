/**
 * A DPoP-bound sign-in (the device flow's) authenticates every request the
 * plugin makes to COO and the gateway as `DPoP <token>` plus a fresh proof, and
 * proves possession of its key on the refresh grant. A plain sign-in is unchanged.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  EMIT_DELIVERED,
  emitAuditEvent,
  loadAuthState,
  probeCatalog,
  refreshAuthState,
} from '../scripts/lib/governance.mjs';
import { generateDpopKey } from '../scripts/lib/dpop.mjs';
import { REPO_ROOT, decisionOf, hookInput, makeStateDir, runHook, runScript, startStub, stubEnv } from './helpers.mjs';

const TOKEN = 'device-access-token';
const part = (jwt, i) => JSON.parse(Buffer.from(jwt.split('.')[i], 'base64url').toString('utf-8'));

function proofVerifies(jwt) {
  const [h, p, s] = jwt.split('.');
  return verify(
    'sha256',
    Buffer.from(`${h}.${p}`),
    { key: createPublicKey({ key: part(jwt, 0).jwk, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
    Buffer.from(s, 'base64url')
  );
}

/** Seed auth.json for the stub's issuer. `bound` adds the device-flow fields. */
function seedSignIn(dir, stub, { bound, expiresAt = Date.now() + 3_600_000 }) {
  const key = generateDpopKey();
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      accessToken: TOKEN,
      refreshToken: 'refresh-1',
      expiresAt,
      tokenType: bound ? 'DPoP' : 'Bearer',
      authenticatedAt: new Date().toISOString(),
      issuer: stub.url,
      orgId: 'org-1',
      ...(bound ? { signInFlow: 'device', clientId: 'noblecloak-claude-code-plugin', dpop: { privateJwk: key.privateJwk } } : {}),
    })
  );
  return key;
}

const noDevToken = { NOBLECLOAK_DEV_TOKEN: '' };

function assertBoundRequest(req, { method, path, stub }) {
  assert.equal(req.headers.authorization, `DPoP ${TOKEN}`);
  const proof = req.headers.dpop;
  assert.ok(proof, 'a DPoP proof header is sent');
  assert.equal(proofVerifies(proof), true);
  const claims = part(proof, 1);
  assert.equal(claims.htm, method);
  assert.equal(claims.htu, `${stub.url}${path}`);
  assert.equal(claims.ath, createHash('sha256').update(TOKEN).digest('base64url'));
}

test('PreToolUse resolve: a bound sign-in sends DPoP + a proof for the resolve URL; each call has its own proof', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedSignIn(dir, stub, { bound: true });
  try {
    const env = stubEnv(stub, dir, noDevToken);
    for (const id of ['toolu_a', 'toolu_b']) {
      const r = await runHook(hookInput({ tool_use_id: id }), env);
      assert.equal(decisionOf(r), 'allow', r.stderr);
    }
    const resolves = stub.requests.filter((r) => r.path === '/v1/coo/local/resolve');
    assert.equal(resolves.length, 2);
    for (const req of resolves) assertBoundRequest(req, { method: 'POST', path: '/v1/coo/local/resolve', stub });
    assert.notEqual(part(resolves[0].headers.dpop, 1).jti, part(resolves[1].headers.dpop, 1).jti, 'a proof is never reused');
  } finally {
    await stub.close();
  }
});

test('a sign-in with no key keeps sending Bearer and no proof', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedSignIn(dir, stub, { bound: false });
  try {
    const r = await runHook(hookInput(), stubEnv(stub, dir, noDevToken));
    assert.equal(decisionOf(r), 'allow', r.stderr);
    const req = stub.requests.find((x) => x.path === '/v1/coo/local/resolve');
    assert.equal(req.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(req.headers.dpop, undefined);
  } finally {
    await stub.close();
  }
});

test('audit events: a bound sign-in posts /v1/coo/local/events with DPoP + a proof for that URL', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedSignIn(dir, stub, { bound: true });
  try {
    const env = stubEnv(stub, dir, noDevToken);
    assert.equal(await emitAuditEvent({ id: 'toolu_x:pre', subject: 's1' }, env), EMIT_DELIVERED);
    const req = stub.requests.find((x) => x.path === '/v1/coo/local/events');
    assertBoundRequest(req, { method: 'POST', path: '/v1/coo/local/events', stub });
  } finally {
    await stub.close();
  }
});

test('refresh grant: a bound sign-in proves possession of its key and presents its own client_id; the key survives the rotation', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  const key = seedSignIn(dir, stub, { bound: true, expiresAt: Date.now() - 1000 });
  try {
    const env = stubEnv(stub, dir, noDevToken);
    const updated = await refreshAuthState(env);
    assert.equal(updated.accessToken, 'refreshed-token');
    const req = stub.requests.find((x) => x.path === '/auth/oauth/token');
    assert.equal(req.headers.dpop && proofVerifies(req.headers.dpop), true);
    const claims = part(req.headers.dpop, 1);
    assert.equal(claims.htm, 'POST');
    assert.equal(claims.htu, `${stub.url}/auth/oauth/token`);
    assert.equal('ath' in claims, false, 'no access token at the token endpoint');
    assert.deepEqual(part(req.headers.dpop, 0).jwk, { crv: 'P-256', kty: 'EC', x: key.publicJwk.x, y: key.publicJwk.y }, 'signed by the sign-in key');
    assert.equal(new URLSearchParams(req.rawBody).get('client_id'), 'noblecloak-claude-code-plugin');
    const saved = loadAuthState(env);
    assert.equal(saved.dpop.privateJwk.d, key.privateJwk.d);
    assert.equal(saved.signInFlow, 'device');
  } finally {
    await stub.close();
  }
});

test('refresh grant for a plain sign-in sends no proof (unchanged)', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedSignIn(dir, stub, { bound: false, expiresAt: Date.now() - 1000 });
  try {
    await refreshAuthState(stubEnv(stub, dir, noDevToken));
    const req = stub.requests.find((x) => x.path === '/auth/oauth/token');
    assert.equal(req.headers.dpop, undefined);
  } finally {
    await stub.close();
  }
});

test('catalog probe: DPoP + a proof for the gateway URL when given the bound sign-in', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedSignIn(dir, stub, { bound: true });
  const mcp = join(dir, 'mcp.json');
  writeFileSync(mcp, JSON.stringify({ mcpServers: { noblecloak: { type: 'http', url: `${stub.url}/v1/mcp` } } }));
  try {
    const env = stubEnv(stub, dir, { ...noDevToken, NOBLECLOAK_MCP_FILE: mcp });
    await probeCatalog(TOKEN, env, { credentials: loadAuthState(env) });
    const req = stub.requests.find((x) => x.path === '/v1/mcp');
    assertBoundRequest(req, { method: 'POST', path: '/v1/mcp', stub });
    // Without the credentials the same call is a plain Bearer.
    await probeCatalog(TOKEN, env);
    const plain = stub.requests.filter((x) => x.path === '/v1/mcp')[1];
    assert.equal(plain.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(plain.headers.dpop, undefined);
  } finally {
    await stub.close();
  }
});

const REFRESHED = 'refreshed-token';

function assertBoundRefreshedRequest(req, stub, path) {
  assert.equal(req.headers.authorization, `DPoP ${REFRESHED}`, 'the refreshed token is sent as DPoP, not Bearer');
  const claims = part(req.headers.dpop, 1);
  assert.equal(proofVerifies(req.headers.dpop), true);
  assert.equal(claims.htu, `${stub.url}${path}`);
  assert.equal(claims.ath, createHash('sha256').update(REFRESHED).digest('base64url'), 'the proof binds the refreshed token');
}

test('PreToolUse resolve: an expired bound sign-in refreshes, then resolves with DPoP + a proof over the NEW token', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedSignIn(dir, stub, { bound: true, expiresAt: Date.now() - 1000 });
  try {
    const r = await runHook(hookInput(), stubEnv(stub, dir, noDevToken));
    assert.equal(decisionOf(r), 'allow', r.stderr);
    assert.equal(stub.requests.filter((x) => x.path === '/auth/oauth/token').length, 1, 'refreshed once');
    const resolves = stub.requests.filter((x) => x.path === '/v1/coo/local/resolve');
    assert.equal(resolves.length, 1);
    assertBoundRefreshedRequest(resolves[0], stub, '/v1/coo/local/resolve');
  } finally {
    await stub.close();
  }
});

test('PreToolUse resolve: a 401 on the first attempt refreshes and retries with DPoP + a proof over the NEW token', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedSignIn(dir, stub, { bound: true });
  stub.resolveResponses = [
    { status: 401, body: { error: 'unauthorized' } },
    { status: 200, body: { mode: 'always_allow', source: 'default_side_effect', side_effect_level: 'read' } },
  ];
  try {
    const r = await runHook(hookInput(), stubEnv(stub, dir, noDevToken));
    assert.equal(decisionOf(r), 'allow', r.stderr);
    const resolves = stub.requests.filter((x) => x.path === '/v1/coo/local/resolve');
    assert.equal(resolves.length, 2);
    assertBoundRequest(resolves[0], { method: 'POST', path: '/v1/coo/local/resolve', stub });
    assertBoundRefreshedRequest(resolves[1], stub, '/v1/coo/local/resolve');
  } finally {
    await stub.close();
  }
});

test('/noblecloak-status: the catalog probe for a bound sign-in goes to the gateway as DPoP + a proof', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedSignIn(dir, stub, { bound: true });
  const mcp = join(dir, 'mcp.json');
  writeFileSync(mcp, JSON.stringify({ mcpServers: { noblecloak: { type: 'http', url: `${stub.url}/v1/mcp` } } }));
  try {
    const result = await runScript(join(REPO_ROOT, 'scripts', 'status.mjs'), {
      NOBLECLOAK_ISSUER: stub.url,
      NOBLECLOAK_COO_URL: stub.url,
      NOBLECLOAK_STATE_DIR: dir,
      NOBLECLOAK_MCP_FILE: mcp,
    });
    assert.equal(result.code, 0, result.stderr);
    const req = stub.requests.find((x) => x.path === '/v1/mcp');
    assert.ok(req, 'status probed the gateway');
    assertBoundRequest(req, { method: 'POST', path: '/v1/mcp', stub });
  } finally {
    await stub.close();
  }
});

test('wiring (source scan): no COO or gateway request builds its own Bearer header', () => {
  for (const file of ['scripts/hooks/pre-tool-use.mjs', 'scripts/status.mjs']) {
    assert.doesNotMatch(readFileSync(join(REPO_ROOT, file), 'utf-8'), /Authorization: `Bearer/, `${file} goes through authHeaders`);
  }
  const gov = readFileSync(join(REPO_ROOT, 'scripts/lib/governance.mjs'), 'utf-8');
  const bearers = gov.split('\n').filter((l) => l.includes('Authorization: `Bearer'));
  assert.deepEqual(bearers, [], 'governance.mjs sends every Authorization header through authHeaders');
});
