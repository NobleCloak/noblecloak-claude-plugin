/**
 * The org hook credential (NOBLECLOAK_ORG_HOOK_CREDENTIAL, `nch_<kid>_<secret>`):
 * an unattended Cowork task has no person token, so the hooks resolve and send
 * events with it. It applies only when no one has signed in (a rejected sign-in
 * stays fail-closed), is sent only to an https NobleCloak COO (or loopback), and
 * queued records drain only under the credential they were captured under. A
 * person's token always wins; the credential never reaches a record, a state
 * file, stdout or stderr; SessionStart says once per session that governance
 * runs on org policy only (or audit-only).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  REFRESH_PATH,
  REPO_ROOT,
  decisionOf,
  hookInput,
  makeStateDir,
  readAuditRecords,
  runHook,
  runPostEvents,
  runScript,
  runWorker,
  seedAuditRecord,
  readSentIds,
  startStub,
  stubEnv,
  postToolUseInput,
} from './helpers.mjs';
import {
  captureCredentialId,
  cooCallsSuspended,
  orgHookCredential,
  orgHookOriginAllowed,
  preShipsUnder,
  tokenFingerprint,
  writeSignedOut,
} from '../scripts/lib/governance.mjs';

const CREDENTIAL = 'nch_kid123_s3cretValueDoNotLeak';
const CREDENTIAL_ID = `org-hook:${tokenFingerprint(CREDENTIAL)}`;
const SESSION_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

/** Env for a run with no dev token (auth file / org credential paths) in a Cowork task. */
function coworkEnv(stub, dir, extra = {}) {
  const env = stubEnv(stub, dir, { CLAUDE_CODE_ENTRYPOINT: 'remote_cowork', NOBLECLOAK_ORG_HOOK_CREDENTIAL: CREDENTIAL, ...extra });
  delete env.NOBLECLOAK_DEV_TOKEN;
  return env;
}

function seedPerson(dir, stub, overrides = {}) {
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      accessToken: 'person-token',
      refreshToken: 'person-refresh',
      expiresAt: Date.now() + 3_600_000,
      tokenType: 'Bearer',
      issuer: stub.url,
      authenticatedAt: new Date().toISOString(),
      ...overrides,
    })
  );
}

function seedSignedOut(dir, stub) {
  writeSignedOut('refresh rejected', { NOBLECLOAK_STATE_DIR: dir, NOBLECLOAK_ISSUER: stub.url });
}

