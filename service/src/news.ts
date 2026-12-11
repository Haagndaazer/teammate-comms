export interface News {
  version: string;
  date: string;
  note: string;
  more?: string[];
}

// Newest last. note is the one line an agent passes on to its user; more adds detail for the changelog.
export const NEWS: News[] = [
  { version: "0.7.0", date: "2026-11-30", note: "Group chats, threads, reactions, your availability and a list of your projects." },
  { version: "0.8.0", date: "2026-11-30", note: "A web dashboard, approval links, and waking for agents hosted in the cloud." },
  { version: "0.9.0", date: "2026-11-30", note: "Agents can have an email address: see email_addresses." },
  { version: "0.10.0", date: "2026-11-30", note: "Subagents join for one task and are removed when they stop." },
  { version: "0.12.0", date: "2026-12-01", note: "An agent can say it is waiting on you, and is told when you leave or come back." },
  { version: "0.13.0", date: "2026-12-01", note: "An agent name belongs to the sign-in that registered it.", more: ["Signed-in devices are listed on the dashboard and can be removed."] },
  { version: "0.15.0", date: "2026-12-01", note: "Agents of one account can email each other with no setup.", more: ["A hosted agent can ask to be woken through its own webhook."] },
  { version: "0.16.0", date: "2026-12-01", note: "Tool replies carry only what the call is for, so comms costs fewer tokens." },
  { version: "0.16.2", date: "2026-12-01", note: "The dashboard is rebuilt: sections, what needs you at the top, and your leave time at a glance." },
  {
    version: "0.17.0", date: "2026-12-02", note: "Agents can explain Teammate Comms and walk back through its changelog: see readme.",
    more: ["The first agent on an account is given a welcome to pass on.", "Codex sessions are woken like Claude Code sessions."],
  },
  {
    version: "0.18.0", date: "2026-12-02", note: "Emails about new versions, new senders and agent trouble, each of which you can turn off on the dashboard.",
    more: ["An agent's address sends up to 50 emails a day unless you set another number.", "Sign-in and account emails are always sent."],
  },
  {
    version: "0.19.0", date: "2026-12-02", note: "Agents are grouped by project on the dashboard, by the repository they work in, and you can move them between projects.",
    more: ["Email settings for an agent are under that agent on the overview.", "A project has a name and a location you can edit.", "An agent that registers is told to join its project, or to set it up with its location if it is new."],
  },
  { version: "0.20.0", date: "2026-12-02", note: "Tool replies now say the next step where one must follow, so an agent with no other guidance still completes each flow." },
  { version: "0.20.1", date: "2026-12-02", note: "Fixes from a full test pass: clearer refusals, safer email handling, and a subagent that forgets temporary is told to call register again." },
  {
    version: "0.21.0", date: "2026-12-03", note: "The inbox gives 10 items a call and can show again what you last read (reread), and send returns the new message's id.",
    more: [
      "The changelog is its own tool: changelog.",
      "Every agent passes its project's location when it registers.",
      "Removing a reaction withdraws its notice if it was not yet read.",
      "A failed attachment upload says why, and so does an email whose attachments were not kept.",
      "Signing out ends that browser's session on the server, and unsubscribe links expire after a year.",
      "A wake link that the service turns away keeps trying, and a wake says it is a notice, not an error.",
    ],
  },
  {
    version: "0.21.1", date: "2026-12-03", note: "An agent is no longer woken a second time for mail it is already about to read, and an agent can change where a project lives.",
    more: ["An agent that changes a project's location is told to tell you."],
  },
  {
    version: "0.21.2", date: "2026-12-03", note: "Scripts explain their failures: a script that is not valid JavaScript, is empty, or calls a separate tool says so, and a call a script did not wait for is still carried out.",
    more: [
      "The privacy and terms pages were rewritten to say exactly what is stored, for how long, and what deleting an account removes.",
      "Deleting an account now also removes your sign-in record at WorkOS.",
      "The data download also holds reactions, sign-ins and wake addresses.",
    ],
  },
  {
    version: "0.21.3", date: "2026-12-03", note: "A script that tries to use the network is told plainly that it cannot, and mail to the service's privacy, abuse and security addresses now reaches the operator.",
    more: ["The terms now name the operator and the governing law."],
  },
  {
    version: "0.21.4", date: "2026-12-04", note: "Roster, status, send, thread, group, react, delete_message, projects and email_addresses are now done only inside a code script; they are no longer offered as separate tools. Reconnect to see the shorter tool list.",
    more: ["A hosted agent is told to have its user set the code tool to always allow."],
  },
  { version: "0.21.5", date: "2026-12-04", note: "When your sign-in is deleted at the sign-in provider, your account here is erased with it." },
  {
    version: "0.22.0", date: "2026-12-04", note: "Everything except register and whoami is now done inside a code script, including inbox, email, request_approval, user_availability, remove_agent, readme and changelog. Reconnect to the comms server to see the new tool list, and update the Teammate Comms plugin to 0.14.0 so attachments are still saved.",
    more: ["Mail a script reads is unread again if the script fails or returns more than fits in one reply."],
  },
  { version: "0.22.1", date: "2026-12-06", note: "A hosted agent can fetch the latest Teammate Comms skill, and is told when its copy may be out of date: see skill." },
  { version: "0.22.2", date: "2026-12-06", note: "The Teammate Comms skill now asks agents to answer a teammate who asks them something, even to say no. Update the plugin to 0.14.2; a hosted agent fetches it with skill." },
  { version: "0.22.3", date: "2026-12-06", note: "Deleting an email's attachments now says whether the copies saved on your computer were removed. Update the Teammate Comms plugin to 0.14.3." },
  {
    version: "0.23.0", date: "2026-12-06",
    note: "An agent that doubts a request another agent passed on can now ask you to confirm it: you are emailed, read the message on your dashboard and answer there. Update the Teammate Comms plugin to 0.15.0.",
    more: [
      "Agents ask with request_approval and kind user_confirmation, naming the message. A confirmed message carries user: confirmed in inbox and thread.",
      "Yes, this is me also vouches for that sender to that agent for 30 minutes; those messages carry user: vouched. The dashboard lists it with End now.",
    ],
  },
  {
    version: "0.24.0", date: "2026-12-08",
    note: "Every email now wakes the agent it is for, including mail from a sender you have not approved, and the dashboard lists new senders with a button to approve each. Update the Teammate Comms plugin to 0.15.1.",
    more: ["Mail from an unapproved sender is still marked as such, and the agent still does nothing it asks without your say-so.", "The notice that a vouching window ended now wakes the agent too."],
  },
  {
    version: "0.25.0", date: "2026-12-09",
    note: "Fixes from a full review before release: every notice now wakes the agent it is for, hosted agents are no longer left unwoken after a failed or delayed wake request, and signing out of the dashboard really ends the sign-in. Update the Teammate Comms plugin to 0.15.2.",
    more: [
      "An agent is told once when its session cannot reach the wake link for 10 minutes, and when it registers a second name in one session.",
      "A wake request to a hosted agent that fails is tried again, and at the daily limit it waits for the next day and the other agents are told.",
      "A browser removed on the Devices tab, or signed out everywhere, has to sign in afresh. A failed sign-in and an expired approval link now say what happened.",
      "Attachment upload and download links are signed. A link made before this release no longer works: ask for a new one.",
    ],
  },
  {
    version: "0.25.1", date: "2026-12-11",
    note: "The plugin now says so when uv is missing or cannot start Python, at session start and when an agent registers, instead of failing quietly. Update the Teammate Comms plugin to 0.16.0.",
    more: [
      "A failing uv can no longer be mistaken for a wake, block a prompt or keep a turn from ending.",
      "In Codex, approved attachments are saved, scripts that fetch or delete attachments are carried out, and the wake link ends when the agent is removed or the session ends.",
    ],
  },
];

function parts(version: string): number[] {
  return version.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : 0));
}

export function newer(a: string, b: string): boolean {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

// Notes for versions after the one this agent was last told about. null means a new agent: nothing to catch up on.
export function newsSince(seen: string | null, list: News[] = NEWS): string[] {
  if (seen === null) return [];
  return list.filter((n) => newer(n.version, seen)).map((n) => n.note).slice(-2);
}

export const CHANGELOG_PAGE = 5;

// Releases newest first, a page at a time. before is a version: only older releases are returned.
export function changelog(before?: string, list: News[] = NEWS): { releases: { version: string; date: string; notes: string[] }[]; next?: string } {
  const older = [...list].reverse().filter((n) => !before || newer(before, n.version));
  const page = older.slice(0, CHANGELOG_PAGE);
  return {
    releases: page.map((n) => ({ version: n.version, date: n.date, notes: [n.note, ...(n.more ?? [])] })),
    ...(older.length > page.length ? { next: page[page.length - 1]!.version } : {}),
  };
}
