#!/usr/bin/env node
/**
 * NobleCloak OAuth Login Script
 *
 * Implements OAuth 2.0 Authorization Code + PKCE flow:
 * 1. Generate code verifier + challenge
 * 2. Start local HTTP server for callback
 * 3. Open browser to authorization URL
 * 4. Receive callback with authorization code
 * 5. Exchange code for access + refresh tokens
 * 6. Store tokens locally (auth.json — for the governance hooks)
 * 7. Register the connection (best-effort)
 *
 * The MCP connection itself is owned by Claude Code's native OAuth against the
 * committed, tokenless .mcp.json; this script does NOT write .mcp.json.
 *
 * Where the loopback listener cannot work (CLAUDE_CODE_ENTRYPOINT=remote_cowork,
 * a Cowork cloud task, or the --device flag) the script runs the RFC 8628 device
 * flow instead (scripts/lib/device-flow.mjs): it prints a code and a link and
 * returns; a detached worker (this file with --device-worker) polls until the
 * person approves on another device, then saves auth.json with tokens bound to an
 * ephemeral DPoP key. See docs/cowork-sign-in.md.
 *
 * For tests only: NOBLECLOAK_NO_BROWSER=1 prints the URL without opening a
 * browser, and NOBLECLOAK_REDIRECT_PORT replaces the registered port (19284),
 * as in scripts/lib/pkce-flow.mjs.
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { randomBytes, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  AuthDiscoveryError,
  clearSignedOut,
  decodeJwtClaims,
  discoverAuthServer,
  ensureRegisteredClientId,
  FIRST_SIGN_IN_NOTE,
  issuerBaseUrl,
  migrateLegacyState,
  resolveResourceIndicator,
  saveAuthState,
  withAuthLock,
} from './lib/governance.mjs';
import {
  DeviceFlowError,
  clearDeviceSignIn,
  deviceInstructions,
  newDeviceKey,
  pollForTokens,
  readDeviceSignIn,
  requestDeviceCode,
  writeDeviceSignIn,
} from './lib/device-flow.mjs';

/** Internal argument: the detached process that polls for an approved device sign-in. */
const DEVICE_WORKER_ARG = '--device-worker';

// ── Configuration ───────────────────────────────────────────────────────
// These can be overridden via environment variables for different environments.
// Auth endpoints are NOT configured directly: they are discovered per RFC 8414
// from {NOBLECLOAK_ISSUER}/.well-known/oauth-authorization-server (Core is the
// OAuth 2.1 AS; its issuer is auth.noblecloak.com in production and the API host
// on beta; the discovery document names its endpoints).

// The OAuth client_id is resolved at login time via ensureRegisteredClientId
// (DCR-registered + persisted, or NOBLECLOAK_CLIENT_ID override) — not a constant.
const REDIRECT_PORT = Number(process.env.NOBLECLOAK_REDIRECT_PORT) || 19284;
const REDIRECT_URI = `http://localhost:${REDIRECT_PORT}/callback`;
// Canonical scope set per the MCP native-OAuth design (2026-06-25): `mcp`
// (the AS's own advertised gateway-access scope) + `offline_access` (refresh).
// Matches the COO resource metadata's scopes_supported. Subject to the live
// verification gate; if the gateway/governance routes reject an mcp-scoped
// token, revert to 'openid profile email offline_access' (the prior set).
const SCOPES = 'mcp offline_access';

// ── PKCE Helpers ────────────────────────────────────────────────────────

function generateCodeVerifier() {
  return randomBytes(32).toString('base64url');
}

function generateCodeChallenge(verifier) {
  return createHash('sha256').update(verifier).digest('base64url');
}

// ── Auth Server Discovery (RFC 8414) ────────────────────────────────────

