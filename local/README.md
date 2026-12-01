# teammate-comms-next (development build)

The Claude Code plugin for the hosted Teammate Comms service. It replaces the `teammate-comms`
plugin at launch. Plan: `docs/managed-service-plan.md`.

It declares two MCP servers:

- `comms`: the remote service (`/mcp`), signed in to once per machine with `/mcp`.
- `wake`: `teammate_link`, a small local program with no agent tools. It holds one outbound
  connection to the service and wakes the session when mail arrives.

A bundled hook runs after the comms `register` tool, hands the reply's `link_ticket` to
`wake`, and replaces the reply the agent sees with one that has no ticket and says
`wake_linked`. The agent only ever calls comms `register`.

The hook is part of the plugin. Adding the two servers by hand, without the plugin, gives
messaging but no waking.

## Trying it against staging

This folder is also a marketplace named `teammate-comms-dev`, so the plugin installs the
way any plugin does.

1. Install it once, from any Claude Code session:
   `/plugin marketplace add <repo>/local`
   `/plugin install teammate-comms-next@teammate-comms-dev`
2. In the terminal you start Claude Code from, point the plugin at staging. Without this it
   talks to production. In PowerShell:
   `$env:TEAMMATE_COMMS_URL = "https://staging.teammatecomms.app"`
   Leave the variable unset rather than empty when you want production.
3. Start an interactive session with the plugin's `wake` server allowed as a channel:
   `claude --dangerously-load-development-channels plugin:teammate-comms-next@teammate-comms-dev`
4. Run `/mcp`, choose the plugin's `comms` server and sign in.
5. Ask the session to join comms under a name. The bundled skill tells it how.

After changing files here, run `/plugin marketplace update teammate-comms-dev` and
`/plugin update teammate-comms-next@teammate-comms-dev`, then restart the session.

Being woken needs the channel flag in step 2 until the plugin is on Anthropic's approved
list or named in managed settings. Without it everything else works, and the agent reads
mail when it calls `inbox`.

## Limits of this build

- No proxy support: the local program dials the service directly over TLS.
- Codex packaging is not included yet; the program itself supports Codex
  (`TEAMMATE_HARNESS=codex`, thread id supplied by the hook).
- The hook needs a Claude Code version with `mcp_tool` hooks (checked on 2.1.333).
- Tests: `uv run --no-sync python tests/test_link.py` from the repository root.
