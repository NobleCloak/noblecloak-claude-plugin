/**
 * OAuth 2.0 Device Authorization Grant (RFC 8628) for sessions with no usable
 * loopback browser, such as a Cowork cloud task.
 *
 * Two halves, so /noblecloak-login can print the code at once instead of holding
 * a tool call open for the whole approval (a model-run shell command is cut off
 * long before the code's 10 minutes are up):
 *   1. `requestDeviceCode` POSTs the device authorization endpoint (named by the
 *      AS metadata) as the first-party client and returns the codes to show.
 *   2. `pollForTokens` polls the token endpoint at `interval`, signing every poll
 *      with an ephemeral DPoP key, and returns the tokens.
 * login.mjs runs (1) in the foreground, saves what (2) needs in
 * `<state dir>/device-signin.json` (0600), and lets a detached worker run (2).
 * The access token is never printed or logged.
 *
 * The client is Core's seeded first-party client `noblecloak-claude-code-plugin`:
 * Core allows the device grant only for that client, and dynamically registered
 * clients (the loopback flow's) cannot carry it. NOBLECLOAK_CLIENT_ID overrides it.
 */

import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { atomicWriteFileSync, ensureStateDir, stateDir } from './governance.mjs';
import { createDpopProof, generateDpopKey } from './dpop.mjs';

export const DEVICE_CLIENT_ID = 'noblecloak-claude-code-plugin';
export const DEVICE_CODE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** RFC 8628 §3.5: every `slow_down` adds this many seconds to the polling interval. */
export const SLOW_DOWN_STEP_MS = 5000;
const DEFAULT_INTERVAL_S = 5;
const DEFAULT_EXPIRES_IN_S = 600;
const MAX_CONSECUTIVE_FAILURES = 3;
const REQUEST_TIMEOUT_MS = 10_000;

/** A device sign-in that did not produce a token. `code` is the OAuth error or a local reason. */
export class DeviceFlowError extends Error {
  constructor(message, { code = null } = {}) {
    super(message);
    this.name = 'DeviceFlowError';
    this.code = code;
  }
}

const formHeaders = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };

async function errorBody(response) {
  try {
    const body = await response.json();
    return body && typeof body === 'object' ? body : {};
  } catch {
    return {};
  }
}

function describe(response, body) {
  const detail = typeof body.error === 'string' ? `${body.error}${body.error_description ? ` — ${body.error_description}` : ''}` : '';
  return `HTTP ${response.status}${detail ? `: ${detail}` : ''}`;
}

/**
 * Step 1: ask the AS for a device code.
 *
 * @param {object} opts
 * @param {{ device_authorization_endpoint?: string }} opts.endpoints
 * @param {string|null} opts.resource   RFC 8707 resource indicator (Core requires one on this endpoint)
 * @param {string} opts.scope
 * @returns {Promise<{ clientId: string, deviceCode: string, userCode: string, link: string, hasCompleteLink: boolean, expiresInS: number, intervalS: number }>}
 */