/** Every file under the state dir, concatenated: nothing the plugin keeps may contain the credential. */
function allStateText(dir) {
  let text = '';
  for (const name of readdirSync(dir)) {
    const file = join(dir, name);
    try {
      // A detached audit worker may rename a *.tmp file away between readdir and stat.
      if (statSync(file).isFile()) text += readFileSync(file, 'utf-8');
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  return text;
}

// ── resolve ─────────────────────────────────────────────────────────────────

test('no person token + credential: resolve is sent with it as a plain Bearer (no DPoP), under enforce the answer decides', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  stub.resolveResponses = [{ status: 200, body: { data: { mode: 'deny', source: 'org_policy', side_effect_level: 'read' } } }];
  const result = await runHook(hookInput({ tool_name: 'Read' }), coworkEnv(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' }));
  await stub.close();

  assert.equal(decisionOf(result), 'deny');
  const [req] = stub.resolveRequests();
  assert.equal(req.headers.authorization, `Bearer ${CREDENTIAL}`);
  assert.equal(req.headers.dpop, undefined);
  assert.equal(req.body.session_id, SESSION_ID);
  const [record] = readAuditRecords(dir);
  assert.equal(record.token_source, 'org-hook');
  assert.equal(record.credential_id, CREDENTIAL_ID);
  assert.match(record.credential_id, /^org-hook:[0-9a-f]{16}$/);
  assert.equal(record.session_id, SESSION_ID);
  assert.equal(record.degraded, false);
});

test('the credential never appears in a record, a state file, stdout or stderr (resolve succeeds, then refuses)', async () => {
  for (const resolveResponse of [
    { status: 200, body: { mode: 'always_allow', source: 'org_policy', side_effect_level: 'read' } },
    { status: 401, body: { error: { code: 'invalid_org_hook_credential' } } },
    { status: 503, body: {} },
  ]) {
    const stub = await startStub();
    const dir = makeStateDir();
    stub.resolveResponses = [resolveResponse];
    const result = await runHook(hookInput(), coworkEnv(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' }));
    await stub.close();
    assert.ok(stub.resolveRequests().length >= 1, 'the credential was sent');
    assert.equal(result.stdout.includes(CREDENTIAL), false);
    assert.equal(result.stderr.includes(CREDENTIAL), false);
    assert.equal(allStateText(dir).includes(CREDENTIAL), false);
  }
});

test('a person token wins over the credential', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedPerson(dir, stub);
  await runHook(hookInput(), coworkEnv(stub, dir));
  await stub.close();
  const [req] = stub.resolveRequests();
  assert.equal(req.headers.authorization, 'Bearer person-token');
  assert.equal(readAuditRecords(dir)[0].token_source, 'auth-file');
  assert.equal(readAuditRecords(dir)[0].credential_id, 'person');
});

test('a signed-out person does not fall back to the credential: no call, and enforce fails closed (ruled 2026-12-23)', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedPerson(dir, stub);
  seedSignedOut(dir, stub);
  const result = await runHook(
    hookInput({ tool_name: 'Edit', tool_input: { file_path: '/tmp/x' } }),
    coworkEnv(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' })
  );
  await stub.close();
  assert.equal(stub.resolveRequests().length, 0, 'the credential is not sent');
  assert.equal(decisionOf(result), 'deny');
  const [record] = readAuditRecords(dir);
  assert.equal(record.degraded_reason, 'signed-out');
  assert.equal(record.credential_id, 'person');
});

test('a sign-in that is present but unusable does not fall back: a marker with no auth.json, or an unreadable auth.json', async () => {
  for (const seed of [
    (dir, stub) => seedSignedOut(dir, stub), // marker, no auth.json
    (dir) => writeFileSync(join(dir, 'auth.json'), '{not json'), // unreadable
    (dir) => writeFileSync(join(dir, 'auth.json'), JSON.stringify({ accessToken: 't', issuer: 'https://other.example' })), // another issuer
  ]) {
    const stub = await startStub();
    const dir = makeStateDir();
    seed(dir, stub);
    const env = coworkEnv(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' });
    const result = await runHook(hookInput({ tool_name: 'Edit', tool_input: { file_path: '/tmp/x' } }), env);
    await stub.close();
    assert.equal(stub.resolveRequests().length, 0, 'the credential is not sent');
    assert.equal(decisionOf(result), 'deny');
    assert.equal(readAuditRecords(dir)[0].credential_id, 'person');
    assert.equal(cooCallsSuspended(env), true);
    const status = await runScript(join(REPO_ROOT, 'scripts', 'status.mjs'), env);
    assert.doesNotMatch(status.stdout, /running on the org hook credential/);
  }
});

test('SessionStart with an unreadable auth.json or a marker without one: no org-policy notice (the credential does not carry it)', async () => {
  for (const seed of [(dir) => writeFileSync(join(dir, 'auth.json'), '{not json'), (dir, stub) => seedSignedOut(dir, stub)]) {
    const stub = await startStub();
    const dir = makeStateDir();
    seed(dir, stub);
    try {
      const { stdout } = await sessionStart(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' });
      assert.doesNotMatch(stdout, /policy only/);
    } finally {
      await stub.close();
    }
  }
});

// ── the credential binding holds at the send, not only at the drain's selection ──

test('a logout between Pre and Post: the person\u2019s :pre and :post are not sent under the org credential, and the :pre stays queued', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedPerson(dir, stub);
  try {
    const env = coworkEnv(stub, dir);
    await runHook(hookInput({ tool_name: 'Read' }), env);
    assert.equal(readAuditRecords(dir)[0].credential_id, 'person');
    rmSync(join(dir, 'auth.json')); // logged out: the org credential is now in use
    await runPostEvents(postToolUseInput({ tool_name: 'Read' }), env);
    await new Promise((r) => setTimeout(r, 1500)); // the detached worker
    assert.equal(
      stub.eventRequests().filter((e) => e.headers.authorization === `Bearer ${CREDENTIAL}`).length,
      0,
      'nothing went out under the org credential'
    );
    assert.deepEqual(readSentIds(dir), [], 'the :pre is not marked shipped');
  } finally {
    await stub.close();
  }
});

test('a sign-in between Pre and Post: the org credential\u2019s :pre and :post are not sent under the person', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const env = coworkEnv(stub, dir);
    await runHook(hookInput({ tool_name: 'Read' }), env);
    assert.equal(readAuditRecords(dir)[0].credential_id, CREDENTIAL_ID);
    seedPerson(dir, stub);
    await runPostEvents(postToolUseInput({ tool_name: 'Read' }), env);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(stub.eventRequests().filter((e) => e.headers.authorization === 'Bearer person-token').length, 0);
    assert.deepEqual(readSentIds(dir), []);
  } finally {
    await stub.close();
  }
});

test('a desktop built-in record made under the credential is stamped and stays queued under a later person', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const env = coworkEnv(stub, dir, { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', HOME: dir });
    await runHook(hookInput({ tool_name: 'mcp__ccd_view__show_pane', tool_input: {}, cwd: dir }), env);
    const [record] = readAuditRecords(dir);
    assert.equal(record.client_builtin, 'claude-desktop');
    assert.equal(record.credential_id, CREDENTIAL_ID);
    seedPerson(dir, stub);
    const payload = join(dir, 'audit-emit.desk.json');
    writeFileSync(payload, JSON.stringify({ envelopes: [], drain: true }));
    await runWorker([payload], env);
    assert.equal(stub.eventRequests().length, 0);
  } finally {
    await stub.close();
  }
});

// ── the COO origin the credential may go to ─────────────────────────────────

test('orgHookOriginAllowed: https NobleCloak hosts and loopback only', () => {
  const allowed = [
    undefined, // the default, https://api.noblecloak.com
    'https://api.noblecloak.com',
    'https://noblecloak.com/',
    'https://api.beta.shared.bianoble.com',
    'http://127.0.0.1:4010',
    'http://localhost:4010',
    'http://[::1]:4010',
  ];
  const refused = [
    'http://api.noblecloak.com',
    'https://api.noblecloak.com.evil.example',
    'https://evilnoblecloak.com',
    'https://evil.example',
    'https://user:pw@api.noblecloak.com',
    'http://127.0.0.2:4010',
    'ftp://api.noblecloak.com',
    'not a url',
  ];
  for (const url of allowed) assert.equal(orgHookOriginAllowed(url ? { NOBLECLOAK_COO_URL: url } : {}), true, String(url));
  for (const url of refused) {
    const env = { NOBLECLOAK_COO_URL: url, NOBLECLOAK_ORG_HOOK_CREDENTIAL: CREDENTIAL };
    assert.equal(orgHookOriginAllowed(env), false, url);
    assert.equal(orgHookCredential(env), null, `${url}: the credential is withheld`);
  }
});

test('a COO URL that is not a NobleCloak address: the credential is not sent (no-token)', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  const result = await runHook(hookInput(), coworkEnv(stub, dir, { NOBLECLOAK_COO_URL: 'https://evil.example' }));
  await stub.close();
  assert.equal(readAuditRecords(dir)[0].degraded_reason, 'no-token');
  assert.equal(readAuditRecords(dir)[0].credential_id, 'none');
  assert.equal(result.stderr.includes(CREDENTIAL), false);
});

test('SessionStart with the credential and a refused COO URL: says it is not sent, never echoes it', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const { out, stdout, stderr } = await sessionStart(stub, dir, { NOBLECLOAK_COO_URL: 'https://evil.example' });
    assert.match(out.systemMessage, /NOBLECLOAK_COO_URL is not an https NobleCloak address, so the credential is not sent/);
    assert.match(out.systemMessage, /type \/noblecloak-login/);
    assert.equal(stdout.includes(CREDENTIAL) || stderr.includes(CREDENTIAL), false);
  } finally {
    await stub.close();
  }
});

