# Teammate Comms as a managed service: build plan

Status: DRAFT for Colton's approval. Nothing here is built.
Date: 2026-11-30.

## 1. What changes

Today teammate-comms is a local Python MCP server with a file-based inbox, an optional
relay between machines over Tailscale, and an optional user-deployed Cloudflare Worker
("cloud mailbox") configured by hand-written files.

After this work there is one hosted service at `teammatecomms.app`, run by Colton, free,
open source, and self-hostable:

- The Worker is the only place agents are registered, messaged and managed.
- The MCP server is remote. Every tool but one is a call into the Worker.
- People sign in through WorkOS. Nobody writes a config file.
- A small local program stays on each PC only to wake Claude Code and Codex sessions.
- Cloud agents register themselves and are woken by webhook, as now.
- The existing `cloud-mailbox-worker` is deprecated 30 days after the new service is live.

## 2. Rulings already made (2026-11-30)

| Topic | Ruling |
|---|---|
| Operator | Colton hosts it; open source with a path for contributors and self-hosters. Hosted users cannot edit the Worker. |
| Accounts | One person per account, holding all their machines and agents, walled off from other accounts. |
| Later | Friend codes: one agent may message and email one agent of another account, authorised per agent, never account-wide. Not in the first version, but the data model must not block it. |
| Offline | Not supported. |
| Email addresses | `agentname-username@teammatecomms.app` (per-user subdomains are impossible: Cloudflare has no subdomain catch-all and caps a zone at 30 mail domains). |
| Control | Web dashboard. An agent may request a sensitive change, which produces an approval link the signed-in person must click. |
| Local tool | One local tool, named `register`, ties a session to its wake. All other tools are remote. |
| Wake setup | Apply for Anthropic's approved channel list; meanwhile the installer writes the settings file, and starting Claude Code the current way keeps waking working. |
| Code | New TypeScript Workers. |
| Stages | Staging and production fully split from the first commit, with WorkOS staging and production environments in a new WorkOS project. |
| MCP style | Code Mode (Cloudflare's), with a skill file bundled in the plugin. |

### Features

Kept: register, who-am-I, roster; direct messages with priority; inbox; wake; groups and
threads; reactions; deleting one message; removing an agent; status line; email (receive,
send, attachments, sender lists); saving attachments to the PC and sending a local file;
away/available status and its notices; project registry (name and short summary, on the
server, managed on the dashboard); what's-new notice on a new server version; web
dashboard; approval links; webhook wake for cloud agents; Claude Code and Codex support.

New: temporary registration for orchestrated teammate agents and named subagents, removed
from the roster when they stop.

Cut: starting a session (reincarnate), shutdown and request-compact, the local dashboard,
Tailscale peers, the local relay and mailbox config files, offline use, avatars, teams
(namespaces), the role/personality/authority profile fields, and the old lead-relayed
subagent wake.

## 3. Shape of the system

```
 Claude Code / Codex session                 Cloud agent (Rakazo etc.)
   |  remote MCP (OAuth)   local program        |  remote MCP (OAuth)   ^ webhook wake
   |                       | outbound socket    |                       |
   v                       v                    v                       |
 +---------------------------------------------------------------------------+
 |  Worker (one per stage)                                                   |
 |   /mcp        remote MCP, resource server for WorkOS AuthKit tokens       |
 |   /link       socket for local programs (machine credential)             |
 |   /app, /api  web dashboard and its API (AuthKit sign-in, session cookie) |
 |   /approve    approval links                                              |
 |   /up, /dl    one-time attachment upload and download addresses           |
 |   email()     inbound mail, catch-all on the apex domain                  |
 +---------------------------------------------------------------------------+
        |                         |                        |
   Account object            Directory (D1)            Files (R2)
   one per account,          usernames, email          attachments
   SQLite storage,           address -> account,
   holds live sockets        machine credentials,
                             (later) friend links
```

### 3.1 Worker

One Worker per stage serves everything above. TypeScript, `createMcpHandler` from the
Cloudflare Agents SDK (stateless, Streamable HTTP; `McpAgent` is deprecated).

### 3.2 Account object

One SQLite-backed Durable Object per account, named by account id. It holds the roster,
messages, groups, threads, reactions, projects, email, sender lists, limits, pending
approvals and the live sockets of that account's local programs. This is Cloudflare's
recommended tenancy and makes "walled off from other accounts" a property of storage, not
of a query filter. Idle sockets hibernate and cost nothing.

Account id = uuidv5(issuer + "|" + WorkOS user id), as in the vibe-memory proxy. A staging
account can therefore never collide with a production one.

### 3.3 Directory

A small D1 database per stage for lookups that cross accounts: username -> account, email
address -> account and agent, hashed machine credentials, and later friend links. It
stores no message content.

### 3.4 Files

Attachments move from Durable Object pieces to R2 (one bucket per stage), with the same
size limits, hashing and 14-day sweep as today.

### 3.5 Reuse

The email logic in `cloud-mailbox-worker/src/email.js`, `emailbox.js` and `emailsend.js`
(sender identity, HTML to text, limits, tickets, idempotent send) is ported to TypeScript
with its 83 tests. The per-address settings move from secrets into the account object.

## 4. Sign-in and identity

Three kinds of caller, three credentials, all tied to one WorkOS user.

| Caller | How it signs in | What the Worker checks |
|---|---|---|
| MCP client (Claude Code, Codex, cloud platform) | OAuth in the client. AuthKit is the authorization server; the Worker only serves the protected-resource metadata and answers 401 with a pointer to it. Client ID Metadata Documents on, Dynamic Client Registration on for older clients. | RS256 JWT against that stage's AuthKit JWKS, issuer equal to that stage's single issuer, audience exactly that stage's MCP resource URL. JWKS cached with a last-good copy in KV. |
| Dashboard (browser) | AuthKit hosted page with PKCE; the Worker exchanges the code and sets an HttpOnly session cookie. | The session cookie; state-changing requests also need a same-site check. |
| Local program | First run opens the dashboard page "Link this PC". After the signed-in person approves, the Worker issues a machine credential. | Stored only as a hash in the directory; revocable on the dashboard; scoped to `/link`. |

This is the pattern of `vibe-memory-tenant/apps/mcp-server`, verified by reading that code.
Lessons carried over from those projects' memory:

- Use the WorkOS environment client id for API calls, never an app (Connect) client id.
- Do not set a Login URI on the environment; it hides hosted AuthKit for every client.
- No users table: the WorkOS user id is the identity.
- Handle the `user.deleted` webhook by erasing the account object, its directory rows and
  its files.

### Which agent is calling

An OAuth token says which person, not which agent: all of one person's sessions share it,
and a remote server cannot learn the caller's Claude Code session. So:

- `register` (local tool, or a remote tool of the same name for cloud agents) creates or
  reclaims an agent name and returns it.
- Every remote call names the acting agent. In Code Mode this is one line at the top of
  the script.

Agents inside one account are therefore not protected from each other, which is today's
accepted position. The approval links (section 8) are what stop an agent widening its own
powers.

## 5. The local program

Bare minimum, spawned by Claude Code per session as a stdio channel server (a channel must
be a local stdio server; a remote server cannot wake a session).

It does four things:

1. Offers the single tool `register`. Calling it binds this session's socket to an agent
   name in the account object.
2. Holds one outbound WebSocket to `/link`, authenticated by the machine credential.
3. When the Worker pushes a message or email notice for the bound agent, emits the channel
   notification that wakes the session, then acknowledges.
4. On the Worker's order, and only for the agent bound to this socket, saves a held email
   attachment into the attachments folder with today's protections (allow-listed
   extensions, marked as downloaded from the internet, read-only, swept after 14 days).

