/**
 * scripts/login.mjs, device flow, end to end against a scripted authorization
 * server: the command returns at once with the code, a detached worker finishes
 * the sign-in, and auth.json / device-signin.json show the outcome.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { REPO_ROOT, makeStateDir } from './helpers.mjs';

const LOGIN_PATH = join(REPO_ROOT, 'scripts', 'login.mjs');
const ACCESS_TOKEN = [{ alg: 'none' }, { sub: 'user-1', org_id: 'org-1' }].map((x) => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.') + '.sig';

/** Stub AS. `tokenReply(n)` answers the n-th token poll; `withDeviceEndpoint: false` drops the device endpoint from the metadata. */
async function authServer({ tokenReply, withDeviceEndpoint = true } = {}) {
  const requests = [];
  let base = '';
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf-8')));
      requests.push({ path: req.url, headers: req.headers, form });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/.well-known/oauth-authorization-server') {
        res.end(
          JSON.stringify({
            issuer: base,
            authorization_endpoint: `${base}/auth/oauth/authorize`,
            token_endpoint: `${base}/auth/oauth/token`,
            registration_endpoint: `${base}/auth/oauth/register`,
            ...(withDeviceEndpoint ? { device_authorization_endpoint: `${base}/auth/oauth/device_authorization` } : {}),
          })
        );
      } else if (req.url === '/auth/oauth/device_authorization') {
        res.end(
          JSON.stringify({
            device_code: 'DEVICE-CODE-SECRET',
            user_code: 'BCDF-GHJK',
            verification_uri: `${base}/auth/oauth/device`,
            verification_uri_complete: `${base}/auth/oauth/device?user_code=BCDF-GHJK`,
            expires_in: 600,
            interval: 0,
          })
        );
      } else if (req.url === '/auth/oauth/token') {
        const reply = tokenReply(requests.filter((r) => r.path === req.url).length);
        res.writeHead(reply.status);
        res.end(JSON.stringify(reply.body));
      } else {
        res.writeHead(404);
        res.end('{}');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  return { url: base, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

const pending = { status: 400, body: { error: 'authorization_pending' } };
const approved = (extra = {}) => ({
  status: 200,
  body: { access_token: ACCESS_TOKEN, refresh_token: 'r-1', expires_in: 3600, token_type: 'DPoP', ...extra },
});

function envFor(as, extra = {}) {
  const dir = makeStateDir();
  const mcp = join(dir, 'mcp.json');
  writeFileSync(mcp, JSON.stringify({ mcpServers: { noblecloak: { type: 'http', url: 'https://mcp.example.test/v1/mcp' } } }));
  return {
    dir,
    env: { PATH: process.env.PATH, NOBLECLOAK_STATE_DIR: dir, NOBLECLOAK_ISSUER: as.url, NOBLECLOAK_MCP_FILE: mcp, ...extra },
  };
}

function runLogin(env, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [LOGIN_PATH, ...args], { env }, (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr }));
  });
}

async function until(predicate, what) {
  const give = Date.now() + 8000;
  while (Date.now() < give) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.fail(`timed out waiting for ${what}`);
}

const readJson = (file) => JSON.parse(readFileSync(file, 'utf-8'));

test('--device prints the code and link and returns at once; the worker then saves a DPoP-bound, device-flow sign-in', async () => {
  const as = await authServer({ tokenReply: (n) => (n < 2 ? pending : approved()) });
  const { dir, env } = envFor(as);
  try {
    const { code, stdout, stderr } = await runLogin(env, ['--device']);
    assert.equal(code, 0, stderr);
    assert.match(stdout, /BCDF-GHJK/);
    assert.match(stdout, /\/auth\/oauth\/device\?user_code=BCDF-GHJK/);
    assert.doesNotMatch(stdout + stderr, /DEVICE-CODE-SECRET/, 'the device code is never printed');
    // The worker may already have finished; the mode check only applies while the file is there.
    if (existsSync(join(dir, 'device-signin.json'))) {
      assert.equal(statSync(join(dir, 'device-signin.json')).mode & 0o777, 0o600, 'the pending file (device code, key) is owner-only');
    }

    const request = as.requests.find((r) => r.path === '/auth/oauth/device_authorization');
    assert.deepEqual(request.form, { client_id: 'noblecloak-claude-code-plugin', scope: 'mcp offline_access', resource: 'https://mcp.example.test' });

    await until(() => existsSync(join(dir, 'auth.json')), 'the worker to save auth.json');
    const auth = readJson(join(dir, 'auth.json'));
    assert.equal(auth.accessToken, ACCESS_TOKEN);
    assert.equal(auth.signInFlow, 'device');
    assert.equal(auth.clientId, 'noblecloak-claude-code-plugin');
    assert.equal(auth.tokenType, 'DPoP');
    assert.equal(auth.orgId, 'org-1');
    assert.equal(auth.issuer, as.url);
    assert.equal(auth.dpop.privateJwk.kty, 'EC');
    assert.equal(statSync(join(dir, 'auth.json')).mode & 0o777, 0o600);
    assert.equal(existsSync(join(dir, 'device-signin.json')), false, 'the pending file is gone once the sign-in is saved');
    assert.ok(as.requests.filter((r) => r.path === '/auth/oauth/token').every((r) => r.headers.dpop), 'every poll carried a DPoP proof');
  } finally {
    await as.close();
  }
});

