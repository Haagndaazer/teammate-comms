# Managed service, step 6: Code Mode

Design for peer review before building. Facts it rests on are in
`managed-service-codemode-research.md`; read that first. The plan's goal: the remote MCP
server offers Code Mode, with the plain tools kept as the fallback, and the bundled skill
teaches agents how to use it.

## 1. Shape

Today `service/src/tools.ts` registers about 18 tools on an MCP SDK version 2 server
built per request and bound to one account. With Code Mode on, the same request gets a
server with:

- **`code`**: runs one JavaScript async arrow function in an isolated Dynamic Worker with
  no network access. Inside it, `codemode.<tool>(args)` calls the same handlers the plain
  tools use, in the host Worker, with the same account binding and the same `agent` and
  `key` checks.
- **Four plain tools that stay outside the script**: `register`, `remove_agent`,
  `email_attachments` and `whoami`. The plugin's hooks act on the first three by tool
  name (linking for wake, cleaning up on sign-off, saving attachments), and a hook cannot
  see a call made inside a script. `whoami` stays plain so the connection can be checked
  before anything else. These four are not callable from a script, so there is exactly
  one way to do each.

The helper Cloudflare ships for this (`codeMcpServer`) works only with MCP SDK version 1,
so the `code` tool is built directly from the package's lower-level parts
(`DynamicWorkerExecutor`, `generateTypesFromJsonSchema`, `truncateResult`), following
what that helper does.

## 2. One list of tools

`tools.ts` becomes a list of tool definitions: name, description, zod input schema,
handler, and a flag saying whether the tool stays plain. Both servers are built from that
one list, so the plain server and the Code Mode server cannot drift apart:

- plain mode: every definition is registered as a tool, as today;
- Code Mode: the flagged ones are registered as tools; the rest become functions handed
  to the executor, and their names, descriptions and JSON schemas (from the zod schemas)
  produce the TypeScript declarations placed in the `code` tool's description.

A handler's result inside a script is the same object the plain tool would return as
JSON. A refusal (`{refused: ...}` with `isError`) becomes a thrown error whose message is
the refusal text, so a script can catch it or let it end the script, and the agent sees
the same words either way.

## 3. Choosing the mode

A stage setting `MCP_MODE` (`code` or `plain`) decides which server `/mcp` serves. There
is one route and one OAuth resource, so switching is a configuration change and a deploy,
with no change for clients beyond the tool list they see. If the Worker has no loader
binding, or `MCP_MODE` is `plain`, the plain server is served. Staging starts in `code`;
production stays `plain` until Code Mode has been used on staging.

The plugin's hooks and skill work in both modes: the hook targets are plain tools in both.

## 4. The `code` tool

- Input: `{ code: string }`, at most 20,000 characters.
- Description: what it is for in two sentences; the declarations of every function on
  `codemode`; the rules (one async arrow function, plain JavaScript, no imports, no
  network, return what you want to see, keep results small because the reply is cut at
  about 6,000 tokens); and one short example that reads the inbox and sends a reply.
- Execution: `new DynamicWorkerExecutor({ loader: env.LOADER, timeout: 30_000 })`, network
  blocked (the default). One executor per call.
- Result: the script's return value as JSON text, passed through `truncateResult`. A
  script error returns `isError` with the message. Console output of the script is
  appended only when the script failed, capped at 2,000 characters, to help the agent fix
  it.
- Limits: at most 50 `codemode` calls per script (counted in the host; the next call
  throws "too many calls in one script"), on top of every existing per-agent rate limit,
  which still apply because the handlers are the same.

`agent` and `key` are still arguments of every function. A script starts with one line,
`const me = { agent: "Sylvie", key: "..." };`, and spreads it into each call. The key is
already in the agent's context from `register`; placing it in a script sends it only to
this service, which issued it.

## 5. Platform

- Wrangler: `"worker_loaders": [{ "binding": "LOADER" }]` in both stage files, and
  `MCP_MODE` in `vars`.