async function discoverEndpoints() {
  let doc;
  try {
    doc = await discoverAuthServer();
  } catch (err) {
    if (err instanceof AuthDiscoveryError) throw err;
    throw new AuthDiscoveryError(`OAuth discovery failed against ${issuerBaseUrl()} — ${err.message}`);
  }
  if (!doc.authorization_endpoint || !doc.token_endpoint) {
    throw new AuthDiscoveryError(
      'NobleCloak authorization server endpoints not yet available ' +
        '(Core OAuth AS Stage 4 pending) — discovery doc is missing ' +
        'authorization_endpoint/token_endpoint. Login is expected to fail until Stage 4 ships.'
    );
  }
  return {
    authorizationEndpoint: doc.authorization_endpoint,
    tokenEndpoint: doc.token_endpoint,
    registrationEndpoint: doc.registration_endpoint,
    deviceAuthorizationEndpoint: doc.device_authorization_endpoint,
  };
}

/** The saved sign-in record shared by both flows. `extra` carries what only one flow knows. */
function buildAuthState(tokens, extra) {
  // The org binding is THE fact that decides which catalog every gateway
  // tool call resolves against — decode it once
  // and persist it alongside the tokens so /noblecloak-status can report
  // it without re-decoding.
  const claims = decodeJwtClaims(tokens.access_token) ?? {};
  const orgId = typeof claims.org_id === 'string' ? claims.org_id : undefined;
  const sub = typeof claims.sub === 'string' ? claims.sub : undefined;
  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    expiresAt: Date.now() + (tokens.expires_in || 3600) * 1000,
    tokenType: tokens.token_type || 'Bearer',
    scope: tokens.scope || SCOPES,
    authenticatedAt: new Date().toISOString(),
    // The deployment this sign-in belongs to: loadAuthState ignores the
    // file when NOBLECLOAK_ISSUER names another one.
    issuer: issuerBaseUrl(),
    ...(orgId ? { orgId } : {}),
    ...(sub ? { sub } : {}),
    ...extra,
  };
}

// ── Device flow (RFC 8628) ──────────────────────────────────────────────

/** True when the loopback flow cannot work here: a Cowork cloud task, or the person asked for --device. */
function useDeviceFlow(device) {
  return device || process.env.CLAUDE_CODE_ENTRYPOINT === 'remote_cowork';
}

/**
 * Foreground half: get the code, print it, save what the worker needs, start the
 * worker detached, and return. The command ends in a second or two with the code
 * on screen; the worker keeps polling for up to the code's lifetime.
 */
async function startDeviceLogin() {
  const endpoints = await discoverEndpoints();
  const resource = resolveResourceIndicator();
  const grant = await requestDeviceCode({
    endpoints: { device_authorization_endpoint: endpoints.deviceAuthorizationEndpoint },
    resource,
    scope: SCOPES,
  });
  // Under the auth lock, like every other write of device-signin.json: a worker from an earlier sign-in
  // checks the record under the same lock, so it sees this one and stands down.
  await withAuthLock(() => writeDeviceSignIn({
    state: 'pending',
    startedAt: new Date().toISOString(),
    expiresAt: Date.now() + grant.expiresInS * 1000,
    intervalS: grant.intervalS,
    userCode: grant.userCode,
    link: grant.link,
    deviceCode: grant.deviceCode,
    clientId: grant.clientId,
    resource,
    tokenEndpoint: endpoints.tokenEndpoint,
    // The ephemeral key for this sign-in: it signs the polls and every later COO request.
    dpop: newDeviceKey(),
  }));
  // stdio is ignored so the device code can never reach a log; the worker re-reads it from the 0600 file.
  spawn(process.execPath, [fileURLToPath(import.meta.url), DEVICE_WORKER_ARG], { detached: true, stdio: 'ignore', env: process.env }).unref();
  for (const line of deviceInstructions(grant)) console.log(line);
  console.log(
    `The code is valid for ${Math.round(grant.expiresInS / 60)} minutes. This command does not wait: ` +
      'once you approve, the sign-in completes in the background. Run /noblecloak-status to check it.'
  );
}

/**
 * Detached half: poll until approved, then save the sign-in exactly as the
 * loopback flow does. A newer /noblecloak-login or /noblecloak-logout replaces or
 * removes device-signin.json, and this worker then discards its result.
 */