export async function requestDeviceCode({ endpoints, resource, scope, env = process.env }) {
  if (!endpoints.device_authorization_endpoint) {
    throw new DeviceFlowError(
      'the authorization server does not advertise device_authorization_endpoint, so the device sign-in is unavailable here',
      { code: 'no_device_endpoint' }
    );
  }
  if (!resource) {
    throw new DeviceFlowError(
      'no resource indicator can be derived from .mcp.json (set NOBLECLOAK_MCP_RESOURCE); the device endpoint requires one',
      { code: 'invalid_target' }
    );
  }
  const clientId = env.NOBLECLOAK_CLIENT_ID || DEVICE_CLIENT_ID;

  let start;
  try {
    start = await fetch(endpoints.device_authorization_endpoint, {
      method: 'POST',
      headers: formHeaders,
      body: new URLSearchParams({ client_id: clientId, scope, resource }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new DeviceFlowError(`device authorization endpoint unreachable — ${err.message}`, { code: 'unreachable' });
  }
  if (!start.ok) {
    const body = await errorBody(start);
    const hint =
      body.error === 'unauthorized_client' || body.error === 'invalid_client'
        ? ' (the authorization server refused this client for the device grant)'
        : '';
    throw new DeviceFlowError(`device authorization failed (${describe(start, body)})${hint}`, { code: body.error ?? `http_${start.status}` });
  }
  const grant = await start.json().catch(() => null);
  if (!grant?.device_code || !grant.user_code || !(grant.verification_uri_complete || grant.verification_uri)) {
    throw new DeviceFlowError('device authorization response is missing device_code, user_code or verification_uri', { code: 'bad_response' });
  }
  return {
    clientId,
    deviceCode: grant.device_code,
    userCode: grant.user_code,
    link: grant.verification_uri_complete || grant.verification_uri,
    hasCompleteLink: Boolean(grant.verification_uri_complete),
    expiresInS: Number(grant.expires_in) || DEFAULT_EXPIRES_IN_S,
    intervalS: Number(grant.interval) >= 0 ? Number(grant.interval) : DEFAULT_INTERVAL_S,
  };
}

/** The lines that tell the person where to go. Never includes the device code. */
export function deviceInstructions({ userCode, link, hasCompleteLink }) {
  return [
    `To sign in, open ${link} on any device and confirm the code ${userCode}.`,
    ...(hasCompleteLink ? [] : [`Enter the code ${userCode} there.`]),
  ];
}

/**
 * Step 2: poll the token endpoint until the person approves.
 *
 * @param {object} p
 * @param {string} p.tokenEndpoint
 * @param {string} p.deviceCode
 * @param {string} p.clientId
 * @param {string} p.resource
 * @param {number} p.expiresAt        epoch ms the code stops being valid
 * @param {number} p.intervalS        the AS's polling interval, seconds
 * @param {{ privateJwk: object }} p.dpop   the key that signs every poll and binds the token
 * @param {(ms: number) => Promise<void>} [p.sleep]   replaceable in tests
 * @param {() => number} [p.now]                       replaceable in tests
 * @param {(poll: { intervalMs: number }) => void | Promise<void>} [p.onPoll]   called and awaited before each poll request (the worker's heartbeat)
 * @returns {Promise<object>} the token response
 */
export async function pollForTokens({
  tokenEndpoint,
  deviceCode,
  clientId,
  resource,
  expiresAt,
  intervalS,
  dpop,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now = Date.now,
  onPoll = () => {},
}) {
  let intervalMs = intervalS * 1000;
  let networkFailures = 0; // consecutive fetch failures
  let serverFailures = 0; // consecutive 5xx answers

  for (;;) {
    await sleep(intervalMs);
    if (now() >= expiresAt) {
      throw new DeviceFlowError('the code expired before it was approved; run /noblecloak-login again', { code: 'expired_token' });
    }
    await onPoll({ intervalMs });
    let response;
    try {
      response = await fetch(tokenEndpoint, {
        method: 'POST',
        headers: {
          ...formHeaders,
          // Binds the token to this sign-in's key. A fresh proof per poll: each carries its own jti.
          DPoP: createDpopProof(dpop, { method: 'POST', url: tokenEndpoint }),
        },
        body: new URLSearchParams({ grant_type: DEVICE_CODE_GRANT, device_code: deviceCode, client_id: clientId, resource }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      networkFailures = 0;
    } catch (err) {
      if (++networkFailures >= MAX_CONSECUTIVE_FAILURES) {
        throw new DeviceFlowError(`token endpoint unreachable — ${err.message}`, { code: 'unreachable' });
      }
      continue;
    }

    if (response.ok) {
      const tokens = await response.json().catch(() => null);
      if (!tokens?.access_token) throw new DeviceFlowError('the token endpoint returned no access_token', { code: 'bad_response' });
      return tokens;
    }

    const body = await errorBody(response);
    switch (body.error) {
      case 'authorization_pending':
        serverFailures = 0;
        break;
      case 'slow_down':
        serverFailures = 0;
        intervalMs += SLOW_DOWN_STEP_MS;
        break;
      case 'expired_token':
        throw new DeviceFlowError('the code expired before it was approved; run /noblecloak-login again', { code: 'expired_token' });
      case 'access_denied':
        throw new DeviceFlowError('the sign-in was denied on the approval page', { code: 'access_denied' });
      default:
        if (response.status >= 500 && ++serverFailures < MAX_CONSECUTIVE_FAILURES) break;
        throw new DeviceFlowError(`token request failed (${describe(response, body)})`, { code: body.error ?? `http_${response.status}` });
    }
  }
}

/** A new ephemeral key for one sign-in; only the private JWK is kept (the public half derives from it). */
export function newDeviceKey() {
  return { privateJwk: generateDpopKey().privateJwk };
}

// ── The pending sign-in file ────────────────────────────────────────────────
//
// `<state dir>/device-signin.json` (0600) holds what the detached worker needs
// (the device code and the key), then records the outcome for /noblecloak-status:
//   { state: 'pending' | 'failed', ... }
// It is deleted when the worker saves the sign-in. It lives and dies with the
// state directory, like auth.json.

export function deviceSignInPath(env = process.env) {
  return join(stateDir(env), 'device-signin.json');
}

export function readDeviceSignIn(env = process.env) {
  try {
    return JSON.parse(readFileSync(deviceSignInPath(env), 'utf-8'));
  } catch {
    return null;
  }
}

export function writeDeviceSignIn(record, env = process.env) {
  ensureStateDir(env);
  atomicWriteFileSync(deviceSignInPath(env), JSON.stringify(record, null, 2), 0o600);
}

/**
 * True when a pending sign-in's poller has stopped: nothing has polled for
 * longer than three polling intervals plus 25 seconds (the request timeout and
 * slack). `lastPollAt` is stamped by the worker before every poll; before the
 * first poll the record's `startedAt` stands in for it.
 */
export function pollerLooksDead(record, nowMs = Date.now()) {
  const last = Number.isFinite(record.lastPollAt) ? record.lastPollAt : Date.parse(record.startedAt);
  if (!Number.isFinite(last)) return true;
  return nowMs - last > 3 * (Number(record.intervalS) || DEFAULT_INTERVAL_S) * 1000 + 25_000;
}

export function clearDeviceSignIn(env = process.env) {
  if (existsSync(deviceSignInPath(env))) rmSync(deviceSignInPath(env), { force: true });
}