test('an expired person token whose refresh failed does not fall back (a transient failure keeps the person\u2019s policy in force)', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedPerson(dir, stub, { expiresAt: Date.now() - 60_000 });
  stub.tokenStatus = 503;
  const result = await runHook(hookInput({ tool_name: 'Edit', tool_input: { file_path: '/tmp/x' } }), coworkEnv(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' }));
  await stub.close();
  assert.equal(stub.resolveRequests().length, 0);
  assert.equal(decisionOf(result), 'deny');
  assert.equal(readAuditRecords(dir)[0].degraded_reason, 'token-expired');
});

test('a value that is not shaped like nch_ is ignored: no call, degraded no-token', async () => {
  for (const bad of ['nct_kid_secret', 'nch_', '  ', 'Bearer nch_kid_secret']) {
    const stub = await startStub();
    const dir = makeStateDir();
    const result = await runHook(hookInput(), coworkEnv(stub, dir, { NOBLECLOAK_ORG_HOOK_CREDENTIAL: bad }));
    await stub.close();
    assert.equal(stub.resolveRequests().length, 0, `"${bad}" is not sent`);
    assert.equal(readAuditRecords(dir)[0].degraded_reason, 'no-token');
    assert.equal(decisionOf(result), 'allow');
  }
});

test('the NOBLECLOAK_DEV_TOKEN override still outranks the credential', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  await runHook(hookInput(), stubEnv(stub, dir, { NOBLECLOAK_ORG_HOOK_CREDENTIAL: CREDENTIAL }));
  await stub.close();
  assert.equal(stub.resolveRequests()[0].headers.authorization, 'Bearer test-dev-token');
});

