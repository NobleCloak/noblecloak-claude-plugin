---
name: noblecloak-status
description: Show your NobleCloak connection status (governance session + MCP gateway)
---

Check the current NobleCloak connection status.

Execute this command:

```bash
node ${CLAUDE_PLUGIN_ROOT}/scripts/status.mjs
```

Report the output to the user. The script shows the governance session state (token validity), WHO the session is signed in as and WHICH org the hooks token is bound to, the configured MCP gateway URL, and a live catalog health probe (`Catalog: N tools visible to this session`); the live MCP connection itself is owned by Claude Code (`/mcp`).

Interpretation guide:
- `Signed in via: device code (RFC 8628)` → the session was signed in from a Cowork task (or with `--device`). In a Cowork task the status adds that the sign-in is bound to a key in the task's state folder and ends with the task; say so. With `--device` on a laptop there is no such line and the sign-in stays in the state folder across sessions. `Signed in via: loopback browser` is the ordinary sign-in.
- `Device sign-in: waiting for approval of code …` → the person has not approved the code yet; they open the printed link on any device. `the background poller … is not running` → nothing has polled for the code recently, so approving it would not sign in; they run `/noblecloak-login` again. `expired` or `failed` → they run `/noblecloak-login` again.
- "Not connected" / "Token expired" → suggest `/noblecloak-login`.
- `Catalog: 0 tools visible` → the bound org has no cataloged tools; every tool call will fail with "not found in catalog". Suggest connecting an MCP service in that org, or re-running `/noblecloak-login` and picking another org on the consent page, then reconnecting via `/mcp`.
- Wrong `Organization` → the org was chosen on the consent page; the user should re-run `/noblecloak-login`, pick the right org there, AND reconnect the MCP server from `/mcp` (it holds a separate token).
- `Sign-in: SIGNED OUT since …` → the refresh grant was rejected; the hooks are making no COO calls (no policy checks, no audit delivery). Suggest `/noblecloak-login`.
- `REFUSED for the current org` / `Audit runs refused by COO (tenant_run_mismatch)` → this Claude Code session's audit run was created under a different org than the current sign-in, and COO refuses its events. Suggest starting a new Claude Code session, or signing back in to the original org.
- `Audit breaker: open` → audit delivery to COO is failing (5xx, timeouts, COO refusing the token with 401 even after a refresh, or a 4xx without a recognised permanent code such as a proxy 404 or a gateway 403); events are kept locally and retried.
- `Unshipped records dropped (NOT delivered): N` → the local audit queue hit its bounds (2,000 records / 7 days) and those records were discarded without reaching NobleCloak. Say so plainly.
- `Refused by COO permanently (dead letters): N` → events COO refused with a recognised permanent code (403 `tenant_run_mismatch`, 400/422 `validation_error`, or 413 `payload_too_large`); they are not retried. These are org mismatches, malformed events (400 `validation_error`) and oversize envelopes (413); a server fault (400 `bad_request`) is kept and retried like any other 4xx. A following `N of them trimmed from the local forensic tail` line means only the newest 256 dead letters are still on disk; the total still counts all of them.
