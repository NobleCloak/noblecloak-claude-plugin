#!/usr/bin/env node
/**
 * Disconnect from NobleCloak — clear the governance token (auth.json).
 *
 * The committed, tokenless .mcp.json is left untouched: the MCP connection is
 * Claude Code's own native OAuth, which it manages independently (use Claude
 * Code to disconnect the MCP server itself).
 */

import { unlinkSync, existsSync } from 'node:fs';
import { authFilePath, clearSignedOut, migrateLegacyState, withAuthLock } from './lib/governance.mjs';
import { clearDeviceSignIn } from './lib/device-flow.mjs';

// Migrate first: a pre-rename sign-in not yet moved would otherwise survive this
// logout and be moved in (signing the user back in) by the next hook or status run.
// Once migrated, the marker keeps later runs from moving anything in again.
try {
  migrateLegacyState();
} catch {
  // best effort: still clear whatever is in the state directory
}
const authFile = authFilePath();
// Under the auth lock, and the pending device sign-in is cancelled FIRST: its worker checks
// device-signin.json and saves auth.json under the same lock. Either the worker saved already
// (and the delete below removes its sign-in) or it runs after this and discards its result.
// Deleting auth.json first, unlocked, left a window where an approved worker signed the user back in.
await withAuthLock(() => {
  clearDeviceSignIn();
  if (existsSync(authFile)) {
    unlinkSync(authFile);
    console.log('Governance token cleared (auth.json).');
  }
  // Logged out (no auth.json) is its own state; a stale signed-out marker would
  // otherwise outlive the session it described.
  clearSignedOut();
});

console.log('\nDisconnected from NobleCloak governance. Run /noblecloak-login to reconnect.');
