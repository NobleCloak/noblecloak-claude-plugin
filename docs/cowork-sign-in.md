# Signing in from a Cowork task (device code)

A Cowork cloud task has no browser the plugin can reach on `localhost`, so the
loopback sign-in cannot work there. `/noblecloak-login` uses the OAuth device
authorization grant (RFC 8628) instead when `CLAUDE_CODE_ENTRYPOINT` is
`remote_cowork`, or when you add `--device`.

## What happens

1. The person types `/noblecloak-login`. Only the person starts it: a model-run
   call to noblecloak.com may be blocked by the task's safety checks, and nobody
   is present to approve a code an unattended task asked for.
2. The command asks the authorization server for a device code as the first-party
   client `noblecloak-claude-code-plugin` (`NOBLECLOAK_CLIENT_ID` overrides it),
   prints the code and a link, and returns at once.
3. The person opens the link on any device, signs in and approves.
4. A detached worker (`scripts/login.mjs --device-worker`), started by the command,
   polls the token endpoint at the server's `interval` (it adds 5 seconds on
   `slow_down` and stops on `expired_token` or `access_denied`), then saves
   `auth.json` exactly as the loopback sign-in does.
5. `/noblecloak-status` shows the pending code, the result, and which flow signed
   the session in.

The device code and the key live in `<state dir>/device-signin.json` (mode 0600)
until the worker finishes. `/noblecloak-logout` removes it; a worker whose file
was replaced or removed discards its result. Nothing prints the device code or a
token.

## DPoP

The device sign-in generates an ES256 key for this sign-in, signs every token
poll with it, and so receives a DPoP-bound token. The plugin then sends
`Authorization: DPoP <token>` plus a fresh `DPoP` proof (new `jti`, `htm`, `htu`,
`ath`) on each request to COO (`/v1/coo/local/resolve`, `/v1/coo/local/events`)
and to the gateway (the catalog probe in `/noblecloak-status`). The refresh grant
carries a proof signed by the same key and presents the first-party client id.
If the server returns a plain Bearer token, no key is kept and requests use Bearer.

The private key is stored in `auth.json` (0600). It is per sign-in and per task:
a Cowork task starts with a fresh state folder, so the key, the token and the
sign-in all end with the task. A new task needs `/noblecloak-login` again.

## Surface

A Cowork task reports `surface.reported: "cowork"` on every audit event
(`remote_cowork` maps to `cowork`); its channel stays `headless`.

## Not covered here

Unattended (scheduled) tasks have no one to approve a code. They need the org
hook credential (separate units in bianoble-coo and this repo).