async function runDeviceWorker() {
  const pending = readDeviceSignIn();
  if (pending?.state !== 'pending') return;
  const stillCurrent = () => readDeviceSignIn()?.deviceCode === pending.deviceCode;
  try {
    const tokens = await pollForTokens({
      tokenEndpoint: pending.tokenEndpoint,
      deviceCode: pending.deviceCode,
      clientId: pending.clientId,
      resource: pending.resource,
      expiresAt: pending.expiresAt,
      intervalS: pending.intervalS,
      dpop: pending.dpop,
      // Heartbeat for /noblecloak-status: a dead worker is told apart from one still waiting.
      // Read-check-write under the auth lock: a newer sign-in, a logout or a loopback sign-in replaces or clears
      // device-signin.json under the same lock. Unlocked, this write could put back a record they just replaced,
      // and this superseded worker would then pass stillCurrent() and save its sign-in.
      onPoll: ({ intervalMs }) =>
        withAuthLock(() => {
          const current = readDeviceSignIn();
          if (current?.deviceCode === pending.deviceCode) {
            writeDeviceSignIn({ ...current, lastPollAt: Date.now(), intervalS: intervalMs / 1000 });
          }
        }),
    });
    // The key binds the token only when the AS says so (token_type DPoP); a Bearer token has no use for it.
    const bound = String(tokens.token_type ?? '').toLowerCase() === 'dpop';
    // Check-then-save under the auth lock: a logout or loopback sign-in clears device-signin.json under the
    // same lock, so either it ran first (stillCurrent() is false and the result is discarded) or this save
    // runs first and the logout then deletes it. Without the lock a logout could land between the check and
    // the save, and this worker would sign the user back in.
    await withAuthLock(() => {
      if (!stillCurrent()) return;
      // REPLACES auth.json wholesale, as the loopback flow does. `clientId` is the first-party client the grant
      // was issued to; the refresh grant must present it (not a DCR client from client.json).
      saveAuthState(buildAuthState(tokens, { signInFlow: 'device', clientId: pending.clientId, ...(bound ? { dpop: pending.dpop } : {}) }));
      clearSignedOut();
      clearDeviceSignIn();
    });
  } catch (err) {
    // Under the lock for the same reason as the heartbeat: never overwrite a record a newer sign-in wrote.
    await withAuthLock(() => {
      if (!stillCurrent()) return;
      // Keep only what /noblecloak-status shows: the code and key are of no use once the grant failed.
      writeDeviceSignIn({ state: 'failed', startedAt: pending.startedAt, failedAt: new Date().toISOString(), userCode: pending.userCode, reason: err.message });
    });
  }
}

// ── Token Exchange ──────────────────────────────────────────────────────

