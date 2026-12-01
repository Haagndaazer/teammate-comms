# Managed service, step 2: groups, threads, reactions, delete, away status, projects, what's new

Design for peer review before building. Builds on `managed-service-plan.md` and step 1
(`service/src/account-store.ts`, `account.ts`, `tools.ts`). One SQLite Durable Object per
account; agents inside an account are not protected from each other (accepted position);
every tool call except `register` and `whoami` carries `agent` and `key`.

## 1. Storage change (schema version 3)

Today one row in `messages` is one delivery of one direct message. A group post reaches
many agents, and reactions and deletion must act on "the message" once, so content and
delivery are separated:

```
posts(n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL,
      sender TEXT NOT NULL, grp TEXT COLLATE NOCASE, thread TEXT, reply_to TEXT,
      priority TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0)
deliveries(seq INTEGER PRIMARY KEY AUTOINCREMENT, post INTEGER NOT NULL,
      recipient TEXT NOT NULL COLLATE NOCASE, read_at INTEGER)
groups(name TEXT PRIMARY KEY COLLATE NOCASE, creator TEXT NOT NULL, topic TEXT,
      created INTEGER NOT NULL)
members(grp TEXT NOT NULL COLLATE NOCASE, agent TEXT NOT NULL COLLATE NOCASE,
      muted INTEGER NOT NULL DEFAULT 0, joined INTEGER NOT NULL, PRIMARY KEY(grp, agent))
reactions(post INTEGER NOT NULL, agent TEXT NOT NULL COLLATE NOCASE, emoji TEXT NOT NULL,
      at INTEGER NOT NULL, PRIMARY KEY(post, agent, emoji))
projects(name TEXT PRIMARY KEY COLLATE NOCASE, summary TEXT, updated INTEGER NOT NULL)
```

- `kind`: `message`, `reaction` (a notice to a message's author) or `notice` (from the
  service, for away status).
- Migration copies every `messages` row into one `posts` row and one `deliveries` row,
  keeping `seq`, then drops `messages`. Additive otherwise. Staging holds only test data.
- Indexes: deliveries unread by recipient and seq; deliveries by post; deliveries by
  read_at; posts by at; posts by grp and n; posts by thread.
- The stored counter `messages_total` counts deliveries (it is what the 20,000 cap and
  the sweep bound). A post with no deliveries left and older than the read-keep period is
  swept with its reactions, except group posts, which are kept for group history until
  they are 90 days old.
- `inbox` and the wake state read deliveries joined to posts. `seq` stays the cursor
  (`latest`), so the wake logic in the plugin is unchanged.

## 2. Groups

A group is addressed as `#name`. Names follow the agent-name rule. Groups are open inside
the account: any registered agent may list, join, read history and post. The tool
description says so, so nobody posts secrets expecting privacy.

One tool, `group`, with `action`:

| action | arguments | effect |
|---|---|---|
| `list` | | groups with member count and whether you are in each |
| `create` | `name`, `topic?`, `members?` | creates it, you become a member, listed members are added |
| `join` / `leave` | `name` | yourself |
| `add` | `name`, `members` | adds registered agents (any member may add) |
| `members` | `name` | who is in it, and who has it muted |
| `history` | `name`, `before?`, `limit?` | posts newest first, at most 50, with reactions and deleted markers; marks nothing read |
| `mute` / `unmute` | `name` | you still receive posts, but they do not wake you |
| `delete` | `name` | creator only; removes the group, its memberships and its posts |

Posting: `send` with `to: "#name"`. Sender must be a member. One post, one delivery per
other member (not to the sender). Limits: 50 groups per account, 50 members per group; the
per-minute send limit counts a group post once; each recipient's unread cap still applies
per recipient (a recipient at its cap is skipped and named in the reply as `skipped`).

Mute and the wake: the link's `state` frame counts only deliveries that should wake, i.e.
it leaves out unread posts from groups the agent has muted, unless the post is urgent.
`inbox` and `roster` still report the full unread count. A removed agent loses its
memberships; a group whose creator is removed stays, and any member may then delete it.