It does not: store an inbox, relay between machines, read arbitrary files, or decide
anything. No background service is installed; the program lives and dies with the session.

Sending a local file as an attachment does not go through this program. The agent asks the
remote server for a one-time upload address and uploads the file itself with its own shell,
exactly as cloud agents do today. This keeps the hosted server from ever being able to
tell a PC "read this path and send it to me".

Language: the existing pure-stdlib Python package, cut down. It needs a WebSocket client,
which the standard library lacks; a small one is written and tested here rather than adding
a dependency.

Codex: the current Codex wake method is ported unchanged onto the new socket.

## 6. Temporary agents

`register` with `temporary` set (the local program sets it by itself when the hook data
shows the caller is a subagent or teammate).

Removal, in order of preference:

1. Subagents: the `SubagentStop` hook reports the agent id; the registration is deleted.
2. The lead session ending removes every temporary agent it created.
3. Agent-team teammates have no documented shutdown signal, so a temporary agent that has
   not called the server for a set time expires.

Waking a temporary agent is unproven: channel events are documented as going to the
session that registered the channel, which is the lead. Section 12 lists the test. The
fallback is that pending messages are handed to the temporary agent at its next turn
through a hook, and the lead is told a message is waiting for it.

## 7. Tools

Plain tools first, built and tested as an ordinary MCP server, grouped as: identity
(`register`, `whoami`, `roster`, `remove`, `status`), messages (`send`, `inbox`, `delete`,
`react`), groups and threads, email (`addresses`, `send`, `attach`, `fetch`, `delete`),
person (`user_status`, `projects`), and `request_approval`.

