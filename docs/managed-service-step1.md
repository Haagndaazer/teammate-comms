# Managed service, step 1: account storage, messaging core and the link socket

Status: DESIGN for peer review. Parent plan: `docs/managed-service-plan.md` (sections 3,
4, 5 and 15). Already live on staging: sign-in for MCP clients and a `whoami` tool.

## Scope of this slice

In: the per-account Durable Object, agent registration, roster, direct messages, inbox,
removing an agent, the MCP tools for those, and the socket a local program connects to.

Out, later slices: the dashboard, PC linking (WorkOS device flow), groups, threads,
reactions, away status, email, temporary agents, approval links, Code Mode, cloud webhook
wake, the Python local program itself.

## Account object

Class `Account`, SQLite-backed, binding `ACCOUNT`, addressed by
`env.ACCOUNT.idFromName(accountId)` where `accountId` comes only from a verified token.
No request can name an account.

The storage logic lives in a plain class `AccountStore` that takes a small SQL interface
(`exec(query, ...bindings)` returning rows) and a clock. The Durable Object is a thin
shell that hands it `ctx.storage.sql`. Tests drive `AccountStore` directly.

### Schema, version 1

```
meta(key TEXT PRIMARY KEY, value TEXT)                -- schema_version
agents(
  name TEXT PRIMARY KEY COLLATE NOCASE,
  key_hash TEXT NOT NULL,        -- SHA-256 of the session key
  instance TEXT NOT NULL,        -- changes on every register
  kind TEXT NOT NULL,            -- local | cloud
  project TEXT, status TEXT,
  created INTEGER, seen INTEGER,
  cursor INTEGER NOT NULL DEFAULT 0   -- highest seq the agent has read
)
messages(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT UNIQUE NOT NULL,
  sender TEXT NOT NULL, recipient TEXT NOT NULL COLLATE NOCASE,
  priority TEXT NOT NULL,        -- normal | urgent
  body TEXT NOT NULL, at INTEGER NOT NULL,
  read_at INTEGER
)
index messages(recipient, seq)
```

A `schema_version` row is checked when the object wakes; migrations are a numbered list
applied in order, each in a transaction. A test loads a version-1 fixture once version 2
exists.

### Rules

- Agent name: 1 to 32 characters, letters, digits, `_` and `-`, starting with a letter or
  digit; unique ignoring case. Reserved: `comms-status`, `comms-email`, `compact-broker`,
  `system`, `user`.
- `register(name, {kind, project?, status?})` creates the agent or takes the name over.
  It returns the name and a new session key (32 random bytes); only the key's hash is
  stored. Taking a name over changes its `instance`; a socket bound to the old instance is
  told it was replaced and closed. Messages already waiting stay with the name.
- Every other call carries `agent` and `key`. A wrong or missing key is refused with one
  fixed message. The README says this is a guard against mistakes, not a wall between
  agents of one account.
- `send(to, message, priority)`: the recipient must be a registered name. Body 1 to
  16,000 characters. The message gets the next `seq` and a random id.
- `inbox({limit})`: the caller's unread messages in `seq` order, at most 50 per call,
  with `more: true` when others remain. Reading marks them read and moves the cursor.
  Reading is the only acknowledgement.
- `roster()`: name, kind, project, status, last seen, unread count is not shown for
  others.
- `remove(name)`: deletes the agent and its unread messages.
- Caps per account: 200 agents, 20,000 stored messages (a send over the cap is refused
  with a plain message), 60 sends per agent per minute.
- Retention: a daily alarm deletes messages older than 90 days, in batches.
- Nothing logs a message body, a key or a token.

## MCP tools

`whoami`, `register`, `roster`, `send`, `inbox`, `remove`. Each handler takes the account
from the verified token, calls the account object, and returns either a result or a
refusal written for an agent to act on. Inputs are validated with zod at the tool and
again in `AccountStore`.

## Link socket

`GET /link` with `Upgrade: websocket` and a bearer token. The Worker verifies the token
exactly as for `/mcp` (this slice accepts the MCP audience; the PC-linking slice replaces
that with the device-flow credential) and forwards the upgrade to the account object,
which accepts it with the WebSocket Hibernation API.

- Per socket attachment (under 2 KB): `{agent, instance}` once bound.
- Client to server, JSON text frames, each under 4 KB:
  - `{"t":"bind","agent":..,"key":..,"after":<seq>}` binds the socket to an agent whose
    key matches, and asks for a wake covering unread messages newer than `after`.
  - `{"t":"ping"}` is answered by the automatic responder without waking the object.
