---
name: noblecloak-login
description: Log in to your NobleCloak workspace
---

Run the NobleCloak OAuth login script to authenticate your workspace.

If you do not have a NobleCloak account yet, signing in creates one, with a personal workspace.

Execute this command:

```bash
IFS= read -r NOBLECLOAK_LOGIN_EMAIL <<'NOBLECLOAK_LOGIN_ARGUMENT'
$ARGUMENTS
NOBLECLOAK_LOGIN_ARGUMENT
node ${CLAUDE_PLUGIN_ROOT}/scripts/login.mjs "$NOBLECLOAK_LOGIN_EMAIL"
```

Staff of an organisation that signs in with corporate SSO: `/noblecloak-login you@yourcompany.com`.

This will:
1. Open your browser to the NobleCloak login page
2. After you authenticate, store your NobleCloak governance session locally (used by the local governance hooks)
3. The NobleCloak MCP server connects via Claude Code's **native OAuth** — restart Claude Code, then check `/mcp`. Because login and the MCP connection share the same authorization server, the MCP authorization is usually a one-click (or silent) redirect.

If the browser doesn't open automatically, the script will print a URL you can visit manually.

## Cowork and other sessions without a browser

In a Cowork cloud task (`CLAUDE_CODE_ENTRYPOINT=remote_cowork`), or when you type `/noblecloak-login --device`, the script uses the device flow instead. It prints a code and a link and returns at once:

1. Show the person the code and the link exactly as printed. Do not shorten or retype the code, and never print or ask for a token.
2. The person opens the link on any device, signs in and approves. The sign-in then completes in the background; `/noblecloak-status` shows when it has.
3. The sign-in belongs to this task and ends with it. A new task needs `/noblecloak-login` again.

Only the person starts this sign-in. Do not run `/noblecloak-login` on your own: an unattended sign-in has no one to approve it, and the session's safety checks may block a model-run call to noblecloak.com. If the command is refused, tell the person to type `/noblecloak-login` themselves.
