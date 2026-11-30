# Managed service, step 1b: connection tickets and the local wake program

Status: DESIGN for peer review. Parents: `docs/managed-service-plan.md` and
`docs/managed-service-step1.md`. Ruling by Colton on 2026-11-30: the local program proves
its account with a connection ticket handed over by the agent, not by linking each PC in a
browser. This replaces "Linking a PC" in the plan and the `bind` frame of step 1.

## Flow

1. The agent calls the remote `register` tool. The reply now also carries `link_ticket`.
2. The agent calls the local program's only tool, `register`, with that ticket (and, on
   Codex, its thread id).
3. The local program opens a WebSocket to `/link` with the ticket as its bearer token. The
   socket arrives already bound to that agent. There is no bind frame.
4. The server sends `state` frames; the local program wakes the session when unread mail
   appears and repeats the nudge on the existing schedule until the mail is read.

## Ticket

`tcl1.<payload>.<signature>`, both parts base64url.

- Payload: JSON `{"a": accountId, "n": agentName, "i": instance, "e": expirySeconds}`.
- Signature: HMAC-SHA-256 over `tcl1.<payload>` with the stage's `LINK_KEY`, a Worker
  secret of at least 32 random bytes, different on each stage and stored nowhere else. It
  can be replaced at any time; doing so only makes local programs register again.
- The Worker verifies signature and expiry before it touches any account object, so an
  unsigned request can never create or wake one.
- The account object then checks that the agent still exists and that `i` is its current
  instance. Registering the name again, or removing it, therefore kills older tickets.
- Lifetime 30 days. The ticket is held in the local program's memory only.
- What a stolen ticket allows: opening a wake connection for that one agent, which carries
  an unread count, the latest sequence number and an urgent flag. It cannot read, send or
  register.
- Without `LINK_KEY` the stage issues no ticket and `/link` answers 503.

`/link` no longer accepts the sign-in token of `/mcp`; the ticket is the only way in. The
`LINK` on/off switch per stage stays, and a request carrying an `Origin` header is still
refused.

## Socket protocol (replaces step 1's)

- Server to client: `{"t":"state","agent":..,"unread":n,"latest":seq,"urgent":bool}` on
  connect, when mail arrives for the agent, and when the agent reads its inbox.
  `{"t":"replaced"}` then close when the name is registered again; `{"t":"refused",..}`
  then close when the agent is removed.
- Client to server: only the keepalive text `ping`, answered `pong` without waking the
  object. Any other frame closes the socket.
- No unbound sockets exist, so the 30-second rule and its alarm work are removed. The cap
  of 50 open sockets per account stays.

## Local program

A new, separate, pure-standard-library Python package, `local/teammate_link`, about four
small modules. The current `src/teammate_comms` package is left untouched until cutover.

- `server.py`: the stdio JSON-RPC loop lifted from today's server (initialize with the
  `claude/channel` capability, tools/list, tools/call, one stdout lock).
- One tool, `register`:
  - `ticket` (required), `harness_session` (Codex thread id, required on Codex).
  - Starts or restarts the link for this session and returns the first `state`, or a plain
    refusal ("the ticket was not accepted; call the remote register tool again").
- `link.py`: a minimal WebSocket client over `ssl` and `socket`: the opening handshake
  with certificate verification, masked text frames out, text frames in, ping, pong and
  close control frames, a 64 KB frame cap, no extensions. It reconnects with jittered
  backoff (1 s doubling to 60 s), sends `ping` every 30 seconds, and treats 90 seconds of
  silence as a dead connection. A 401 or 403 on connect stops retrying and surfaces as a
  one-time wake telling the agent to register again.
- `wake.py`: lifted from today's `channel.py`: `ChannelWaker`, `CodexQueueWaker`, the
  harness table, and `compute_reemit` with its 120/240/480 second schedule.
- Wake rule: emit a channel notification when `unread > 0` and `latest` is higher than
  the last one woken for. Re-nudge while `unread > 0`. A `state` with `unread` 0 clears it.
- Wake text: "N unread message(s) on Teammate Comms for <agent>. Read them with the inbox
  tool." plus "Urgent." when flagged. It names no sender, since the socket carries none.
- Server address: `TEAMMATE_COMMS_URL`, default `https://teammatecomms.app`. The agent
  cannot supply it. Only `https` is accepted, except `http://127.0.0.1` for tests.
- It writes nothing to disk and keeps no state between runs.

## Tests

- Worker: ticket signing and every refusal (bad signature, other stage's key, expired,
  malformed, missing key), the already-bound socket, `state` on connect, on send and on
  inbox read, old ticket refused after re-register and after remove.
- Local program: the WebSocket client against an in-process test server (handshake,
  fragmented frame, ping, close, oversized frame, reconnect, refused upgrade), the wake
  rule and re-nudge as pure functions, and the JSON-RPC loop end to end over pipes.
- Live on staging: a script that registers through the remote tool is not possible without
  a signed-in client, so the live proof is: Colton's session registers, passes the ticket
  to a locally started program, and a second agent's message wakes it.

## Peer review, folded in (2026-11-30)

Where this section and an earlier one disagree, this section wins.

- The signature covers the exact text `tcl1.<payload>` as received and is checked with the
  platform's constant-time verify. The payload is parsed only after the signature passes.
  It also carries a version and the stage name: `{"v":1,"s":stage,"a":..,"n":..,"i":..,"e":..}`.
- Lifetime is 7 days, not 30. The ticket passes through the agent's context, so it is in
  the session transcript; "held in memory only" was an overstatement.
- A missing or short `LINK_KEY` (under 43 characters) turns only waking off: `/link`
  answers 503 and `register` returns no ticket. `/mcp` keeps working.
- `LINK_KEY_PREVIOUS` is also accepted, so a key can be replaced without dropping every
  live program at once.
- The ticket travels only in the `Authorization` header, never in a URL.
- The Worker passes the verified agent and instance to the account object in headers it
  sets itself on a fresh internal request.
- At most 3 sockets per agent; a fourth replaces the oldest. 50 per account stays.
- `state` goes to every socket of the agent in the same step as the insert or the read.
- `roster` and `inbox` replies carry `wake_linked`, so an agent that never called the
  local `register` can see that it will not be woken.
- Local program, to build next: do not wake for mail the first `state` already reports;
  retry a Codex wake that was dropped because one was in flight; stop reconnecting after
  `replaced`; a second local `register` restarts the link; proxies are not supported in
  the first version and this is stated in the README.