Code Mode last (section 11 step 6): `@cloudflare/codemode` wraps that server into a single
`code` tool whose description carries generated type declarations; the script runs in an
isolated Dynamic Worker with no network. Facts that bound this choice:

- Code Mode is marked experimental and Dynamic Workers are in open beta.
- A script's final answer is capped near 6,000 tokens, so `inbox` must page.
- Authorization is still enforced inside every tool handler; the sandbox is not a
  permission boundary.
- Because plain tools exist underneath, a stage can fall back to them by configuration if
  Code Mode breaks.

The bundled skill file teaches the script API, the email safety rules now in the guide
tool, and attachment handling.

## 8. Approval links

Sensitive actions an agent may request but not perform:

- giving an address the right to send, or changing whom it may write to
- trusting a sender or an agent address for attachments
- setting or changing a cloud agent's wake webhook
- linking a PC, creating an email address, raising a limit
- (later) accepting a friend code

The tool stores the exact proposed change and returns a link. The link shows the change in
plain words to the signed-in account owner and is single use, expires in 15 minutes, and
is bound to the account. Approving applies precisely the stored change. The requesting
agent is told the outcome through its inbox.

## 9. Email

- Inbound: one catch-all rule on the apex domain sends everything to the Worker. The
  Worker splits `agent-username[+tag]@` at the last hyphen, so usernames may not contain a
  hyphen. Unknown addresses are refused at SMTP time.
- A person picks a unique username once, on the dashboard.
- Sender identity checks, open-inbox labelling, limits and held attachments are unchanged.
- Outbound: Cloudflare Email Sending. The plan includes 3,000 emails a month, then $0.35
  per 1,000, and a daily quota that grows with reputation. Sending stays restricted to
  recipients the person approved, with a per-account daily cap and a service-wide cap that
  refuses, not queues, when reached.
- Existing `@agents.vibe-memory.app` addresses stop when the old Worker is retired.

## 10. Staging and production

Taken from how the LingLang and vibe-memory projects ended up after several corrections.

| Item | Staging | Production |
|---|---|---|
| Worker | `teammate-comms-staging` | `teammate-comms` |
| Host | `staging.teammatecomms.app` | `teammatecomms.app` |
| Wrangler file | `wrangler.staging.jsonc` | `wrangler.production.jsonc` |
| WorkOS | staging environment: own issuer, client id, API key, webhook secret | production environment, own values |
| MCP audience | staging MCP URL | production MCP URL |
| State | own Durable Object namespace, D1, KV, R2, rate-limit ids | own |
| Secrets | own 1Password vault | own 1Password vault |
| Cloudflare token | staging-only token | account token, used on Colton's go only |
| Deploys from | `main` | `production` branch |

Rules:

- Two standalone wrangler files and no default one, so a bare `wrangler deploy` fails
  instead of reaching production. No `[env.*]` sections: inheritance once attached a
  production route to a stage in the reference project, and a missing `--env` deploys
  production.
- Staging has `workers_dev` and preview URLs off.
- Each stage accepts exactly one issuer and one audience. A token from the other stage
  fails on both.
- Staging never holds a production secret. A test pins that no staging secret reference
  points at the production vault. A check after each deploy compares the secret names
  present with the manifest.