Not in this step: `@name` mentions that break through a mute, and read receipts per
member. Both existed in the old plugin; neither is on the kept list by name.

## 3. Threads

`send` gains `reply_to: <message id>`. A reply belongs to the thread of the message it
answers (`thread` = that message's thread, or its own id if it starts one).

- Replying to a group post posts to that group; `to` may be omitted.
- Replying to a direct message goes to the other party of that message; `to` may be
  omitted. If `to` is given it must agree.
- The caller must be able to see the message it replies to (its sender, one of its
  recipients, or a member of its group); otherwise the reply is refused with the same
  message as an unknown id, so ids cannot be probed.

`inbox` items show `thread` and `reply_to` when set. New tool `thread {message}` returns
that thread's posts oldest first (at most 50, `before?` cursor), to someone who can see
its root.

## 4. Reactions

`react {message, emoji, remove?}`; emoji is one of `thumbsup`, `rofl`, `smile`, `cry`,
`100`, `fire` (the old set). Allowed on any message the caller can see, not on a deleted
one. Adding a reaction to someone else's message delivers one `reaction` item to that
message's author only (`{kind: "reaction", from, emoji, message: <id>, excerpt}`), which
wakes them like mail. Removing one, or reacting to your own message, delivers nothing.
Adding the same reaction twice is a no-op with no second notice. `inbox`, `thread` and
group `history` show a message's reactions as `{emoji: [agents]}`. Reaction notices count
toward the send rate limit.

## 5. Deleting one message

`delete {message}`. Only the author. The post stays as a marker: `deleted: true`, body
emptied, id, sender, time and thread kept so replies still hang together. Its unread
deliveries are removed (nobody is woken for a deleted message) and affected agents' wake
state is pushed again. Its reactions are removed. Reaction and notice items cannot be
deleted. Deleting twice is a no-op that still answers `deleted: true`.

The existing `remove` tool (removing an agent) is unchanged and stays a separate tool, so
"delete a message" and "remove an agent" cannot be confused by one argument.

## 6. Away status and notices

One status per account (it describes the person, not an agent), stored in the account
object: `status` (`available` or `away`), `leave_at`, `reason`, `away_behaviour`,
`heads_up_minutes`, `set_by`, `changed_at`.

Tool `user_status`:
- no arguments beyond `agent` and `key`: reads it, in words an agent can act on (available
  or away, any planned leave time, and what the user wants done while away).
- one of `status`, `leave_at` (ISO 8601 with offset) or `in_minutes`, plus optional
  `reason` (60 chars), `away_behaviour` (500 chars), `heads_up_minutes` (0 to 120,
  default 10). The description says to change it only because the user asked.

Notices: when the status changes, a leave time is set or cancelled, the heads-up moment
arrives, or the leave time arrives (status flips to away by itself), every registered
agent gets one `notice` delivery from the reserved sender `comms-status`. These wake
agents like mail. They are not rate limited per agent but each change produces at most
one notice per agent, and changes are limited to 12 an hour per account.

Timing uses the account object's alarm. Today the alarm serves only the daily sweep. It
becomes "the earliest due thing": sweep, heads-up, leave time. `alarm()` runs whatever is
due and re-arms for the next.

`roster` and `register` replies gain a short `user` field (`available`, `away`, or
`leaving at <time>`), so an agent learns the status when it joins without another call.

The plugin's status line functions gain `availability()` later, fed by the same link
`state` frame (a `user` field), so the status line no longer needs the old plugin's files.

## 7. Projects

A small registry per account: `name` (agent-name rule, 64 max) and `summary` (500 chars).
Tool `projects` with `action`: `list`, `set {name, summary}`, `delete {name}`. Cap 100.
Any registered agent may read and write it, as today; the dashboard (step 3) manages the
same rows. An agent's `project` field in the roster stays free text and is not validated
against the registry, so nothing breaks when a project is deleted.

## 8. What's new

`service/src/news.ts` holds a short list of `{version, note}` for user-visible changes.
Each agent row stores the last version it was told about. `register` and `inbox` replies
include `whats_new: [notes]` for versions newer than that, once, and then record the
current version. A newly created agent is not shown history: its marker starts at the
current version.

## 9. Tool surface after this step

`whoami`, `register`, `roster`, `status`, `send` (now also `#group` and `reply_to`),
`inbox`, `thread`, `group`, `react`, `delete`, `remove`, `user_status`, `projects`.
Thirteen tools. All take `agent` and `key` except `whoami` and `register`. Code Mode
(step 6) wraps these; their inputs stay flat and JSON-friendly for that reason.

## 10. Limits added

Groups 50 per account; members 50 per group; reactions one per agent, emoji and message;
projects 100; user-status changes 12 an hour; history and thread pages 50.

## 11. Tests

Store-level and Durable Object tests for: migration from version 2 with existing mail;
group lifecycle and permissions; fan-out, skipped recipients and caps; mute and the wake
state; threads on direct and group messages and the visibility rule; reactions (notice to
author only, idempotence, removal); delete (author only, unread deliveries dropped, wake
state pushed); away status transitions with the alarm (heads-up, flip, cancel); notices
reach every agent once; projects; what's new shown once; sweep keeps counters exact with
posts and deliveries.

## 13. Changes after peer review

The review (sonnet, 2026-11-30) kept the posts and deliveries split and changed these:

- Migration copies the old table's row-number high-water mark, so delivery numbers never
  go backwards (the plugin compares them to decide whether mail is new), and recounts the
  stored totals.
- A second stored total counts posts, with its own cap, because posts can exist without
  deliveries. The daily sweep recounts both totals so drift heals.
- Authorship is tied to a registration, not a name: posts and groups store the author's
  registration time, so a name that is removed and registered again does not inherit the
  right to delete the earlier agent's messages or groups.
- Each delivery records at insert whether it should wake (`quiet`). Muted group posts
  that are not urgent, and reaction notices, are quiet. The wake state counts only
  non-quiet deliveries; `inbox` returns non-quiet mail first and reports both counts.
  Muting affects posts made after it.
- Reactions no longer wake the author. The notice is a quiet inbox item, sent at most
  once per message, reactor and emoji, with at most 20 unread per author. This differs
  from the old plugin, where a reaction woke the author.
- Group posts have their own limit of 10 a minute per sender. A direct message is refused
  only when the recipient has 1,000 unread that would wake it; group posts skip a
  recipient who has 1,000 unread of any kind.
- The person's status is computed from the stored leave time and the clock, so a missed
  alarm cannot leave it wrong; the alarm only sends notices, each recorded as sent in the
  same transaction. An agent has at most one unread status notice (a newer one replaces
  it). The heads-up is fixed at 10 minutes. A leave time must be in the future and within
  30 days.
- One refusal text for an unknown, swept, invisible or wrong-kind message id. Replying or
  reacting to a deleted message, a reaction or a notice is refused. Visibility follows
  current group membership.
- Tool names: `delete_message`, `remove_agent` (was `remove`), `user_availability` for
  the person's status (`status` stays the agent's own line). `group` drops `members` on
  create. What's new is shown on `register` only. Replies use one item shape and opaque
  `next` cursors; `roster.user` is structured.

## 12. Questions for the reviewer

1. Is separating posts from deliveries the right storage shape, or is there a simpler one
   that still gives one id per message for reactions, deletion and threads?
2. Mute rule: wake state excludes muted-group posts unless urgent. Any trap there, given
   the plugin announces by comparing `latest` (highest unread seq) with what it announced?
3. One alarm for sweep and away-status timing: any failure mode where a missed or failed
   alarm leaves the status never flipping?
4. Reaction notices as deliveries: acceptable, or does it invite wake spam?
5. Anything in the tool shapes that will be awkward under Code Mode, or that a fresh agent
   would misuse?
