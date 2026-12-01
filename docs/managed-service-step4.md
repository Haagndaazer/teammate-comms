# Managed service, step 4: email for agents

Design for peer review before building. The behaviour to keep is specified in
`managed-service-email-spec.md` (a full description of the old `cloud-mailbox-worker`).
This document says only what changes and where each part now lives. Read both.

## 1. What stays exactly as it was

All rules of the old Worker's `email.js` are kept without change: address parsing, the
sender identity rule (first `Authentication-Results` header from `mx.cloudflare.net`,
DMARC pass or an aligned DKIM pass, never SPF alone, parser agreement), sender-list
matching, automatic-mail detection, HTML to text, line cleaning, the hourly rate limits,
the waiting limits with headroom for listed senders, duplicate detection by Message-ID,
body and subject limits, attachment limits and budgets, the texts shown to agents, and
the outbound rules (owned address, allowed recipients only, daily caps, idempotent
`request_id`, one-time upload tickets bound to size and SHA-256).

To keep them identical, `email.js` is copied into the service as a module with its
existing tests (run under the same test runner), rather than rewritten. Only
`parseEmailConfig` (secrets-based configuration) and the machine and bot owner forms are
dropped from it.

## 2. What changes

| Old | New |
|---|---|
| Addresses configured in Worker secrets by the person who deployed the Worker | Addresses and their lists stored in the account object, managed on the dashboard, with agents able to request changes through approval links |
| Address `anything@a-domain-you-own` | `agent-username@teammatecomms.app`, split at the last hyphen; one catch-all route on the apex domain |
| Owner is `Name@machine` or a cloud bot | Owner is an agent name in the account |
| Mail for a PC agent queued for the PC's relay; cloud bots got mail in their inbox without attachments | Mail is delivered into the owning agent's inbox as an item of kind `email` from `comms-email`, and wakes it like any message |
| Attachments held in Durable Object key-value pieces, pulled by the PC relay | Held in the account object's SQLite as pieces; fetched by a one-time download address |
| The PC relay saved files with protections | A plugin hook saves them with the same protections (section 6) |
| Outbound queued by the PC relay | The `email_send` tool sends directly; local files are uploaded by the agent to a one-time upload address, as cloud agents already did |

## 3. Usernames and the directory

Inbound mail arrives with only a recipient address, so the service must map a username
to an account without knowing the account.

- A new small Durable Object class, `Directory`, with one instance per stage, holds
  `usernames(username PRIMARY KEY, account, claimed)`. It stores nothing else.
- A person claims one username on the dashboard: 3 to 30 characters, lower-case letters
  and digits only (no hyphen, because the address is split at the last hyphen; no dot),
  not on a reserved list (the reserved mailbox names of the old Worker plus service
  words such as `admin`, `support`, `teammate`, `comms`). First claim wins. A username
  cannot be changed or released by the person in this step; account deletion (step 7)
  releases it after a 90-day hold so a new owner cannot receive the old owner's mail.
- The plan named a D1 database for this. A single-instance Durable Object is used
  instead because the staging Cloudflare token can create it without new permissions,
  it needs no second query language or migration tool, and the lookup is one keyed read.
  It is hidden behind `directory.ts`, so it can move to D1 if lookup volume ever needs it.
- Claiming is rate limited per account and the claim call comes only from the dashboard
  session path, never from an MCP tool.

## 4. Addresses and their settings

An address exists when the person creates it on the dashboard: they pick one of their
agents. The address is `<agent name lower-cased>-<username>@teammatecomms.app`. Agent
names may contain hyphens and underscores; the local part is restricted to what the old
`LOCAL_RE` allows, so an agent whose name has an underscore gets it mapped to a hyphen,
and the dashboard shows the resulting address before it is created. Two agents whose
names collide after mapping cannot both have an address. At most 50 addresses per
account, as before.

Per-address settings, same meaning and limits as the old configuration:
`senders`, `attachments_from`, `agents_from`, `send_to`, `send_per_day`, `attachment_mb`.
`agents_from` and internal delivery now mean other addresses of the same account.

Stored in the account object: `addresses(address PRIMARY KEY, agent, born, settings JSON,
created)`. Removing an agent removes its addresses and held mail. Re-registering a name
does not inherit an address (bound to the registration, as elsewhere).

Who may change them:
- The person, on the dashboard: everything.
- An agent, through `request_approval`: `email_address` (create an address for itself),
  `email_senders` (add a sender to a list), `email_send_to` (add a recipient it may write
  to), `email_attachments_from` (trust a sender for attachments). Each shows the exact
  values on the approve page. No tool changes settings directly.

## 5. Inbound path

`email(message, env)` in the Worker:

1. Recipient must be `local@<this stage's mail domain>`; split plus-tag as before; split
   the base at the last hyphen into agent part and username. Unknown username: reject
   `no such address`.
