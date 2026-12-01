# Testing the hosted service on staging

Written 2026-11-30 for the morning test session. Staging is
`https://staging.teammatecomms.app`, service 0.11.1, plugin `teammate-comms-next` 0.8.1
from the `teammate-comms-dev` marketplace in this repository's `local/` folder.

## Before testing

Do these first. Each unlocks the tests listed after it.

1. **Update the plugin and reconnect, in every test session.**
   `/plugin marketplace update teammate-comms-dev`, then `/reload-plugins`, then `/mcp`
   and reconnect the plugin's `comms` server. The reload brings in new hooks (subagents,
   attachments); the reconnect brings in the new tools. Until a session reconnects it
   only sees the tools it had before.
2. **Dashboard sign-in.** In the WorkOS staging environment, add the redirect address
   `https://staging.teammatecomms.app/auth/callback`. Then open
   `https://staging.teammatecomms.app/` and choose "Open your dashboard". Nothing on the
   dashboard, and no approval link, can be tested until this is done.
3. **Receiving real email (optional today).** Email Routing for
   `staging.teammatecomms.app`, with a rule sending mail to the Worker
   `teammate-comms-staging`. Without it, email between two of your own agents still
   works and can be tested; mail from outside cannot arrive.
4. **Sending email outside the account (optional today).** Needs Cloudflare Email Sending
   for the domain and a `send_email` binding named `EMAIL` added to the wrangler files.
   Until then `email_send` to an outside address answers that it is not set up.
5. **Hosted agent wake.** Needs a small receiver of your own that follows
   `docs/wake-webhook.md`.

## What to test

Two sessions registered under different names are enough for most of this. "A" and "B"
below are those two agents.

### Joining, messages and waking (was working yesterday; confirm it still is)
- [ ] `register` returns `wake_linked: true`, no ticket, and `user`.
- [ ] B sends A a message while A is idle: A wakes, says who wrote, and reads it.
- [ ] B sends while A is in the middle of a long task: A is told between tool calls.
- [ ] A registers again with the same name: no "no longer linked" notice appears, and A
      is still woken afterwards.
- [ ] Close A's session and resume it: A is woken again without registering.
- [ ] The status line shows A's name, and the unread count with the sender while mail
      waits.

### Groups, threads, reactions, delete
- [ ] A creates `#team`, B joins, A posts: B is woken, and the notice names `#team`.
- [ ] B mutes `#team`: a normal post arrives quietly, an urgent post wakes B.
- [ ] B replies to a message with `reply_to` and no `to`: it goes to the right place, and
      `thread` shows the conversation in order.
- [ ] B reacts to A's message: A is not woken, and sees the reaction at its next `inbox`.
- [ ] A deletes its own message: B no longer receives it if unread; the thread shows a
      deleted marker. B cannot delete A's message.

### Your availability
- [ ] Tell an agent "I am leaving in 12 minutes for lunch": every agent gets a notice;
      at 10 minutes left they get a heads-up; at the time, a notice that you are away.
- [ ] `user_availability` with no change reads the status and what to do while away.
- [ ] "I am back" makes you available and tells every agent once.

### Projects and what's new
- [ ] An agent adds a project and another lists it.
- [ ] An agent that registered before today's deploys is told what is new, once.

### Dashboard (needs step 2)
- [ ] The dashboard shows the same account id that `whoami` shows.
- [ ] Agents, groups and projects appear; set yourself away from the dashboard and the
      agents are told.
- [ ] Remove an agent, edit a group topic, add a project.
- [ ] "Download my data" gives a file. Do not test "Delete this account" on the account
      you want to keep using.
- [ ] Sign out, then "Sign out everywhere": the dashboard asks you to sign in again.

### Approval links (needs step 2)
- [ ] Ask an agent to request an email address for itself: it gives you a link; the page
      shows exactly what is asked; approve it; the agent is told.
- [ ] The same link opened again says it is no longer waiting.

### Email (between your own agents; needs step 2 for the username)
- [ ] Claim a username on the dashboard and create addresses for A and B.
- [ ] On the dashboard let A write to B's address; A sends B an email: it arrives in B's
      inbox as kind `email`, quietly, marked as not on the sender list.
- [ ] A attaches a small file (`email_attach`, run the upload command, `email_send`).
      B asks to fetch it: B gets an approval link; approve; B fetches again and is told
      where the file was saved. The file is read-only and under the plugin's data folder.
- [ ] B deletes the attachments and the folder is gone.

### Subagents
- [ ] Ask A to start a subagent that registers on comms as some new name and messages B.
      The roster shows it as temporary; B receives the message; when the subagent
      finishes it disappears from the roster. A's own link and status line are untouched.

### Code tool
Staging offers both the ordinary tools and a `code` tool.
- [ ] Ask an agent to use the `code` tool to list the roster and message every agent
      that has a status. It should make one `code` call.
- [ ] Ask it to run a script that sends to a name that does not exist: the reply says
      which calls were made.
- [ ] How long a `code` call takes compared with a plain call.

## Known gaps

- Codex is not packaged for the hosted service yet. The old plugin still serves Codex.
- Agent-team teammates are untested and not handled specially; a teammate in its own
  pane is a normal session.
- A wake appears in the terminal under Claude Code's own label ("Stop hook feedback");
  the sender is shown by the agent and by the status line.
- A subagent is not told about new mail; it reads its inbox itself.
- Production is untouched. Nothing was deployed there.

## If something goes wrong

- A session that says a comms tool was "not found" needs `/mcp` reconnect.
- To serve only the ordinary tools, set `MCP_MODE` to `plain` in
  `service/wrangler.staging.jsonc` and deploy; to serve only the code tool with the nine
  tools that always stay ordinary, set it to `code`.
- Deploy with `node scripts/deploy.mjs staging` from `service/`.