test('the worker stamps lastPollAt and the current interval into device-signin.json before each poll', async () => {
  const dirBox = {};
  const snapshots = [];
  const as = await authServer({
    tokenReply: (n) => {
      snapshots.push(readJson(join(dirBox.dir, 'device-signin.json')));
      return n < 3 ? pending : approved();
    },
  });
  const { dir, env } = envFor(as);
  dirBox.dir = dir;
  try {
    const before = Date.now();
    const { code, stderr } = await runLogin(env, ['--device']);
    assert.equal(code, 0, stderr);
    await until(() => existsSync(join(dir, 'auth.json')), 'the worker to save auth.json');
    assert.equal(snapshots.length, 3);
    for (const s of snapshots) {
      assert.equal(s.state, 'pending');
      assert.equal(s.deviceCode, 'DEVICE-CODE-SECRET', 'the stamp keeps the rest of the record');
      assert.ok(s.lastPollAt >= before && s.lastPollAt <= Date.now(), 'lastPollAt is set before the poll request');
      assert.equal(s.intervalS, 0);
    }
  } finally {
    await as.close();
  }
});

test('CLAUDE_CODE_ENTRYPOINT=remote_cowork takes the device flow without the flag, and registers no loopback client', async () => {
  const as = await authServer({ tokenReply: () => approved() });
  const { dir, env } = envFor(as, { CLAUDE_CODE_ENTRYPOINT: 'remote_cowork' });
  try {
    const { code, stdout } = await runLogin(env, []);
    assert.equal(code, 0);
    assert.match(stdout, /BCDF-GHJK/);
    await until(() => existsSync(join(dir, 'auth.json')), 'the worker to save auth.json');
    assert.equal(as.requests.some((r) => r.path === '/auth/oauth/register'), false, 'no dynamic client registration');
    assert.equal(existsSync(join(dir, 'client.json')), false, 'client.json (the loopback DCR client) is untouched');
  } finally {
    await as.close();
  }
});

test('a Bearer token from the AS is saved without a key', async () => {
  const as = await authServer({ tokenReply: () => approved({ token_type: 'Bearer' }) });
  const { dir, env } = envFor(as);
  try {
    await runLogin(env, ['--device']);
    await until(() => existsSync(join(dir, 'auth.json')), 'auth.json');
    const auth = readJson(join(dir, 'auth.json'));
    assert.equal(auth.tokenType, 'Bearer');
    assert.equal('dpop' in auth, false);
    assert.equal(auth.signInFlow, 'device');
  } finally {
    await as.close();
  }
});

test('a denied approval leaves a failed record for /noblecloak-status and no sign-in; the device code and key are dropped', async () => {
  const as = await authServer({ tokenReply: () => ({ status: 400, body: { error: 'access_denied' } }) });
  const { dir, env } = envFor(as);
  try {
    await runLogin(env, ['--device']);
    await until(() => existsSync(join(dir, 'device-signin.json')) && readJson(join(dir, 'device-signin.json')).state === 'failed', 'the failed record');
    const record = readJson(join(dir, 'device-signin.json'));
    assert.match(record.reason, /denied/);
    assert.equal(record.userCode, 'BCDF-GHJK');
    assert.equal('deviceCode' in record, false);
    assert.equal('dpop' in record, false);
    assert.equal(existsSync(join(dir, 'auth.json')), false);
  } finally {
    await as.close();
  }
});