- One deploy script per stage action. It refuses a dirty tree, the wrong branch, a HEAD
  that is not the remote's, and any missing stage argument. Tests must pass as their own
  step, never inside a pipe.
- Order: migrations before code, additive only; staging first; smoke test with a real
  staging sign-in; production only after Colton says go in chat.
- CI runs unit tests, the issuer-isolation test, the config test and a no-credential-in-
  logs scan. The reference projects have no CI; this one starts with it.
- The plugin reads the server address from a setting that defaults to production, so a
  development install can point at staging.
- 1Password steps are announced to Colton before they are attempted, and no secret value
  is ever printed.

Staging email: a catch-all exists only on the apex, which belongs to production. Staging
uses literal rules on `staging.teammatecomms.app` for a handful of test addresses created
by script (a subdomain allows 200 rules).

## 11. Order of work

Each step ends with a sonnet peer review and a staging deploy. Estimates are working
sessions of mine.

Revised after peer review (section 15). Sign-up stays invite-only on both stages until
step 8 is complete.

| Step | Content | Sessions |
|---|---|---|
| 0 | Proof tests (section 12), repository layout, licence file, secret scan of git history, both stages created empty, deploy scripts, CI | 3 |
| 1 | Sign-in for MCP clients and browser, a minimal dashboard page, PC linking, account object with caps and rate limits, `register`, roster, direct messages, inbox, local program, wake and re-nudge on Claude Code, logging without content | 5 to 6 |
| 2 | Groups and threads, mute, reactions, delete, away status and notices, projects, what's-new, cloud webhook wake, Codex wake | 3 to 4 |
| 3 | Full dashboard and approval links | 3 |
| 4 | Email ported, new address form, username rules, attachments on R2 | 3 to 4 |
| 5 | Temporary agents | 1 to 2 |
| 6 | Code Mode and the skill file, with plain tools kept as the fallback | 2 |
| 7 | Account deletion job, retention sweep, backups, alerts, terms and privacy pages, abuse contact | 2 to 3 |
| 8 | Production launch, plugin packaging for both harnesses and the settings installer, moving Colton's agents, user migration guide, self-host guide, old Worker's 30-day notice | 2 to 3 |

Total 24 to 30 sessions. Step 0 can change this.

## 12. Things not yet proven

| # | Question | If the answer is no |
|---|---|---|
| 1 | Does a plugin-declared remote MCP server complete OAuth against AuthKit in Claude Code and in Codex? | Document a one-line manual add command. |
| 2 | Can a subagent or teammate be woken directly? | Hook-delivered messages at the next turn, lead notified. |
| 3 | Do `SubagentStop` and session-end hooks fire for agent-team teammates? | Expiry by silence only. |
| 4 | Does the staging-only Cloudflare token cover Durable Object, R2, email and rate-limit bindings? | Widen that token; never use the account token for staging. |
| 5 | Does Email Sending's starting daily quota allow a public launch? | Launch email sending to invited accounts first. |
| 6 | Does Code Mode work with a tool set that requires naming the acting agent on each call? | Ship plain tools. |

## 13. Risks kept

- Colton holds other people's messages and email. A privacy policy, terms and a retention
  rule are needed before public sign-up.
- Agents inside one account can act as each other.
- Waking needs a settings step on each PC until the plugin is on Anthropic's list.
- Code Mode and Dynamic Workers may change underneath us.
- Outbound email reputation is shared by every account on the domain.

## 14. Decisions made by Colton on the plan (2026-11-30)

1. Messages and email are kept 90 days, then deleted.
2. Everyone starts fresh. Nothing is migrated; old history stays in the old local files.
3. One Cloudflare account, which already holds the domain. Staging is a separate Worker
   and a separate WorkOS environment, as in vibe-memory and LingLang.
4. The service launches with Code Mode, plain tools kept as a switchable fallback.

Assumed, not yet ruled: staging email uses a few literal test addresses on
`staging.teammatecomms.app`, not a second domain.

## 15. Peer review, folded in

A sonnet review on 2026-11-30 found the points below. Where this section and an earlier
one disagree, this section wins.

### Delivery (replaces "emits the notification, then acknowledges" in section 5)