// ── events ──────────────────────────────────────────────────────────────────

test('events are sent with the credential, carry the session id and surface cowork, and keep it out of the state dir', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  const env = coworkEnv(stub, dir);
  await runHook(hookInput({ tool_name: 'Read' }), env);
  const result = await runPostEvents(postToolUseInput({ tool_name: 'Read' }), env);
  assert.equal(result.code, 0);
  const events = await stub.waitForEvents(2);
  await stub.close();

  assert.ok(events.length >= 2, 'pre and post events delivered');
  for (const e of events) {
    assert.equal(e.headers.authorization, `Bearer ${CREDENTIAL}`);
    assert.equal(e.headers.dpop, undefined);
    assert.equal(e.body.subject, SESSION_ID);
    assert.equal(e.body.data.surface.reported, 'cowork');
    assert.equal(e.rawBody.includes(CREDENTIAL), false, 'the credential is not in the body');
  }
  assert.equal(allStateText(dir).includes(CREDENTIAL), false);
});

test('events are queued, not sent, with neither a person token nor a credential', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  const env = coworkEnv(stub, dir);
  delete env.NOBLECLOAK_ORG_HOOK_CREDENTIAL;
  await runHook(hookInput(), env);
  await runPostEvents(postToolUseInput(), env);
  await stub.close();
  assert.equal(stub.eventRequests().length, 0);
});

// ── cooCallsSuspended ───────────────────────────────────────────────────────