async function exchangeCodeForTokens(tokenEndpoint, code, codeVerifier, oauthClientId, resource) {
  const response = await fetch(tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: oauthClientId,
      code,
      redirect_uri: REDIRECT_URI,
      code_verifier: codeVerifier,
      // RFC 8707 §2.2: a client that sent `resource` to /authorize SHOULD send
      // the same value here. Core binds the aud from the stored code, so this
      // is currently informational (its /token schema is non-strict and strips
      // unknown keys) — sent for conformance and so a future strict validation
      // finds the matching value rather than an omission.
      ...(resource ? { resource } : {}),
    }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Token exchange failed (${response.status}): ${text}`);
  }

  return response.json();
}

// ── Main Login Flow ─────────────────────────────────────────────────────

async function login(loginHint) {
  // Discover the AS endpoints up front — fails with an accurate message
  // ("token endpoint not yet available") instead of an NXDOMAIN.
  const { authorizationEndpoint, tokenEndpoint, registrationEndpoint } = await discoverEndpoints();

  // Resolve the OAuth client_id — DCR-register a public PKCE client on first run
  // (persisted in <state dir>/client.json), or honour a NOBLECLOAK_CLIENT_ID override.
  const oauthClientId = await ensureRegisteredClientId({
    registrationEndpoint,
    redirectUri: REDIRECT_URI,
  });

  const codeVerifier = generateCodeVerifier();
  const codeChallenge = generateCodeChallenge(codeVerifier);
  const state = randomBytes(16).toString('hex');
  // RFC 8707 resource indicator, derived from .mcp.json's server origin. Sent
  // on BOTH legs of the code flow; null (and therefore omitted) only when it
  // cannot be derived.
  const resourceIndicator = resolveResourceIndicator();

  return new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      const url = new URL(req.url, `http://localhost:${REDIRECT_PORT}`);

      if (url.pathname !== '/callback') {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const error = url.searchParams.get('error');
      if (error) {
        const description = url.searchParams.get('error_description') || error;
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<html><body><h2>Login Failed</h2><p>${description}</p><p>You can close this window.</p></body></html>`);
        server.close();
        reject(new Error(description));
        return;
      }

      const returnedState = url.searchParams.get('state');
      if (returnedState !== state) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><h2>Login Failed</h2><p>State mismatch — possible CSRF attack.</p></body></html>');
        server.close();
        reject(new Error('State mismatch'));
        return;
      }

      const code = url.searchParams.get('code');
      if (!code) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html><body><h2>Login Failed</h2><p>No authorization code received.</p></body></html>');
        server.close();
        reject(new Error('No authorization code'));
        return;
      }

      try {
        // Exchange code for tokens
        const tokens = await exchangeCodeForTokens(
          tokenEndpoint,
          code,
          codeVerifier,
          oauthClientId,
          resourceIndicator
        );

        // Save auth state. This REPLACES auth.json wholesale on purpose: a re-login
        // may land on a different org, so per-resource tokens (`tokens`, e.g. govern)
        // bound to the old org are dropped and re-minted on next use.
        const authState = buildAuthState(tokens, { signInFlow: 'loopback' });
        const orgId = authState.orgId;
        await withAuthLock(() => {
          // Cancel a device sign-in still waiting for approval first: its worker checks device-signin.json
          // under this lock, so it discards its result instead of replacing this sign-in later.
          clearDeviceSignIn();
          saveAuthState(authState);
          // A fresh sign-in ends any signed-out state (<state dir>/signed-out.json):
          // the hooks resume COO calls on the next tool call.
          clearSignedOut();
        });

        const orgLine = orgId
          ? `<p>Organization: <code>${orgId}</code><br>
             <small>All NobleCloak tool calls resolve against this workspace's catalog.
             This organization was chosen on the consent page. To use a different one, re-run /noblecloak-login and
             pick it there (tick "Make this my default organization" to keep it). The MCP server connection holds
             its own token, so reconnect it from /mcp after changing organizations and pick the same organization
             on its consent page (it preselects your default organization unless you ticked the checkbox).</small></p>`
          : `<p><strong>Warning:</strong> the session token carries no organization binding —
             tool calls may fail with "not found in catalog". Run /noblecloak-status in Claude Code
             for diagnosis.</p>`;
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<html><body>
          <h2>Connected to NobleCloak!</h2>
          ${orgLine}
          <p>Governance is active. You can close this window and return to Claude Code.</p>
        </body></html>`);

        server.close();
        resolve({ authState });
      } catch (err) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(`<html><body><h2>Login Failed</h2><p>${err.message}</p></body></html>`);
        server.close();
        reject(err);
      }
    });

    // Bind to loopback only: the redirect_uri is localhost, so a listener on
    // the unspecified address would be needless local-network attack surface.
    server.listen(REDIRECT_PORT, '127.0.0.1', () => {
      const authUrl = new URL(authorizationEndpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', oauthClientId);
      authUrl.searchParams.set('redirect_uri', REDIRECT_URI);
      authUrl.searchParams.set('scope', SCOPES);
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('code_challenge', codeChallenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      // RFC 8707 resource indicator. WITHOUT this, core's AS silently defaults
      // the bound audience (`code.resource ?? deps.resourceId`) — the token
      // still looks correctly bound, so the omission is invisible in every log
      // — and under AS_ENFORCE_RESOURCE_INDICATOR=true /authorize rejects the
      // request with `invalid_target`, breaking this login entirely. Omitted
      // only when it cannot be derived, which preserves today's behaviour
      // rather than failing the login over a bad .mcp.json.
      if (resourceIndicator) authUrl.searchParams.set('resource', resourceIndicator);
      // Routing hint for the authorization server (staff of an organisation
      // that signs in with corporate SSO). Set only when an email argument
      // was given; the server picks the sign-in pool, the client never does.
      if (loginHint) authUrl.searchParams.set('login_hint', loginHint);

      console.log(FIRST_SIGN_IN_NOTE);
      console.log('Opening browser for NobleCloak authentication...');
      console.log(`If the browser doesn't open, visit: ${authUrl.toString()}`);

      // `open` is imported lazily: a headless run (NOBLECLOAK_NO_BROWSER=1) never needs it.
      if (process.env.NOBLECLOAK_NO_BROWSER !== '1') {
        import('open')
          .then(({ default: open }) => open(authUrl.toString()))
          .catch(() => {
            // If open fails, user can manually visit the URL
          });
      }
    });

    // Timeout after 5 minutes
    setTimeout(() => {
      server.close();
      reject(new Error('Login timed out after 5 minutes'));
    }, 5 * 60 * 1000);
  });
}