2. Size check, then parse with PostalMime, exactly as before.
3. Call the account object's `receiveEmail` with the same fields the old `receive` took.
   It runs the unchanged decision sequence (identity, lists, limits, duplicate, body,
   subject, attachments) against that address's stored settings.
4. Reject and retry outcomes map to `setReject` and a thrown error, as before.

Stored: one `posts` row of kind `email` (sender `comms-email`, body = the text block the
old `emailText` produced, `ref` = the email id) with one delivery to the owning agent, so
unread counts, the wake, the inbox, sweeping and caps all work as for any message. The
structured fields (from, to, subject, listed, flags, attachment metadata) are kept in
`emails(id PRIMARY KEY, address, post, meta JSON, at)` for the dashboard and for
attachment fetches. Counters per address as before (`delivered`, `refused` by reason,
`dropped`, `sent`).

An agent that is hosted (`kind: cloud`) receives no attachments, as before.

## 6. Attachments to a PC

Held files live in `files(id, n, piece, bytes BLOB)` with metadata in the `emails` row,
512 KiB pieces, same count, size and budget limits, same 14-day sweep.

Fetching is asked for by the agent, with the user's approval for that email as the skill
requires (unchanged rule), or happens without asking for senders on `attachments_from`:

- Tool `email_attachments {agent, key, action: "fetch" | "delete", id}`. `fetch` returns
  one-time download addresses: `GET /dl/<ticket>` for each file, valid 15 minutes, single
  use, bound to that file. The ticket is the credential, as with uploads before.
- The plugin registers a PostToolUse hook on that tool. For `fetch`, the hook downloads
  each file itself and saves it under the plugin's data folder,
  `attachments/<agent>/<email id>/<name>`, applying every protection the old relay
  applied: the same file-name cleaning, the extension allow-list with `.blocked` for
  anything else, device-name guarding, the path-length and no-link checks, write to
  `.partial` then verify size and SHA-256 then rename, mark-of-the-web on Windows,
  read-only, and a 14-day sweep run by the session-start hook. It then replaces the tool
  reply the agent sees with the saved paths and the old `KEEP_NOTE`. The agent never
  handles the download addresses or the bytes. That code is the old `agentmail.py`
  functions, moved into the plugin's hook package with their tests.
- For trusted senders the email item says files are ready to fetch; the agent still
  calls `fetch` (one call, no user question needed), which keeps one code path.
- A hosted agent has no plugin: `fetch` is refused for `kind: cloud`, as before.

## 7. Outbound path

Tools, replacing the old `teammate_email` actions:

- `email_addresses {agent, key}`: your addresses, who may write to them, whom you may
  write to, sends left today, counters, and whether an address is full.
- `email_attach {agent, key, from, name, size, sha256}`: returns a one-time
  `upload_address` (`PUT /up/<ticket>`) and the exact command to run. Unchanged flow and
  limits; the agent uploads the file with its own shell, so the service never asks a PC
  to read a path.
- `email_send {agent, key, from, to, subject, body, attachments?, request_id?}`:
  unchanged rules and result shape. Internal recipients (another address of the same
  account) are delivered through the inbound sequence; outside recipients go through
  the Cloudflare Email Sending binding. If the stage has no sending binding the reply
  says sending outside the account is not set up.