test('cooCallsSuspended: the credential lifts the suspension only while there is no person token', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  await stub.close();
  const base = { NOBLECLOAK_STATE_DIR: dir, NOBLECLOAK_ISSUER: stub.url };
  assert.equal(cooCallsSuspended(base), true, 'nothing at all');
  assert.equal(cooCallsSuspended({ ...base, NOBLECLOAK_ORG_HOOK_CREDENTIAL: CREDENTIAL }), false, 'credential only');
  assert.equal(cooCallsSuspended({ ...base, NOBLECLOAK_ORG_HOOK_CREDENTIAL: 'nct_a_b' }), true, 'wrong kind');
  assert.equal(
    cooCallsSuspended({ ...base, NOBLECLOAK_ORG_HOOK_CREDENTIAL: CREDENTIAL, NOBLECLOAK_COO_URL: 'https://evil.example' }),
    true,
    'credential with a refused COO URL'
  );
  seedSignedOut(dir, stub);
  assert.equal(cooCallsSuspended({ ...base, NOBLECLOAK_ORG_HOOK_CREDENTIAL: CREDENTIAL }), true, 'signed out + credential: no fallback');
  assert.equal(orgHookCredential({ NOBLECLOAK_ORG_HOOK_CREDENTIAL: ` ${CREDENTIAL}\n` }), CREDENTIAL, 'trimmed');
});

test('captureCredentialId and preShipsUnder: a queued record ships only under the credential it was captured under', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  await stub.close();
  const base = { NOBLECLOAK_STATE_DIR: dir, NOBLECLOAK_ISSUER: stub.url };
  assert.equal(captureCredentialId(base), 'none');
  assert.equal(captureCredentialId({ ...base, NOBLECLOAK_ORG_HOOK_CREDENTIAL: CREDENTIAL }), CREDENTIAL_ID);
  assert.equal(captureCredentialId({ ...base, NOBLECLOAK_DEV_TOKEN: 'x' }), 'dev');
  seedPerson(dir, stub);
  assert.equal(captureCredentialId({ ...base, NOBLECLOAK_ORG_HOOK_CREDENTIAL: CREDENTIAL }), 'person');

  const other = `org-hook:${tokenFingerprint('nch_other_org')}`;
  const cases = [
    // [captured, current, ships]
    [CREDENTIAL_ID, CREDENTIAL_ID, true],
    [other, CREDENTIAL_ID, false],
    ['person', CREDENTIAL_ID, false],
    ['none', CREDENTIAL_ID, false],
    [undefined, CREDENTIAL_ID, false],
    ['person', 'person', true],
    ['none', 'person', true],
    [undefined, 'person', true],
    [CREDENTIAL_ID, 'person', false],
    [CREDENTIAL_ID, 'dev', false],
  ];
  for (const [captured, current, ships] of cases) {
    const pre = captured === undefined ? {} : { credential_id: captured };
    assert.equal(preShipsUnder(pre, current), ships, `${captured} under ${current}`);
  }
});

// ── SessionStart notice ─────────────────────────────────────────────────────

async function sessionStart(stub, dir, extra = {}) {
  const result = await runScript(REFRESH_PATH, coworkEnv(stub, dir, { CLAUDE_CODE_SESSION_ID: SESSION_ID, ...extra }));
  assert.equal(result.code, 0);
  return { ...result, out: result.stdout ? JSON.parse(result.stdout) : {} };
}

test('SessionStart, credential and no person, enforce on: says org policy only, no login nag, and not twice in one session', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const first = await sessionStart(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' });
    assert.match(first.out.systemMessage, /organization\u2019s policy only/);
    assert.equal(first.out.hookSpecificOutput, undefined, 'no "governance not active" context line');
    assert.equal(first.stdout.includes(CREDENTIAL) || first.stderr.includes(CREDENTIAL), false);
    const second = await sessionStart(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' });
    assert.equal(second.stdout, '', 'once per session');
    assert.equal(stub.requests.length, 0, 'no network call');
    assert.equal(allStateText(dir).includes(CREDENTIAL), false);
  } finally {
    await stub.close();
  }
});

test('SessionStart, credential and no person, enforce off: says audit-only', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const { out } = await sessionStart(stub, dir);
    assert.match(out.systemMessage, /audit-only/);
    assert.match(out.systemMessage, /none are blocked/);
  } finally {
    await stub.close();
  }
});

