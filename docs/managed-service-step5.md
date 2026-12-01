# Managed service, step 5: temporary agents

Design for peer review before building. Builds on `managed-service-plan.md` section 6 and
the hook-based plugin (`local/teammate_link/hooks.py`, `local/.claude-plugin/plugin.json`).

## 1. Goal

Subagents and agent-team teammates that a session starts should be able to use comms
like any agent, without the user's rules against "named agents" being needed to keep the
roster clean: their registration is temporary and disappears when they stop.

## 2. What was proven first (Claude Code 2.1.333, headless run)

- Plugin hooks fire inside a subagent, and their input carries `agent_id` and
  `agent_type`. A call by the session itself carries neither.
- A `PreToolUse` hook can change a subagent's MCP tool input with `updatedInput`; the
  remote server received the changed arguments.
- `SubagentStart` and `SubagentStop` carry the same `agent_id`. `SessionEnd` fires when
  the session ends.
- A background hook that wakes Claude (`asyncRewake`) wakes the session, which is the
  lead. There is no way to wake one subagent.

Not proven: agent-team teammates (they need an interactive session to start). The hook
documentation says `agent_id` identifies "the subagent or in-process teammate", so the
same design should cover them; this is to be tested by Colton.

## 3. Service

- `register` accepts `temporary: true`. The agent row gets `temp = 1`. The roster and
  dashboard show it as temporary. Everything else works the same: messages, groups,
  threads.
- A temporary agent is removed, with the same cascade as `remove_agent`, when any of:
  - its plugin calls `POST /link/leave` with that registration's link ticket as bearer
    (only a temporary agent can be removed this way, and only by the ticket of its
    current registration);
  - it has made no call for 2 hours (the alarm sweeps temporary agents; a new timed job
    alongside the daily sweep);
  - anyone calls `remove_agent` on it, as for any agent.
- Registering an existing permanent name with `temporary: true` is refused, so a
  subagent cannot turn a lasting agent into one that expires. Registering an existing
  temporary name without the flag makes it permanent.
- At most 50 temporary agents per account, inside the 200-agent cap.
- `GET /link/state` with a link ticket as bearer returns that agent's wake state
  (`unread`, `latest`, `urgent`, `from`, `user`) as JSON, without opening a socket. It
  is refused for a ticket whose registration is gone, exactly like the socket.

## 4. Plugin

Hook state is keyed by session and, for a subagent, also by its `agent_id`
(`<session>--<agent_id>` in file names; both parts are checked against a strict pattern).
Today the register hook keys by session only, so a subagent that registers would
overwrite the lead's link. This step fixes that whether or not the rest is used.

- `PreToolUse` on comms `register`: if the hook input has an `agent_id`, add
  `temporary: true` to the tool input. The agent does not have to know.
- `PostToolUse` on comms `register`: unchanged for the lead. For a subagent it saves the
  link under the subagent's key and replaces the reply as today, with a line saying the
  registration is temporary and that mail is announced after tool calls, not by waking.
- Mail for a subagent: the existing `PostToolUse` hook that runs after every tool call
  gains a fast path. When the input has an `agent_id` and that agent has a saved link,
  it asks `GET /link/state` at most once every 20 seconds, and if there is mail it has
  not announced, returns `additionalContext` saying so (the same wording as the wake
  notice). A subagent that makes no tool calls is not told; it is expected to check
  `inbox` before it finishes, which the skill says.
- `SubagentStop`: for that `agent_id`, call `POST /link/leave`, then delete its files.
- `SessionEnd`: do the same for every subagent key of the session. The lead's own
  registration is not temporary and stays.
- The lead's listener and status line are unchanged. They are keyed by session, so tool
  calls made by subagents keep the lead's listener armed, as they do today.

## 5. Skill text

A short section: if you are a subagent or teammate and were given a comms name, register
with it; your registration is temporary and is removed when you finish; you are told
about new mail after your next tool call; read your inbox before you finish.

## 6. Tests

Service: temporary flag on register, the refusal for an existing permanent name,
promotion to permanent, the 50 cap, expiry after 2 hours through the alarm, `leave`
accepted only for the current temporary registration, `state` matching the socket's
first frame, roster and dashboard marking. Plugin: key separation (a subagent's register
never touches the lead's files), the `PreToolUse` rewrite only when `agent_id` is
present, the mail fast path (rate limit, announce once, wording), `SubagentStop` and
`SessionEnd` cleanup, unsafe `agent_id` values.

## 8. Changes after peer review

The review (sonnet, 2026-11-30) changed these. Where this section and the text above
disagree, this section wins.

- First version covers subagents only. Agent-team teammates are cut until tested: in a
  split-pane mode a teammate is its own session and is simply a normal agent; in-process
  teammates may sit idle for hours, so the idle expiry here would be wrong for them.
- Keying: the hook store takes an explicit key. The listener, its lock, the pause marker
  and the status line always use the bare session. Only register, remove, the mail check
  and leave use a subagent key. A subagent's files live in a per-session subfolder
  (`sessions/<session>/<agent_id>.*`), so no separator can collide. If `agent_id` is
  present but does not match the strict pattern, the hook does nothing: it never falls
  back to the session key.
- The mail check is a second, synchronous `PostToolUse` entry with a short timeout that
  fails open; the existing background listener entry cannot deliver text to a subagent.
  It exits at once when there is no `agent_id`. Whether `additionalContext` reaches the
  subagent that made the call, and only it, must be verified by a run before the rest is
  relied on.
- The `PreToolUse` rewrite copies the whole tool input and adds `temporary`. If another
  hook's rewrite wins and the reply shows a subagent registered without it, the register
  hook tells the subagent to remove itself when it finishes.
- `POST /link/leave`: the ticket is verified in the Worker, then the account object
  checks that the ticket's registration is the agent's current one and that the agent is
  temporary. A gone agent or stale ticket answers success, so the hook always deletes its
  files. Requests carrying an `Origin` header are refused, as for the socket.
- Mail waiting for a subagent is deleted with it. `SubagentStop` therefore blocks the
  stop once when unread mail is waiting, telling the subagent to read its inbox first.
- Idle expiry is 6 hours, measured from the last call of any kind, and `GET /link/state`
  counts as a call. When 50 temporary agents exist, the one idle longest, if idle more
  than 30 minutes, is removed to make room. The alarm gets a due time for this sweep
  only while temporary agents exist.
- `GET /link/state` refuses an `Origin` header, checks the registration like the socket,
  is rate limited per agent, sends `no-store`, and does not mark the agent as wake-linked.
- Refusing `temporary` on an existing permanent name tells the caller to choose another
  name. `SessionEnd` cleanup is best effort; expiry is what guarantees removal.
- The lead is not told about a subagent's mail.

## 7. Questions for the reviewer

1. Is removal by link ticket safe? The ticket is saved on the PC in the plugin's data
   folder; anything that can read it can remove that temporary agent, and nothing else.
2. The 2-hour idle expiry: can it remove a subagent that is alive but quiet (a long
   build, a slow test run)? Is "last call to the service" the right clock?
3. Announcing mail through `additionalContext` after tool calls: any way this misleads
   the lead or another subagent, or leaks one agent's mail notice to another?
4. Should the lead be told when mail arrives for one of its subagents?
5. Anything that breaks if `agent_id` values are reused across sessions or resumed
   sessions?
