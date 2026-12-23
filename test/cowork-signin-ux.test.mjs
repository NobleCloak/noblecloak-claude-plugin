/**
 * What the person and the model are told in a Cowork task: the SessionStart
 * notice, and /noblecloak-status for each kind of sign-in.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { REFRESH_PATH, REPO_ROOT, makeStateDir, runScript, startStub } from './helpers.mjs';

const STATUS_PATH = join(REPO_ROOT, 'scripts', 'status.mjs');

function envFor(stub, dir, extra = {}) {
  return {
    NOBLECLOAK_ISSUER: stub.url,
    NOBLECLOAK_COO_URL: stub.url,
    NOBLECLOAK_STATE_DIR: dir,
    NOBLECLOAK_MCP_FILE: join(dir, 'mcp.json'),
    ...extra,
  };
}

function seedAuth(dir, stub, overrides = {}) {
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      accessToken: 'a.b.c',
      refreshToken: 'r',
      expiresAt: Date.now() + 3_600_000,
      tokenType: 'Bearer',
      authenticatedAt: '2026-12-23T10:00:00.000Z',
      issuer: stub.url,
      ...overrides,
    })
  );
}

// ── SessionStart notice ─────────────────────────────────────────────────────

test('SessionStart in a Cowork task, signed out: the person is told to type /noblecloak-login (systemMessage); the model is told not to run it', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const result = await runScript(REFRESH_PATH, envFor(stub, dir, { CLAUDE_CODE_ENTRYPOINT: 'remote_cowork' }));
    assert.equal(result.code, 0);
    const out = JSON.parse(result.stdout);
    assert.match(out.systemMessage, /type \/noblecloak-login/);
    assert.match(out.systemMessage, /code and a link/);
    const context = out.hookSpecificOutput.additionalContext;
    assert.match(context, /governance not active/);
    assert.match(context, /Do not run \/noblecloak-login yourself/);
    assert.equal(stub.requests.length, 0, 'no network call');
  } finally {
    await stub.close();
  }
});

test('SessionStart outside Cowork, signed out: unchanged (a context line, no user-visible message)', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const result = await runScript(REFRESH_PATH, envFor(stub, dir, { CLAUDE_CODE_ENTRYPOINT: 'cli' }));
    const out = JSON.parse(result.stdout);
    assert.equal('systemMessage' in out, false);
    assert.match(out.hookSpecificOutput.additionalContext, /run \/noblecloak-login/);
    assert.doesNotMatch(out.hookSpecificOutput.additionalContext, /yourself/);
  } finally {
    await stub.close();
  }
});

// ── /noblecloak-status ──────────────────────────────────────────────────────

test('status: a device sign-in shows the flow, DPoP binding, the expiry, and that it ends with the task', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  const expiresAt = Date.UTC(2030, 0, 2, 3, 4, 5);
  seedAuth(dir, stub, { tokenType: 'DPoP', signInFlow: 'device', clientId: 'noblecloak-claude-code-plugin', dpop: { privateJwk: { kty: 'EC' } }, expiresAt });
  try {
    const { stdout } = await runScript(STATUS_PATH, envFor(stub, dir, { CLAUDE_CODE_ENTRYPOINT: 'remote_cowork' }));
    assert.match(stdout, /Signed in via: device code \(RFC 8628\); tokens are DPoP-bound/);
    assert.match(stdout, /Access token expires: 2030-01-02T03:04:05\.000Z/);
    assert.match(stdout, /ends with the task/);
  } finally {
    await stub.close();
  }
});

test('status: --device on a laptop (not a Cowork task) shows the flow but not the ends-with-the-task note', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedAuth(dir, stub, { tokenType: 'DPoP', signInFlow: 'device', clientId: 'noblecloak-claude-code-plugin', dpop: { privateJwk: { kty: 'EC' } } });
  try {
    for (const extra of [{}, { CLAUDE_CODE_ENTRYPOINT: 'cli' }]) {
      const { stdout } = await runScript(STATUS_PATH, envFor(stub, dir, extra));
      assert.match(stdout, /Signed in via: device code \(RFC 8628\)/);
      assert.doesNotMatch(stdout, /ends with the task/);
    }
  } finally {
    await stub.close();
  }
});

test('status: a loopback sign-in (and an auth.json from before the field existed) shows loopback and no end-with-task note', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    for (const overrides of [{ signInFlow: 'loopback' }, {}]) {
      seedAuth(dir, stub, overrides);
      const { stdout } = await runScript(STATUS_PATH, envFor(stub, dir));
      assert.match(stdout, /Signed in via: loopback browser\n/);
      assert.doesNotMatch(stdout, /ends with the task/);
      assert.doesNotMatch(stdout, /DPoP-bound/);
    }
  } finally {
    await stub.close();
  }
});

test('status: a device sign-in waiting for approval shows its code and link, even with no sign-in saved yet', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  writeFileSync(
    join(dir, 'device-signin.json'),
    JSON.stringify({ state: 'pending', userCode: 'BCDF-GHJK', link: 'https://as.example/device?user_code=BCDF-GHJK', startedAt: new Date().toISOString(), lastPollAt: Date.now() - 2000, intervalS: 5, expiresAt: Date.now() + 300_000, deviceCode: 'secret' })
  );
  try {
    const { stdout } = await runScript(STATUS_PATH, envFor(stub, dir));
    assert.match(stdout, /Device sign-in: waiting for approval of code BCDF-GHJK/);
    assert.match(stdout, /https:\/\/as\.example\/device\?user_code=BCDF-GHJK/);
    assert.match(stdout, /Status: Not connected/);
    assert.doesNotMatch(stdout, /secret/, 'the device code is never printed');
  } finally {
    await stub.close();
  }
});

test('status: a pending code whose poller stopped says so instead of "waiting", and names the fix', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  const record = { state: 'pending', userCode: 'BCDF-GHJK', link: 'l', intervalS: 5, startedAt: new Date(Date.now() - 200_000).toISOString(), expiresAt: Date.now() + 300_000, deviceCode: 'secret' };
  try {
    writeFileSync(join(dir, 'device-signin.json'), JSON.stringify({ ...record, lastPollAt: Date.now() - 120_000 }));
    let { stdout } = await runScript(STATUS_PATH, envFor(stub, dir));
    assert.match(stdout, /background poller for code BCDF-GHJK is not running/);
    assert.match(stdout, /Run \/noblecloak-login again/);
    assert.doesNotMatch(stdout, /waiting for approval/);
    writeFileSync(join(dir, 'device-signin.json'), JSON.stringify(record));
    ({ stdout } = await runScript(STATUS_PATH, envFor(stub, dir)));
    assert.match(stdout, /not running \(last poll never\)/);
  } finally {
    await stub.close();
  }
});

test('status: an expired pending code and a failed attempt each say so and name the fix', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    writeFileSync(join(dir, 'device-signin.json'), JSON.stringify({ state: 'pending', userCode: 'BCDF-GHJK', link: 'l', expiresAt: Date.now() - 1000 }));
    assert.match((await runScript(STATUS_PATH, envFor(stub, dir))).stdout, /code BCDF-GHJK expired before it was approved\. Run \/noblecloak-login again/);
    writeFileSync(join(dir, 'device-signin.json'), JSON.stringify({ state: 'failed', failedAt: '2026-12-23T10:00:00.000Z', reason: 'the sign-in was denied on the approval page', userCode: 'X' }));
    assert.match((await runScript(STATUS_PATH, envFor(stub, dir))).stdout, /Device sign-in: failed at 2026-12-23T10:00:00\.000Z — the sign-in was denied on the approval page\. Run \/noblecloak-login again/);
  } finally {
    await stub.close();
  }
});
