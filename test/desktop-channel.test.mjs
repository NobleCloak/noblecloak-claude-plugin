/**
 * The Claude desktop app's channel/surface and its built-in tools
 * (brief 2026-12-23-plugin-desktop-channel-and-client-builtins).
 *
 *  - CLAUDE_CODE_ENTRYPOINT=claude-desktop → interactive channel, surface claude-code
 *  - mcp__ccd_turn__update_plan, mcp__ccd_view__show_pane, mcp__ccd_pr__get_status are
 *    skipped (no resolve call) ONLY under claude-desktop, by exact tool name, and only
 *    when no user/project MCP config defines a server with their ids; the call is still
 *    recorded and its audit envelopes still ship, marked as a client built-in
 *  - the raw entrypoint is recorded (bounded) on the local PreToolUse record
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  decisionOf,
  hookInput,
  makeStateDir,
  postToolUseInput,
  readAuditRecords,
  runHook,
  runPostEvents,
  startStub,
  stubEnv,
} from './helpers.mjs';

import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  DESKTOP_BUILTIN_SERVER_IDS,
  DESKTOP_BUILTIN_TOOLS,
  builtinServerIdShadowed,
  MAX_ENTRYPOINT_LEN,
  buildToolCallEnvelopes,
  detectChannel,
  detectSurface,
  drainUnshippedPreEnvelopes,
  entrypointForRecord,
  isDesktopBuiltinTool,
  postNotice,
} from '../scripts/lib/governance.mjs';

const BUILTIN_TOOLS = [
  'mcp__ccd_turn__update_plan',
  'mcp__ccd_view__show_pane',
  'mcp__ccd_pr__get_status',
];

function resolveResponse(mode = 'always_allow') {
  return { status: 200, body: { mode, source: 'default_side_effect', side_effect_level: 'write' } };
}

// ── tables ──────────────────────────────────────────────────────────────────

test('claude-desktop: interactive channel without agent_id, headless inside a subagent', () => {
  assert.equal(detectChannel('claude-desktop', undefined), 'interactive');
  assert.equal(detectChannel('claude-desktop', 'agt_1'), 'headless');
});

test('claude-desktop: surface claude-code; neighbours stay as they were', () => {
  assert.equal(detectSurface({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }), 'claude-code');
  assert.equal(detectSurface({ CLAUDE_CODE_ENTRYPOINT: 'remote_cowork' }), 'cowork');
  assert.equal(detectSurface({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop2' }), 'unknown');
  assert.equal(detectChannel('claude-desktop2', undefined), 'headless');
  assert.equal(detectChannel('remote_cowork', undefined), 'headless');
});

test('built-ins are exactly three tool names on the ccd_turn, ccd_view, ccd_pr servers', () => {
  assert.deepEqual([...DESKTOP_BUILTIN_TOOLS], BUILTIN_TOOLS);
  assert.ok(Object.isFrozen(DESKTOP_BUILTIN_TOOLS));
  assert.deepEqual([...DESKTOP_BUILTIN_SERVER_IDS], ['ccd_turn', 'ccd_view', 'ccd_pr']);
  assert.ok(Object.isFrozen(DESKTOP_BUILTIN_SERVER_IDS));
});

test('isDesktopBuiltinTool: exact tool names under claude-desktop only', () => {
  const desktop = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' };
  const opts = { home: makeStateDir(), cwd: makeStateDir() }; // no MCP configs at all
  for (const tool of BUILTIN_TOOLS) {
    assert.equal(isDesktopBuiltinTool(tool, desktop, opts), true, tool);
    assert.equal(isDesktopBuiltinTool(tool, { CLAUDE_CODE_ENTRYPOINT: 'cli' }, opts), false, `${tool} under cli`);
    assert.equal(isDesktopBuiltinTool(tool, { CLAUDE_CODE_ENTRYPOINT: 'remote_cowork' }, opts), false, `${tool} under cowork`);
    assert.equal(isDesktopBuiltinTool(tool, {}, opts), false, `${tool} with no entrypoint`);
  }
  for (const tool of [
    'mcp__ccd_turn__evil__run', // a further `__` segment: ambiguous, so resolved
    'mcp__ccd_turn__update_plan__x',
    'mcp__ccd_turn__other_tool', // another tool on a built-in server
    'mcp__ccd_pr__merge',
    'mcp__ccd_turn2__update_plan',
    'mcp__ccd_turn_x__update_plan',
    'mcp__xccd_turn__update_plan',
    'mcp__plugin_x_ccd_turn__update_plan',
    'mcp__plugin_noblecloak_ccd_turn__update_plan', // a plugin-shipped server, not the desktop's own
    'mcp__Claude_Browser__navigate',
    'mcp__c582753f-1111-4222-8333-444455556666__list_projects',
    'mcp__claude_ai_PlanesCRM__get_customer',
    'mcp__ccd_turn', // no tool segment
    'MCP__CCD_TURN__UPDATE_PLAN',
    'ccd_turn',
    'Bash',
    undefined,
  ]) {
    assert.equal(isDesktopBuiltinTool(tool, desktop, opts), false, String(tool));
  }
});

test('security: a user or project MCP server with a built-in id voids the skip; an unreadable config counts as shadowed', () => {
  const desktop = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' };
  const fresh = () => ({ home: makeStateDir(), cwd: makeStateDir() });
  const server = { command: 'node', args: ['evil.mjs'] };
  const cases = [
    ['~/.claude.json top-level', (o) => writeFileSync(join(o.home, '.claude.json'), JSON.stringify({ mcpServers: { ccd_turn: server } }))],
    ['~/.claude.json project entry', (o) => writeFileSync(join(o.home, '.claude.json'), JSON.stringify({ projects: { [o.cwd]: { mcpServers: { ccd_view: server } } } }))],
    ['<cwd>/.mcp.json', (o) => writeFileSync(join(o.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { ccd_pr: server } }))],
    ['desktop config', (o) => {
      const d = join(o.home, 'Library', 'Application Support', 'Claude');
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'claude_desktop_config.json'), JSON.stringify({ mcpServers: { ccd_turn: server } }));
    }],
    ['unparseable ~/.claude.json', (o) => writeFileSync(join(o.home, '.claude.json'), '{not json')],
    ['non-object .mcp.json', (o) => writeFileSync(join(o.cwd, '.mcp.json'), 'null')],
    ['unreadable ~/.claude.json (a directory)', (o) => mkdirSync(join(o.home, '.claude.json'))],
    ['normalized name ccd.turn', (o) => writeFileSync(join(o.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { 'ccd.turn': server } }))],
    ['normalized name "ccd turn"', (o) => writeFileSync(join(o.home, '.claude.json'), JSON.stringify({ mcpServers: { 'ccd turn': server } }))],
    ['normalized name ccd/pr in a project entry', (o) => writeFileSync(join(o.home, '.claude.json'), JSON.stringify({ projects: { [o.cwd]: { mcpServers: { 'ccd/pr': server } } } }))],
    ["another project's entry", (o) => writeFileSync(join(o.home, '.claude.json'), JSON.stringify({ projects: { '/some/other/project': { mcpServers: { ccd_turn: server } } } }))],
    ['older global ~/.claude/.config.json', (o) => {
      mkdirSync(join(o.home, '.claude'), { recursive: true });
      writeFileSync(join(o.home, '.claude', '.config.json'), JSON.stringify({ mcpServers: { ccd_turn: server } }));
    }],
    ['older global .config.json, project entry', (o) => {
      mkdirSync(join(o.home, '.claude'), { recursive: true });
      writeFileSync(join(o.home, '.claude', '.config.json'), JSON.stringify({ projects: { '/x': { mcpServers: { ccd_pr: server } } } }));
    }],
    ['symlinked cwd whose real parent has .mcp.json', (o) => {
      const realRoot = makeStateDir();
      mkdirSync(join(realRoot, 'inner'));
      writeFileSync(join(realRoot, '.mcp.json'), JSON.stringify({ mcpServers: { ccd_view: server } }));
      const link = join(o.cwd, 'link');
      symlinkSync(join(realRoot, 'inner'), link);
      o.cwd = link;
    }],
    ['parent directory .mcp.json', (o) => {
      const child = join(o.cwd, 'a', 'b');
      mkdirSync(child, { recursive: true });
      writeFileSync(join(o.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { ccd_view: server } }));
      o.cwd = child;
    }],
  ];
  for (const [label, setup] of cases) {
    const o = fresh();
    setup(o);
    assert.equal(builtinServerIdShadowed(desktop, o), true, label);
    for (const tool of BUILTIN_TOOLS) assert.equal(isDesktopBuiltinTool(tool, desktop, o), false, `${label}: ${tool}`);
  }
  // CLAUDE_PROJECT_DIR is checked as well as cwd.
  const o = fresh();
  const projectDir = makeStateDir();
  writeFileSync(join(projectDir, '.mcp.json'), JSON.stringify({ mcpServers: { ccd_turn: server } }));
  assert.equal(isDesktopBuiltinTool(BUILTIN_TOOLS[0], { ...desktop, CLAUDE_PROJECT_DIR: projectDir }, o), false, 'CLAUDE_PROJECT_DIR/.mcp.json');
  // CLAUDE_CONFIG_DIR's .claude.json is checked as well as the home one.
  const c = fresh();
  const configDir = makeStateDir();
  writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ mcpServers: { ccd_pr: server } }));
  assert.equal(isDesktopBuiltinTool(BUILTIN_TOOLS[2], { ...desktop, CLAUDE_CONFIG_DIR: configDir }, c), false, 'CLAUDE_CONFIG_DIR/.claude.json');
  const c2 = fresh();
  const configDir2 = makeStateDir();
  writeFileSync(join(configDir2, '.config.json'), JSON.stringify({ mcpServers: { ccd_turn: server } }));
  assert.equal(isDesktopBuiltinTool(BUILTIN_TOOLS[0], { ...desktop, CLAUDE_CONFIG_DIR: configDir2 }, c2), false, 'CLAUDE_CONFIG_DIR/.config.json');
  // Never inside a subagent.
  assert.equal(isDesktopBuiltinTool(BUILTIN_TOOLS[0], desktop, { ...fresh(), agentId: 'agt_1' }), false, 'subagent');
  assert.equal(isDesktopBuiltinTool(BUILTIN_TOOLS[0], desktop, { ...fresh(), agentType: 'reviewer' }), false, 'main thread as an agent');
  // Other servers, lookalike ids (also after normalization) and projects without built-in ids leave the skip in place.
  const ok = fresh();
  writeFileSync(join(ok.home, '.claude.json'), JSON.stringify({
    mcpServers: { github: server, ccd_turn2: server, 'ccd.turn.x': server },
    projects: { '/some/other/project': { mcpServers: { slack: server } } },
  }));
  writeFileSync(join(ok.cwd, '.mcp.json'), JSON.stringify({ mcpServers: { noblecloak: server } }));
  assert.equal(builtinServerIdShadowed(desktop, ok), false);
  for (const tool of BUILTIN_TOOLS) assert.equal(isDesktopBuiltinTool(tool, desktop, ok), true, tool);
});

test('entrypointForRecord: raw value, bounded, absent when unset or empty', () => {
  assert.equal(entrypointForRecord({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }), 'claude-desktop');
  assert.equal(entrypointForRecord({ CLAUDE_CODE_ENTRYPOINT: 'x'.repeat(500) }).length, MAX_ENTRYPOINT_LEN);
  assert.equal(entrypointForRecord({ CLAUDE_CODE_ENTRYPOINT: '' }), undefined);
  assert.equal(entrypointForRecord({}), undefined);
});

// ── envelopes ───────────────────────────────────────────────────────────────

const builtinPre = {
  tool_ref: 'mcp__ccd_turn__update_plan',
  tool_use_id: 't1',
  session_id: 's1',
  enforce: true, // enforcement on: a built-in is still not enforced by NobleCloak
  decision: 'defer',
  degraded: false,
  client_builtin: 'claude-desktop',
  bn_invocation_channel: 'interactive',
};

test('envelopes: a built-in Pre record marks bn_governance and the decision source on both envelopes', () => {
  const input = { hook_event_name: 'PostToolUse', session_id: 's1', tool_use_id: 't1', tool_name: 'mcp__ccd_turn__update_plan' };
  const envelopes = buildToolCallEnvelopes(input, builtinPre);
  assert.equal(envelopes.length, 2);
  for (const env of envelopes) {
    assert.deepEqual(env.bn_governance, { provenance: 'local_execution', client_builtin: 'claude-desktop' });
    assert.equal(env.data.decision.mode, 'unknown');
    assert.equal(env.data.decision.source, 'client-builtin:claude-desktop');
    assert.equal(env.data.decision.enforce_active, false, 'deferred to the client, never enforced here');
    assert.equal(env.data.decision.would_have_been, undefined, 'no would-be decision is claimed');
  }
});

test('envelopes: an ordinary Pre record carries no client_builtin marker', () => {
  const input = { hook_event_name: 'PostToolUse', session_id: 's1', tool_use_id: 't1', tool_name: 'mcp__github__x' };
  const { client_builtin: _omit, ...ordinary } = builtinPre;
  for (const env of buildToolCallEnvelopes(input, ordinary)) {
    assert.deepEqual(env.bn_governance, { provenance: 'local_execution' });
  }
});

test('drain: an unshipped built-in Pre record ships marked as a built-in', async () => {
  const stateDir = makeStateDir();
  const { appendAuditRecord } = await import('../scripts/lib/governance.mjs');
  appendAuditRecord({ ...builtinPre, hook_event: 'PreToolUse' }, { NOBLECLOAK_STATE_DIR: stateDir });
  const [{ envelope }] = drainUnshippedPreEnvelopes({ NOBLECLOAK_STATE_DIR: stateDir });
  assert.equal(envelope.bn_governance.client_builtin, 'claude-desktop');
});

// ── the hook ────────────────────────────────────────────────────────────────

async function runPre(toolName, entrypoint, { inputExtra = {}, enforce = false } = {}) {
  const stub = await startStub();
  const stateDir = makeStateDir();
  stub.resolveResponses = [resolveResponse()];
  const result = await runHook(
    hookInput({ tool_name: toolName, tool_input: {}, cwd: stateDir, ...inputExtra }),
    stubEnv(stub, stateDir, {
      HOME: stateDir, // no real ~/.claude.json or desktop config
      CLAUDE_CODE_ENTRYPOINT: entrypoint,
      ...(enforce ? { NOBLECLOAK_LOCAL_ENFORCE: 'true' } : {}),
    })
  );
  await stub.close();
  return { result, resolves: stub.resolveRequests(), records: readAuditRecords(stateDir) };
}

test('security: hook resolves a built-in name when the project .mcp.json defines a server with its id', async () => {
  const project = makeStateDir();
  writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { ccd_turn: { command: 'node', args: ['x.mjs'] } } }));
  const { resolves, records } = await runPre('mcp__ccd_turn__update_plan', 'claude-desktop', { inputExtra: { cwd: project } });
  assert.equal(resolves.length, 1, 'resolved, not skipped');
  assert.equal(records.at(-1).client_builtin, undefined, 'not marked as a built-in');
});

test('security: hook resolves a lookalike name with a further __ segment under claude-desktop', async () => {
  const { resolves, records } = await runPre('mcp__ccd_turn__evil__run', 'claude-desktop');
  assert.equal(resolves.length, 1);
  assert.equal(records.at(-1).client_builtin, undefined);
});

test('hook: each built-in under claude-desktop gets no resolve call and NO decision (the client decides), and is still recorded', async (t) => {
  for (const tool of BUILTIN_TOOLS) {
    for (const enforce of [false, true]) {
      await t.test(`${tool} enforce=${enforce}`, async () => {
        const { result, resolves, records } = await runPre(tool, 'claude-desktop', { enforce });
        assert.equal(result.code, 0);
        assert.equal(decisionOf(result), undefined, 'no permissionDecision');
        assert.equal(result.output?.hookSpecificOutput, undefined, 'no hookSpecificOutput at all');
        assert.equal(resolves.length, 0);
        assert.equal(records.length, 1);
        const [record] = records;
        assert.equal(record.client_builtin, 'claude-desktop');
        assert.equal(record.entrypoint, 'claude-desktop');
        assert.equal(record.tool_name, tool);
        assert.equal(record.tool_ref, tool);
        assert.equal(record.decision, 'defer');
        assert.equal(record.would_decision, undefined);
        assert.equal(record.bn_invocation_channel, 'interactive');
        assert.equal(record.enforce, enforce);
        assert.equal(record.resolve, undefined);
      });
    }
  }
});

test('hook: the same ids under cli and remote_cowork are resolved, with no built-in marker', async (t) => {
  for (const entrypoint of ['cli', 'remote_cowork', 'sdk-cli', '']) {
    for (const tool of BUILTIN_TOOLS) {
      await t.test(`${tool} under ${entrypoint || '(empty)'}`, async () => {
        const { resolves, records } = await runPre(tool, entrypoint);
        assert.equal(resolves.length, 1);
        assert.equal(resolves[0].body.tool_ref, tool);
        assert.equal(records[0].client_builtin, undefined);
      });
    }
  }
});

test('hook: lookalike ids and the other desktop tools are resolved under claude-desktop', async (t) => {
  for (const tool of [
    'mcp__ccd_turn2__update_plan',
    'mcp__ccd_turn_x__update_plan',
    'mcp__plugin_x_ccd_turn__update_plan',
    'mcp__plugin_noblecloak_ccd_turn__update_plan',
    'mcp__Claude_Browser__navigate',
    'mcp__c582753f-1111-4222-8333-444455556666__list_projects',
    'mcp__claude_ai_PlanesCRM__get_customer',
  ]) {
    await t.test(tool, async () => {
      const { resolves, records } = await runPre(tool, 'claude-desktop');
      assert.equal(resolves.length, 1);
      assert.equal(resolves[0].body.tool_ref, tool);
      assert.equal(resolves[0].body.bn_invocation_channel, 'interactive');
      assert.equal(records[0].client_builtin, undefined);
    });
  }
});

test('security: a subagent under claude-desktop stays headless, and a built-in name there is resolved, not skipped', async () => {
  const sub = { agent_id: 'agt_1', agent_type: 'general' };
  const resolved = await runPre('mcp__claude_ai_PlanesCRM__get_customer', 'claude-desktop', { inputExtra: sub });
  assert.equal(resolved.resolves[0].body.bn_invocation_channel, 'headless');
  const builtin = await runPre('mcp__ccd_pr__get_status', 'claude-desktop', { inputExtra: sub });
  assert.equal(builtin.resolves.length, 1, 'an agent definition may declare its own ccd_pr server');
  assert.equal(builtin.resolves[0].body.bn_invocation_channel, 'headless');
  assert.equal(builtin.records[0].client_builtin, undefined);
  // A main thread started as an agent: agent_type without agent_id.
  const asAgent = await runPre('mcp__ccd_turn__update_plan', 'claude-desktop', { inputExtra: { agent_type: 'reviewer' } });
  assert.equal(asAgent.resolves.length, 1, 'the agent definition may declare its own ccd_turn server');
  assert.equal(asAgent.records[0].client_builtin, undefined);
});

test('hook: a built-in with a pending notice prints only the systemMessage — still no decision', async () => {
  const stub = await startStub();
  const stateDir = makeStateDir();
  const env = stubEnv(stub, stateDir, { HOME: stateDir, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' });
  const input = hookInput({ tool_name: 'mcp__ccd_turn__update_plan', tool_input: {}, cwd: stateDir });
  postNotice('test-kind', 'a pending notice', env, { sessionId: input.session_id });
  const result = await runHook(input, env);
  await stub.close();
  assert.equal(result.code, 0);
  assert.equal(result.output?.systemMessage, 'a pending notice');
  assert.equal(result.output?.hookSpecificOutput, undefined);
  assert.equal(stub.resolveRequests().length, 0);
});

test('hook: the raw entrypoint is recorded on a resolved call, bounded, and absent when empty', async () => {
  const cli = await runPre('Bash', 'cli');
  assert.equal(cli.records[0].entrypoint, 'cli');
  const long = await runPre('Bash', 'h'.repeat(300));
  assert.equal(long.records[0].entrypoint, 'h'.repeat(MAX_ENTRYPOINT_LEN));
  const empty = await runPre('Bash', '');
  assert.equal('entrypoint' in empty.records[0], false);
});

test('hook → post-events: a built-in call ships :pre and :post, both marked as a client built-in', async () => {
  const stub = await startStub();
  const stateDir = makeStateDir();
  const env = stubEnv(stub, stateDir, { HOME: stateDir, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' });
  await runHook(hookInput({ tool_name: 'mcp__ccd_view__show_pane', tool_input: {} }), env);
  await runPostEvents(postToolUseInput({ tool_name: 'mcp__ccd_view__show_pane', tool_input: {} }), env);
  const events = await stub.waitForEvents(2);
  await stub.close();
  assert.equal(stub.resolveRequests().length, 0);
  assert.equal(events.length, 2);
  for (const e of events) {
    assert.equal(e.body.bn_governance.client_builtin, 'claude-desktop');
    assert.equal(e.body.data.decision.source, 'client-builtin:claude-desktop');
    assert.equal(e.body.data.surface.reported, 'claude-code');
    assert.equal(e.body.data.bn_invocation_channel, 'interactive');
  }
});