Caps: per address `send_per_day` (default 20, max 200), per account 200 a day (was "per
mailbox"), and a new service-wide daily cap held in the directory object that refuses,
not queues, when reached (plan section 9).

## 8. Dashboard additions

Username claim; address list with counters and "full" state; create and delete an
address; edit the four lists and the two numbers with the old validation and the
public-domain warning; pending email approvals; the last 20 emails per address as
headers only (from, subject, time, listed or not, attachment count). Bodies are not
shown on the dashboard in this step.

## 9. Cloudflare setup this needs (Colton)

- Email Routing enabled on `teammatecomms.app` with a catch-all rule to the production
  Worker, at launch. For staging: Email Routing on the `staging.teammatecomms.app`
  subdomain with a catch-all or literal rules to the staging Worker.
- Email Sending enabled for the domain, and the `send_email` binding added to the
  wrangler files once it is; until then outbound to outside recipients is refused with a
  clear message and everything else works.
- The staging Cloudflare token needs permission to deploy a Worker with an email
  handler (it already deploys the Worker; routing rules are set in the dashboard).

Everything except receiving real mail and sending outside the account can be built and
tested without these.

## 10. Tests

The old Worker's email tests are carried over for the copied rules. New tests: address
form and splitting (hyphens in agent names, plus tags, unknown username, mapping
collisions); username claim rules and races; settings validation and each approval kind
applied exactly; the full inbound sequence through the account object into an inbox item
and a wake; rate, full and duplicate outcomes; attachments held, budgets, tickets
(single use, expiry, wrong file), sweep; upload tickets; internal send end to end;
outside send through a fake binding, with undo on failure; idempotent `request_id`;
caps; hosted agents; removing an agent; the plugin hook's file protections on Windows.

## 12. Changes after peer review

The review (sonnet, 2026-11-30) changed these. Where this section and the text above
disagree, this section wins.

Fetching attachments
- The old rule "fetch only when the user approved it for that email" was enforced only by
  the skill. It is now enforced by the service. `email_attachments fetch` returns download
  tickets only when the sender is on `attachments_from`, or an approval of a new kind
  `email_fetch`, bound to that email id, was approved. Otherwise it returns an approval
  link for the agent to give its user.
- The plugin hook saves files only when all of this holds, taken from structured fields
  of the reply and never from free text: the tool is the plugin's own comms tool; the
  reply's agent is this session's registered agent; every download address has the
  configured service origin, https and a `/dl/` path; the manifest carries the email id
  and a `trusted` or `approved` flag. Redirects are not followed. Name, size and SHA-256
  come from the manifest; the hook cleans the name again, applies the extension
  allow-list, and enforces the size while streaming, with a total cap per fetch.
- Download tickets are bound to agent, email id, file number and SHA-256, live 5 minutes,
  work once, and are served as `application/octet-stream` with `Content-Disposition:
  attachment` and `nosniff`. Ticket addresses are never logged.

Limits when email arrives as an inbox item
- Waiting email is counted per address (unread `email` deliveries for that address), not
  by the agent's total unread: 200 waiting means retry "full"; 150 waiting from unlisted
  senders means retry "full" for unlisted mail, keeping 50 places for listed senders.
- An agent holds at most 300 unread emails in total across its addresses (replacing the
  old 5,000 per cloud agent), well under its 1,000 unread cap, and email may use at most
  a quarter of the account's post and delivery caps, so outside senders cannot lock out
  messaging between agents.
- Hourly rates unchanged (60 listed, 30 unlisted, 10 per unlisted sender).
- Mail from a sender that is not on a list is delivered quiet: it is in the inbox but
  does not wake the agent. Listed senders wake it.
- Duplicate detection keeps its hash table, pruned by age. Mail for a removed agent is
  rejected. Unknown recipients are rejected before the message is parsed and are not
  counted anywhere.

Usernames and the directory
- Usernames: lower-case letters and digits, no hyphen, enforced in the claim and by a
  table check; the local part of every address is unique.
- A released username is not given to a different account for at least 12 months, and
  the claim reply does not reveal that a name was recently released.
- The Worker keeps a 60 second memory of usernames that do not exist, so a flood to
  unknown addresses does not reach the directory object. The service-wide send cap lives
  in its own object, not the directory.

Storage
- Raw message size is capped at 15 MiB in this version (was 22 MiB), because parsing a
  large message inside the Worker approaches its memory limit.
- Held attachment bytes are budgeted per account: 500 MiB in total, 20 MiB from unlisted
  senders. Pieces are deleted with their email row by the sweep.

Outbound
- The sending agent is taken only from the authenticated call, never from a body field.
- Carriage returns and line feeds are refused in every header-bound field.
- The service-wide daily cap is a breaker with a share per account (at most 10% of it).
- Uploaded bytes are deleted after a send and abandoned uploads are swept.

Approvals
- Five kinds: `email_address`, `email_senders`, `email_send_to`,
  `email_attachments_from`, `email_fetch`. At most 5 pending email approvals per agent.
- The approve page shows the agent, the exact new entry, the resulting list, and for an
  address the full resulting address. A `@domain` entry is labelled as everyone at that
  domain; a public mail provider gets the old warning; `email_attachments_from` says
  that files from that sender will be saved to the computer without asking. Text
  supplied by a sender (subject, file name) is never shown on an approve page.

Decided where the old code disagreed with itself
- Wording follows the Python texts ("your user"), and internal mail carries the "Sent
  through the mailbox by" line for every agent.
- One attachment limit: 10 MB by default, raised per sender by `attachment_mb` up to
  15 MB for outside senders and 20 MB between agents of the account; an unlisted sender
  is always capped at 10 MB.

Cut from this version: the dashboard's list of recent emails. Outside sending stays
refused with a clear message until the sending binding exists.

Open risk for Colton: Email Routing for the staging subdomain may need its own MX
records and enablement; if a subdomain cannot have a catch-all, staging needs a separate
test domain.

## 11. Questions for the reviewer

1. Is delivering email as an inbox item of kind `email` (one post, one delivery) sound,
   or does it break any rule of the old design, such as the separate waiting limits per
   address and the headroom for listed senders?
2. Username in the address: any way to receive or intercept another account's mail
   through the last-hyphen split, mapped agent names, plus tags or case?
3. One-time download addresses with the ticket as the only credential: acceptable for
   attachment bytes, given 15 minutes and single use? What else should bind them?
4. A plugin hook that downloads files to the PC after a tool call: does that keep the
   old guarantee that a file from outside lands on the machine only when the user
   approved it or trusted the sender? Where could an agent or a sender abuse it?
5. Directory as a single-instance Durable Object instead of D1: any failure mode that
   makes this a bad trade?