test('SessionStart with no session id: shown directly', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const result = await runScript(REFRESH_PATH, coworkEnv(stub, dir));
    assert.match(JSON.parse(result.stdout).systemMessage, /audit-only/);
  } finally {
    await stub.close();
  }
});

test('SessionStart with a person signed in: no org-hook notice', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedPerson(dir, stub);
  try {
    const { stdout } = await sessionStart(stub, dir);
    assert.equal(stdout, '');
  } finally {
    await stub.close();
  }
});

test('SessionStart with a rejected person sign-in and a credential: the signed-out message, no org-hook notice', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedPerson(dir, stub, { expiresAt: Date.now() - 60_000 });
  stub.tokenStatus = 400;
  stub.tokenErrorBody = { error: 'invalid_grant' };
  try {
    const { out } = await sessionStart(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' });
    assert.match(out.systemMessage, /signed out of governance/);
    assert.doesNotMatch(out.systemMessage, /organization\u2019s policy only/);
  } finally {
    await stub.close();
  }
});

// ── backlog drain ───────────────────────────────────────────────────────────

function drainPre(id, ageSeconds, credentialId) {
  return {
    ts: new Date(Date.now() - ageSeconds * 1000).toISOString(),
    hook_event: 'PreToolUse',
    session_id: SESSION_ID,
    tool_use_id: id,
    ...(credentialId === undefined ? {} : { credential_id: credentialId }),
    tool_name: 'Bash',
    tool_ref: 'tool:claude-code:bash',
    cwd: '/tmp/project',
    bn_invocation_channel: 'interactive',
    arg_digest: 'a'.repeat(64),
    arg_summary: 'echo',
    enforce: false,
    resolve: { mode: 'always_allow', source: 'default_side_effect', side_effect_level: 'read' },
    decision: 'allow',
    would_decision: 'allow',
    degraded: false,
  };
}

async function runDrain(env, dir, records = [drainPre('toolu_drain_a', 3), drainPre('toolu_drain_b', 2)]) {
  for (const record of records) await seedAuditRecord(dir, record);
  const payload = join(dir, 'audit-emit.drain-test.json');
  writeFileSync(payload, JSON.stringify({ envelopes: [], drain: true }));
  return runWorker([payload], env);
}

test('drain on the credential (no one signed in): only records captured under that same credential are shipped', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const result = await runDrain(coworkEnv(stub, dir), dir, [
      drainPre('toolu_same', 6, CREDENTIAL_ID),
      drainPre('toolu_other_org', 5, `org-hook:${tokenFingerprint('nch_other_org')}`),
      drainPre('toolu_person', 4, 'person'),
      drainPre('toolu_none', 3, 'none'),
      drainPre('toolu_legacy', 2),
    ]);
    assert.equal(result.code, 0);
    assert.equal(stub.eventRequests().length, 1);
    assert.equal(stub.eventRequests()[0].headers.authorization, `Bearer ${CREDENTIAL}`);
    assert.deepEqual(readSentIds(dir), ['toolu_same']);
    assert.ok(!result.stderr.includes(CREDENTIAL) && !result.stdout.includes(CREDENTIAL));
  } finally {
    await stub.close();
  }
});

test('drain under a person: records captured under the org credential stay queued', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedPerson(dir, stub);
  try {
    await runDrain(coworkEnv(stub, dir), dir, [drainPre('toolu_org', 3, CREDENTIAL_ID), drainPre('toolu_person', 2, 'person')]);
    assert.deepEqual(readSentIds(dir), ['toolu_person']);
    for (const req of stub.eventRequests()) assert.equal(req.headers.authorization, 'Bearer person-token');
  } finally {
    await stub.close();
  }
});