- Server to client:
  - `{"t":"bound","agent":..,"unread":n}`
  - `{"t":"wake","unread":n,"latest":<seq>,"from":[names],"urgent":bool}` sent when a
    message arrives for the bound agent and after a bind that has unread mail. It carries
    no message text; the session reads its inbox through the remote tool.
  - `{"t":"replaced"}` then close, when the name was registered again elsewhere.
  - `{"t":"refused","why":..}` then close.
- At most 50 live sockets per account; an unbound socket is closed after 30 seconds.
- The local program repeats its own nudge on its existing schedule while `unread` stays
  above zero; the server does not time anything, so the object can hibernate.

## Staging and deploy

`wrangler.*.jsonc` gain the Durable Object binding and a `new_sqlite_classes` migration
tagged `v1`. Staging first. This is also the test of whether the staging-only Cloudflare
token covers Durable Object migrations.

## Tests

`AccountStore` against a real SQLite engine: names and reserved names, take-over, key
checks, send and inbox ordering and paging, caps, rate limit, remove, retention, and two
accounts never seeing each other's rows (separate stores). Socket protocol handled by a
pure function over `AccountStore` plus a fake socket set. Tool handlers over a fake
account stub.

## Peer review, folded in (2026-11-30)

Where this section and an earlier one disagree, this section wins.

- One read marker: `messages.read_at`. The `agents.cursor` column is dropped. Unread is
  `read_at IS NULL`, with a partial index on `(recipient, seq)`. `inbox` selects and marks
  in one transaction.
- Names are stored in the casing of first registration and always returned that way.
- `remove` deletes every message addressed to the agent, read or not. Mail it sent stays
  in its recipients' inboxes under its name.
- A send to a name that does not exist gets one fixed refusal, checked and inserted in
  one transaction.
- Body limit is 32,768 bytes of UTF-8, not characters.
- Retention: read messages are deleted 7 days after reading, unread ones after 90 days.
  Caps: 20,000 stored messages per account and 1,000 unread per recipient.
- Rate limit lives in a table `rates(agent, minute, count)`, pruned by the alarm.
- Ids are `crypto.randomUUID()`; `seq` stays AUTOINCREMENT so it is never reused.
- One alarm handler does everything timed: closes unbound sockets older than 30 seconds,
  sweeps retention in batches, and sets the next alarm. It is armed on first registration
  and on every socket accept.
- The schema check runs in the constructor under `blockConcurrencyWhile`.
- The Worker picks the account object from the verified account id and forwards only the
  upgrade, never the bearer token. Everything else is an RPC method.
- Sockets: one bind per socket; several sockets may bind one agent and all are woken;
  registering a name again sends `replaced` to every socket of the old instance. `bind`
  carries no `after`; the single `bound` reply carries `unread`, `latest` and `urgent`.
- `wake` carries `unread`, `latest` and `urgent` only, no sender names.
- Keepalive is the exact text `ping`, answered `pong` by the automatic responder. The
  local program sends it every 30 seconds.
- A frame that is not text, is over 4,096 characters or is not valid JSON closes the
  socket.
- Keys are compared in constant time, and a key is hashed even when the agent is unknown.
- `/link` is served only on a stage whose config sets `LINK` to `on` (staging only until
  PC linking exists), and an upgrade carrying an `Origin` header is refused.
- Tests run inside the real Workers runtime through `@cloudflare/vitest-plugin` (1.10.1
  supports vitest 5), not against Node's SQLite.

## Code review, folded in (2026-11-30)

- The stored-message count is a counter kept in `meta`, exact with inserts and deletes;
  nothing scans the whole table on a send.
- The sweep runs only when its own due time has passed, as two indexed deletes. An account
  with no agents and no messages stops setting alarms.
- The one alarm is always set from current state in a single step (`arm`), so a later
  caller cannot lose an earlier deadline.
- Only open sockets count toward the cap. A second bind racing the first is refused. A
  socket error closes the socket.
- A wrong key no longer tells the agent to "register first", which would have evicted the
  live holder of the name.
- Taking a name over keeps its kind, project and status unless given; an empty string
  clears project or status.
- The tools accept loose text and numbers so the store's plain-English refusals reach the
  agent.

Known and accepted for now: a message is marked read when the inbox call returns it, so a
lost reply loses that page of mail; and messages carry the sender's name only, so a name
registered again later appears as the sender of older mail. Both are inside one account.