test('a worker whose device-signin.json was replaced does not save its sign-in', async () => {
  const dirBox = {};
  let polls = 0;
  let approvalsServed = 0;
  const as = await authServer({
    tokenReply: () => {
      polls += 1;
      // A newer sign-in replaces the record while this worker waits on a poll (it holds no lock and writes
      // nothing then, exactly as when the newer sign-in takes the auth lock). The next poll approves.
      if (polls === 1) {
        const file = join(dirBox.dir, 'device-signin.json');
        writeFileSync(file, JSON.stringify({ ...readJson(file), deviceCode: 'A-NEWER-LOGIN' }));
        return pending;
      }
      approvalsServed += 1;
      return approved();
    },
  });
  const { dir, env } = envFor(as);
  dirBox.dir = dir;
  try {
    await runLogin(env, ['--device']);
    await until(() => approvalsServed > 0, 'the worker to receive the approval');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(existsSync(join(dir, 'auth.json')), false, 'the superseded worker discarded its result');
  } finally {
    await as.close();
  }
});

test('security: the worker stamps device-signin.json only under the auth lock, so it never puts back a record a newer sign-in replaced', async () => {
  let approve = false;
  let approvalsServed = 0;
  const as = await authServer({
    tokenReply: () => {
      if (!approve) return pending;
      approvalsServed += 1;
      return approved();
    },
  });
  const { dir, env } = envFor(as);
  const file = join(dir, 'device-signin.json');
  const lock = join(dir, 'auth.json.lock');
  try {
    await runLogin(env, ['--device']);
    await until(() => existsSync(file) && readJson(file).lastPollAt !== undefined, 'the first heartbeat');
    // A newer sign-in holds the auth lock while it replaces the record.
    writeFileSync(lock, 'held-by-a-newer-sign-in');
    await new Promise((r) => setTimeout(r, 150)); // let a heartbeat already inside the lock finish
    const held = readFileSync(file, 'utf8');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(readFileSync(file, 'utf8'), held, 'no heartbeat write while another process holds the lock');
    writeFileSync(file, JSON.stringify({ ...readJson(file), deviceCode: 'A-NEWER-LOGIN' }));
    rmSync(lock, { force: true });
    approve = true;
    await until(() => approvalsServed > 0, 'the worker to receive the approval');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(readJson(file).deviceCode, 'A-NEWER-LOGIN', 'the newer record was not overwritten');
    assert.equal(existsSync(join(dir, 'auth.json')), false, 'the superseded worker saved nothing');
  } finally {
    rmSync(lock, { force: true });
    await as.close();
  }
});

test('security: a new device sign-in writes device-signin.json only under the auth lock', async () => {
  const as = await authServer({ tokenReply: () => pending });
  const { dir, env } = envFor(as);
  const lock = join(dir, 'auth.json.lock');
  try {
    writeFileSync(lock, 'held-by-another-sign-in');
    const login = runLogin(env, ['--device']);
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(existsSync(join(dir, 'device-signin.json')), false, 'nothing written while another process holds the lock');
    rmSync(lock, { force: true });
    const { code } = await login;
    assert.equal(code, 0);
    assert.equal(readJson(join(dir, 'device-signin.json')).state, 'pending');
  } finally {
    rmSync(lock, { force: true });
    await as.close();
  }
});

test('security: a failed worker writes its failed record only under the auth lock, and not over a newer record', async () => {
  const lockBox = {};
  let denials = 0;
  const as = await authServer({
    tokenReply: () => {
      // A newer sign-in takes the auth lock just as this worker's code is refused.
      if (denials === 0) writeFileSync(lockBox.lock, 'held-by-a-newer-sign-in');
      denials += 1;
      return { status: 400, body: { error: 'access_denied' } };
    },
  });
  const { dir, env } = envFor(as);
  const file = join(dir, 'device-signin.json');
  const lock = join(dir, 'auth.json.lock');
  lockBox.lock = lock;
  try {
    await runLogin(env, ['--device']);
    await until(() => denials > 0, 'the refusal');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(readJson(file).state, 'pending', 'no failed record while another process holds the lock');
    writeFileSync(file, JSON.stringify({ ...readJson(file), deviceCode: 'A-NEWER-LOGIN' }));
    rmSync(lock, { force: true });
    await new Promise((r) => setTimeout(r, 400));
    const record = readJson(file);
    assert.equal(record.deviceCode, 'A-NEWER-LOGIN');
    assert.equal(record.state, 'pending', 'the newer record was not overwritten with a failed one');
  } finally {
    rmSync(lock, { force: true });
    await as.close();
  }
});

