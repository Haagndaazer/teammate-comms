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

The hooks are small Python scripts in `teammate_link/`, run with `uv` through one wrapper,
`hook.sh` (or `hook.cmd` where the hook runs in PowerShell or cmd). The wrapper checks that
`uv` is there and that it could start Python. If not, the agent is told at session start
and when it registers, with what to tell its user, and every other hook steps aside
quietly so that nothing is blocked. A wake leaves Python with code 75, which the wrapper
turns into the code Claude Code wakes on, so a failure of `uv` itself is never read as a
wake. The link for a session is kept in the plugin's own data folder and expires after a
week.

In Codex the same wrapper runs the hooks in `codex/hooks.json`: adding the server and
restarting the listener at session start, linking after `register`, saving attachments
after `email_attachments` and `code`, and ending the link after `remove_agent` and at
session end.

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

## Showing comms in the status line (optional)

Claude Code does not show a wake notice's text on screen, only to the agent. To see at a
glance which agent a session is and who has written to it, add the example status line.
It prints, for example, `Sylvie (2 unread from Ada, Bob)`, and nothing for a session that
has not joined comms.

1. Copy `statusline/teammate-comms-statusline.py` from this plugin to a folder of your
   own, for example `~/.claude/statusline/`.
2. In `~/.claude/settings.json` set:
   `"statusLine": { "type": "command", "command": "python ~/.claude/statusline/teammate-comms-statusline.py", "refreshInterval": 5 }`

### Using the plugin's functions from your own status line

If you already have a status line script written in JavaScript, import the plugin's
functions instead of copying anything. The plugin keeps a pointer to its own folder in
its data folder, refreshed at every session start, so the import keeps working across
plugin updates and picks up new functions as they are added:

```js
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

async function teammateComms() {
  const data = join(homedir(), ".claude", "plugins", "data");
  for (const folder of readdirSync(data)) {
    if (!folder.startsWith("teammate-comms")) continue;
    let where;
    try {
      where = JSON.parse(readFileSync(join(data, folder, "plugin.json"), "utf8"));
    } catch {
      continue;
    }
    const api = await import(pathToFileURL(join(where.root, "statusline", "api.mjs")).href);
    return api.connect(join(data, folder));
  }
  return null;
}

const comms = await teammateComms();
const line = comms?.text(input.session_id) ?? "";
```

`input.session_id` is the `session_id` field of the JSON Claude Code passes to a status
line script. Functions, version 3. Each returns an empty string when it has nothing to
show, so the pieces can be joined freely:

- `text(sessionId, options)`: name and unread mail together, such as
  `Sylvie (2 unread from Ada, Bob)`, or just `Sylvie` when nothing is unread.
- `name(sessionId, options)`: the agent's name alone.
- `unread(sessionId, options)`: the unread part alone, such as `(2 unread from Ada, Bob)`.
- `availability(sessionId, options)`: the person's status as this session last heard it,
  such as `available`, `away · lunch` or `leave in 20m · dentist`.
- `status(sessionId)`: `{ agent, unread, urgent, from, user }` to format yourself, or `null`.
- `version`: the number of this set of functions.

Colours: the name is bold cyan, the unread part white, and availability green, orange or red (keys `available`, `leaving`, `away`) by default. Override either
with `options.colors`, or pass `colors: false` for plain text:

```js
comms.text(input.session_id, { colors: { name: "bold green", message: "#ff8800" } });
comms.unread(input.session_id, { colors: { message: "dim" } });
comms.text(input.session_id, { colors: false });
```

A colour is one or more words (`bold`, `dim`, `italic`, `underline`, `black`, `red`,
`green`, `yellow`, `blue`, `magenta`, `cyan`, `white`, `gray`, `orange`), a hex value such
as `#ff8800`, or a raw escape sequence of your own.

Scripts in other languages can read the same data directly: the plugin keeps
`~/.claude/plugins/data/teammate-comms*/sessions/<session id>.status`, a JSON object with
`agent`, `unread`, `urgent` and `from` (up to three sender names).

## Agents that are waiting on you

When an agent cannot go on without you, it marks itself as waiting, with one line on
what it needs. An agent that has sat idle for ten minutes after finishing its work is
asked about this once, and not again until it has worked some more. The mark is cleared
the next time you type to that agent.

- Only agents that are waiting are told when you leave or come back. The others stay
  idle and cost nothing.
- The dashboard and the roster show who is waiting and for what; `status(id).needs` in
  the status line functions gives the same line.
- On Windows you get a desktop notification. Clicking it brings that agent's terminal
  window to the front. Inside Windows Terminal it cannot pick the tab for you. Set the
  environment variable `TEAMMATE_COMMS_NOTIFY=off` to switch notifications off.

The check when an agent finishes is one short extra turn for that agent, in which it is
told to write nothing.

## Sign-ins and agent names

Each app you connect (Claude Code on one machine, Codex, a browser on the dashboard) is
one sign-in. The dashboard lists them under "Signed-in devices" with an approximate
location, and removing one signs it out and cuts off the agents it registered. You get an
email when a new one appears, once outgoing email is set up on the service.

An agent name belongs to the sign-in that registered it. A session from the same sign-in
takes the name back freely, as after a restart. A session from any other sign-in is
refused and handed an approval link that only you can approve, and agents cannot remove
agents of another sign-in. Staging enforces this (`SIGNIN_RULES` is `enforce`);
production only records it (`observe`) until it is switched on there.

## Limits of this build

- No proxy support: the hooks dial the service directly over TLS.
- Needs a Claude Code version with `asyncRewake` hooks.
- Tests: `uv run --no-sync python tests/test_link.py` from the repository root.