// ── Argument ────────────────────────────────────────────────────────────

const USAGE = 'Usage: /noblecloak-login [--device] [you@yourcompany.com]';
const EMAIL_SHAPE = /^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/;

/**
 * `{ device, loginHint }`: the optional `--device` flag and the optional email
 * (null when absent). Exits 2 on anything else.
 * The command template passes $ARGUMENTS through a quoted heredoc as ONE argv
 * entry, so the entries are split on white space first ("--device a@b.com" is
 * one entry, two words). A blank entry counts as absent.
 */
function parseLoginArgs(args) {
  const words = args.flatMap((a) => a.split(/\s+/)).filter((w) => w !== '');
  const device = words.includes('--device');
  const rest = words.filter((w) => w !== '--device');
  if (rest.length > 1 || (rest.length === 1 && !EMAIL_SHAPE.test(rest[0]))) {
    console.error(USAGE);
    process.exit(2);
  }
  return { device, loginHint: rest[0] ?? null };
}

// ── Entry Point ─────────────────────────────────────────────────────────

// Validated before migrateLegacyState(), so a bad argument makes no file,
// browser or network call.
if (process.argv[2] === DEVICE_WORKER_ARG) {
  await runDeviceWorker();
  process.exit(0);
}
const { device, loginHint } = parseLoginArgs(process.argv.slice(2));

try {
  // Before login, so a client.json registered by an earlier install is reused
  // (when it was registered at the authorization server discovered now).
  const { message } = migrateLegacyState();
  if (message) console.log(message);
  if (useDeviceFlow(device)) {
    if (loginHint) {
      console.log('Note: the email address is not used by the device sign-in; the approval page asks you to sign in.');
    }
    await startDeviceLogin();
    process.exit(0);
  }
  const { authState } = await login(loginHint);
  console.log('\nSuccess! NobleCloak governance is active.');
  if (authState.orgId) {
    console.log(`Signed in as: ${authState.sub ?? 'unknown'}`);
    console.log(`Organization: ${authState.orgId}`);
    console.log(
      'All NobleCloak tool calls resolve against this workspace’s catalog. This organization was ' +
        'chosen on the consent page. To use a different one, re-run /noblecloak-login and pick it ' +
        'there (tick "Make this my default organization" to keep it). The MCP server connection ' +
        'holds its own token, so reconnect it from /mcp after changing organizations and pick the same ' +
        'organization on its consent page (it preselects your default organization unless you ticked the checkbox).'
    );
  } else {
    console.log(
      'Warning: the access token carries no org binding (org_id) — gateway calls may fail with ' +
        '"not found in catalog". Run /noblecloak-status for diagnosis.'
    );
  }
  console.log('The MCP connection is managed by Claude Code (native OAuth) — restart Claude Code, then see /mcp.');
  process.exit(0);
} catch (err) {
  console.error(`\nLogin failed: ${err.message}`);
  if (err instanceof DeviceFlowError && err.code === 'no_device_endpoint') {
    console.error('Use /noblecloak-login without --device where a browser can reach this machine.');
  }
  process.exit(1);
}