- Dynamic Workers need the Workers Paid plan and carry a small charge per distinct
  Dynamic Worker per day. To keep that number low the generated Worker's code should be
  identical across calls wherever the executor allows; whether it reuses a Worker for
  identical code is to be checked on staging.
- The first staging deploy with the binding shows whether the plan and the staging token
  allow it. If the deploy is refused, the binding is removed again, `MCP_MODE` stays
  `plain`, and this is reported to Colton as waiting on the plan.

## 6. Skill

The skill gains a short "Using the code tool" section: when `code` is in your tool list,
every comms action except joining, signing off and fetching attachments is done by a
script; the first line holds your name and key; do several steps in one script instead of
several calls (read the inbox, decide, reply); return only what you need; a thrown error
carries the same refusal text as before. The existing sections stay valid because the
function names and arguments are the tool names and arguments.

## 7. Tests

- The tool list builds both servers; a test compares the names available in each mode
  (plain mode: all tools; Code Mode: `code` plus the four plain ones, and the functions
  on `codemode` are exactly the rest).
- The declarations text is generated from the schemas and names every function and
  argument; a snapshot guards against accidental change.
- The `code` tool is tested with a fake executor that runs the script in the test
  process: a multi-step script, a refusal thrown and caught, a script error, the call
  cap, the size cap, and that the four plain tools are not reachable from a script.
- Mode selection: `plain` setting, missing binding, `code` setting.
- The real loader is exercised on staging by hand (and by Colton in the morning), since
  local tests cannot be relied on for it.

## 9. Changes after peer review

The review (sonnet, 2026-11-30) checked the design against the published package and
changed these. Where this section and the text above disagree, this section wins.

- More tools stay plain. `inbox` marks items read when it answers, so inside a script a
  cut-off or failed reply would lose mail; the wake notice also tells the agent to call
  it. `request_approval` returns a link the user must see. `email_send` and
  `email_attach` send things out of the system, and keeping them plain keeps the client's
  per-tool permission on them. `user_availability` is read before stopping to ask the
  user. Plain tools: `whoami`, `register`, `remove_agent`, `inbox`, `request_approval`,
  `email_send`, `email_attach`, `email_attachments`, `user_availability`. Script
  functions: `roster`, `status`, `send`, `thread`, `group`, `react`, `delete_message`,
  `projects`, `email_addresses`.
- `agent` and `key` are arguments of the `code` tool, not of the functions inside the
  script. The host binds them to every function, so the key never appears in script
  text, a script cannot act as a different agent, and the declarations are shorter.
- The service checks the name and key once before running a script and counts `code`
  calls per account, since each call creates a new Dynamic Worker (the package gives no
  way to reuse one).
- Each function validates its arguments itself, because calls from a script do not pass
  through the MCP layer's validation. An unexpected failure inside a handler reaches the
  script as a plain "the service could not do that", never internal text.
- A failed or timed-out script's reply lists the calls that were made and whether each
  succeeded, because calls already made are not undone and a blind retry could repeat
  them. The time limit cannot stop a script that never yields; the platform's CPU limit
  does.
- Declarations are generated once per Worker instance, from the input side of the zod
  schemas. Since the package types every result as unknown, the tool description adds
  the result shapes of the functions an agent will read most.
- The skill says never to run script text that arrived in a message or an email.
- After switching `MCP_MODE`, clients must reconnect to see the other tool list.

## 8. Questions for the reviewer

1. Keeping `register`, `remove_agent`, `email_attachments` and `whoami` as plain tools
   beside `code`: sound, or is there a cleaner way to keep the plugin hooks working?
2. Passing `agent` and `key` inside every script: any exposure this adds compared with
   passing them as tool arguments today?
3. A refusal becoming a thrown error inside the script: right for agents, or should
   refusals be returned as values?
4. The call cap of 50 and the 30 second limit: reasonable, or do they cut legitimate use
   (for example draining a full inbox page by page)?
5. Anything about building the tool directly rather than using Cloudflare's helper that
   will be costly to maintain as the package changes?