test('no device endpoint in the metadata: exit 1 with the reason, nothing written', async () => {
  const as = await authServer({ tokenReply: () => pending, withDeviceEndpoint: false });
  const { dir, env } = envFor(as);
  try {
    const { code, stderr } = await runLogin(env, ['--device']);
    assert.equal(code, 1);
    assert.match(stderr, /device_authorization_endpoint/);
    assert.match(stderr, /without --device/);
    assert.equal(existsSync(join(dir, 'device-signin.json')), false);
  } finally {
    await as.close();
  }
});

test('--device with an email in the same argument (the command template passes one entry): the email is noted as unused', async () => {
  const as = await authServer({ tokenReply: () => approved() });
  const { env } = envFor(as);
  try {
    const { code, stdout } = await runLogin(env, ['--device a@b.com']);
    assert.equal(code, 0);
    assert.match(stdout, /email address is not used by the device sign-in/);
  } finally {
    await as.close();
  }
});

test('/noblecloak-logout removes a pending device sign-in, so its worker saves nothing', async () => {
  const dir = makeStateDir();
  writeFileSync(join(dir, 'device-signin.json'), JSON.stringify({ state: 'pending', deviceCode: 'x' }));
  await new Promise((resolve, reject) =>
    execFile(process.execPath, [join(REPO_ROOT, 'scripts', 'logout.mjs')], { env: { PATH: process.env.PATH, NOBLECLOAK_STATE_DIR: dir } }, (err) => (err ? reject(err) : resolve()))
  );
  assert.equal(existsSync(join(dir, 'device-signin.json')), false);
});

test('security: an approved worker saves only under the auth lock, and discards its result if a logout ran meanwhile', async () => {
  let approve = false;
  let approvalsServed = 0;
  const lockBox = {};
  const as = await authServer({
    tokenReply: () => {
      if (!approve) return pending;
      // Another process (a logout) takes the auth lock just as the approval is sent.
      if (approvalsServed === 0) writeFileSync(lockBox.lock, 'held-by-logout');
      approvalsServed += 1;
      return approved();
    },
  });
  const { dir, env } = envFor(as);
  const lock = join(dir, 'auth.json.lock');
  lockBox.lock = lock;
  try {
    await runLogin(env, ['--device']);
    await until(() => as.requests.some((r) => r.path === '/auth/oauth/token'), 'the first poll');
    approve = true;
    await until(() => approvalsServed > 0, 'the worker to receive the approval');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(existsSync(join(dir, 'auth.json')), false, 'no save while another process holds the lock');
    // The logout cancels the pending sign-in, then releases the lock.
    rmSync(join(dir, 'device-signin.json'), { force: true });
    rmSync(lock, { force: true });
    await new Promise((r) => setTimeout(r, 500));
    assert.equal(existsSync(join(dir, 'auth.json')), false, 'the worker saw the cancellation under the lock and saved nothing');
  } finally {
    rmSync(lock, { force: true });
    await as.close();
  }
});

test('security: /noblecloak-logout waits for the auth lock, then clears the sign-in and the pending device sign-in', async () => {
  const dir = makeStateDir();
  writeFileSync(join(dir, 'auth.json'), JSON.stringify({ accessToken: 'a' }));
  writeFileSync(join(dir, 'device-signin.json'), JSON.stringify({ state: 'pending', deviceCode: 'x' }));
  const lock = join(dir, 'auth.json.lock');
  writeFileSync(lock, 'held-by-worker');
  const done = new Promise((resolve, reject) =>
    execFile(process.execPath, [join(REPO_ROOT, 'scripts', 'logout.mjs')], { env: { PATH: process.env.PATH, NOBLECLOAK_STATE_DIR: dir } }, (err) => (err ? reject(err) : resolve()))
  );
  try {
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(existsSync(join(dir, 'auth.json')), true, 'nothing is deleted while the lock is held');
    assert.equal(existsSync(join(dir, 'device-signin.json')), true);
    rmSync(lock, { force: true });
    await done;
    assert.equal(existsSync(join(dir, 'auth.json')), false);
    assert.equal(existsSync(join(dir, 'device-signin.json')), false);
  } finally {
    rmSync(lock, { force: true });
  }
});