test('drain with a signed-out marker, with or without the credential: nothing is posted', async () => {
  for (const withCredential of [true, false]) {
    const stub = await startStub();
    const dir = makeStateDir();
    seedPerson(dir, stub);
    seedSignedOut(dir, stub);
    try {
      const env = coworkEnv(stub, dir);
      if (!withCredential) delete env.NOBLECLOAK_ORG_HOOK_CREDENTIAL;
      await runDrain(env, dir, [drainPre('toolu_a', 3, CREDENTIAL_ID), drainPre('toolu_b', 2, 'person')]);
      assert.equal(stub.eventRequests().length, 0, `credential ${withCredential}`);
    } finally {
      await stub.close();
    }
  }
});

test('SessionStart with a malformed credential value: says it is ignored, keeps the login message, never echoes the value', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  const bad = 'not-an-nch-value-xyz';
  try {
    const { out, stdout, stderr } = await sessionStart(stub, dir, { NOBLECLOAK_ORG_HOOK_CREDENTIAL: bad });
    assert.match(out.systemMessage, /NOBLECLOAK_ORG_HOOK_CREDENTIAL is set but is not an nch_ credential/);
    assert.match(out.systemMessage, /type \/noblecloak-login/);
    assert.equal(stdout.includes(bad) || stderr.includes(bad), false);
  } finally {
    await stub.close();
  }
});

test('SessionStart without the credential, signed out in Cowork: the sign-in message is unchanged', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const env = coworkEnv(stub, dir);
    delete env.NOBLECLOAK_ORG_HOOK_CREDENTIAL;
    const result = await runScript(REFRESH_PATH, env);
    assert.match(JSON.parse(result.stdout).systemMessage, /type \/noblecloak-login/);
  } finally {
    await stub.close();
  }
});

// ── signed-out wording and mid-session sign-out ─────────────────────────────

test('a rejected person sign-in with a credential says calls are not checked (the credential does not stand in)', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedPerson(dir, stub, { expiresAt: Date.now() - 60_000 });
  stub.tokenStatus = 400;
  stub.tokenErrorBody = { error: 'invalid_grant' };
  try {
    const { out } = await sessionStart(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' });
    assert.match(out.systemMessage, /not being checked/);
    assert.equal(out.systemMessage.includes(CREDENTIAL), false);
  } finally {
    await stub.close();
  }
});

test('a person whose sign-in is rejected mid-session: the next PreToolUse does not switch to the credential and fails closed', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  seedPerson(dir, stub, { expiresAt: Date.now() - 60_000 });
  stub.tokenStatus = 400;
  stub.tokenErrorBody = { error: 'invalid_grant' };
  try {
    const result = await runHook(
      hookInput({ tool_name: 'Edit', tool_input: { file_path: '/tmp/x' } }),
      coworkEnv(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' })
    );
    assert.equal(stub.resolveRequests().length, 0, 'the credential is not sent');
    assert.equal(decisionOf(result), 'deny');
    assert.doesNotMatch(result.stdout, /organization\u2019s policy only/);
    assert.equal(result.stdout.includes(CREDENTIAL), false);
  } finally {
    await stub.close();
  }
});

test('a credential-only session (no auth.json): the first PreToolUse says org policy only, once', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const env = coworkEnv(stub, dir, { NOBLECLOAK_LOCAL_ENFORCE: 'true' });
    const first = await runHook(hookInput(), env);
    assert.match(JSON.parse(first.stdout).systemMessage, /organization\u2019s policy only/);
    const second = await runHook(hookInput(), env);
    assert.equal(JSON.parse(second.stdout).systemMessage, undefined);
  } finally {
    await stub.close();
  }
});

test('/noblecloak-status with the credential and no sign-in says the hooks run on it, without printing it', async () => {
  const stub = await startStub();
  const dir = makeStateDir();
  try {
    const { stdout, stderr } = await runScript(join(REPO_ROOT, 'scripts', 'status.mjs'), coworkEnv(stub, dir));
    assert.match(stdout, /Hooks: running on the org hook credential/);
    assert.equal(stdout.includes(CREDENTIAL) || stderr.includes(CREDENTIAL), false);
  } finally {
    await stub.close();
  }
});
