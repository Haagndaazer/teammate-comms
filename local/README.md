# teammate-comms-next (development build)

The Claude Code plugin for the hosted Teammate Comms service. It replaces the `teammate-comms`
plugin at launch. Plan: `docs/managed-service-plan.md`.

It declares one MCP server, `comms`: the remote service (`/mcp`), signed in to once per
machine with `/mcp`. Nothing else runs as a server on this machine, and no startup flag is
needed.

Waking is done by the plugin's hooks, which the agent never sees:

- After the comms `register` tool, a hook saves the reply's link for this session, checks
  it against the service, and replaces the reply the agent sees with one that has no
  ticket and says `wake_linked`.
- A background hook listens on one outbound connection and tells the session when mail
  arrives, whether it is idle or working. It is started when a session starts, when a
  prompt is submitted, after each tool call and when a turn ends; only one runs at a time.
- When the agent removes itself, or the session ends, the listener stops.

The hooks are small Python scripts in `teammate_link/`, run with `uv`. The link for a
session is kept in the plugin's own data folder and expires after a week.

## Trying it against staging

This folder is also a marketplace named `teammate-comms-dev`, so the plugin installs the
way any plugin does.

1. Install it once, from any Claude Code session:
   `/plugin marketplace add <repo>/local`
   `/plugin install teammate-comms-next@teammate-comms-dev`
2. Nothing to set: this development build talks to staging, as written in `.mcp.json`
   here. The default becomes production at launch. To use your own deployment, set
   `TEAMMATE_COMMS_URL` in the environment Claude Code starts from.
3. Run `/mcp`, choose the plugin's `comms` server and sign in.
4. Ask the session to join comms under a name. The bundled skill tells it how.

After changing files here, run `/plugin marketplace update teammate-comms-dev` and
`/reload-plugins`.

## Limits of this build

- No proxy support: the hooks dial the service directly over TLS.
- Claude Code only. Codex is not packaged yet.
- Needs a Claude Code version with `asyncRewake` hooks.
- Tests: `uv run --no-sync python tests/test_link.py` from the repository root.