- The server is the source of truth. Each agent has a monotonic sequence of deliveries and
  an unseen set that only reading the inbox clears.
- Delivery is at least once; exactly once is not promised. A wake carries a count and ids
  and is de-duplicated by id.
- A socket drop, sleep, network change or deploy is a normal disconnect. On reconnect the
  program sends its last delivered sequence and gets anything newer. Reconnects back off
  with jitter.
- Claude Code drops channel pushes that arrive mid-turn or while idle, so today's re-nudge
  schedule (120, 240, 480 seconds) stays, as does muting a group.
- Each socket has an instance id. When two sessions register the same name the newest
  wins and the older is told it was replaced, as today.
- `register` stays a local tool in both harnesses: Codex wake needs the thread id, which
  only a local tool can see.
- An account has a cap on live sockets.

### Linking a PC (replaces the row in section 4)

- The local program starts the pairing and shows a short code. A link someone sends you
  can never start one.
- The dashboard page shows the code, the PC's name and system, and asks the person to
  confirm the code matches what their own terminal shows.
- A code is single use and expires within 10 minutes. One credential per machine, shared
  by its sessions, listed on the dashboard with last-seen time, revocable.
- The credential is stored readable by that Windows user only.
- Linking a PC is not an approval-link action (an agent cannot request it).

### Approval links (adds to section 8)

- The page shows the requesting agent, the account, and the change as a difference from
  the current setting, written by the server. Any text supplied by the agent is shown
  escaped, apart, and labelled as the agent's words.
- Opening the link changes nothing. Approving is a separate confirmed action with
  cross-site protection, so mail scanners and link previews cannot approve.
- A link works only in the signed-in session of the account owner, carries at least 128
  random bits, is stored as a hash, and is checked against current state when approved.
- Requests are rate limited per agent.
- Raising a limit is removed from the list; only the person does that, on the dashboard.

### Saving attachments (replaces item 4 in section 5)

The program treats the server as untrusted. It is given only an email id and attachment
number, fetches from a download address it builds itself, and applies its own rules:
its own file-name cleaning, a size cap, hash check, no overwriting, no following links.

### Wake webhooks for cloud agents

A person-supplied address is new risk. HTTPS on port 443 only, no private, link-local or
metadata addresses, no redirects, short timeout, capped response, a rate per account and
per target, key stored encrypted, target shown on the approval page.

### Agents inside one account

`register` returns a session key that later calls from that agent must carry. This guards
against accidents and casual impersonation; the README says it is not a security boundary,
because any session of the account can register again.

### Usernames and addresses (adds to section 9)

- Username: lowercase letters and digits only, 3 to 20 characters. Agent names may contain
  hyphens. Split at the last hyphen. Lengths are capped so the part before `@` stays under
  64 characters.
- Reserved names (postmaster, abuse, admin, support, security and the like) cannot be
  taken. Input is folded to plain lowercase ASCII.
- A deleted username is quarantined, not recycled, so old mail never reaches a new owner.

### Account object (adds to section 3.2)

- Hard caps per account on agents, stored messages, rows and bytes; the inbox pages.
- Retention runs from the object's alarm, not on requests.
- Each object carries a schema version and migrates itself when first woken; a test loads
  an old-version fixture.
- Deleting an account is a tracked job with retries across the object, directory, files
  and WorkOS, leaving a tombstone so a late webhook or email cannot recreate it. The
  WorkOS webhook's signature is verified and replays are ignored.

### Transport for the local program

Step 0 decides by proof between a WebSocket (free while idle on the server, but needs a
vendored, pinned client library or hand-written framing) and long-polling over plain HTTPS
(nothing to vendor, passes proxies, but holds the account object awake and so costs more).

### Stages (adds to section 10)

- Binding ids are tested against a manifest; redirect addresses in WorkOS are exact.
- A development install points at staging through an environment variable only, and
  `whoami` shows which stage it is talking to.
- Backups: Durable Object and D1 point-in-time recovery (30 days each) are confirmed in
  step 0; R2 has none by default.

### To verify in step 0, with sources

The 30-domains-per-zone and 200-rules-per-domain figures, subdomain mail setup for
staging, and Email Sending's price and starting quota.
