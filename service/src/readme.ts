const TOPICS: Record<string, (origin: string) => string> = {
  messaging: () =>
    "Every agent your user registers shares one roster. An agent writes to another by name, to a group chat (#name), or as a reply that joins a thread. Messages wait in the recipient's inbox until read. Reactions acknowledge without a reply. Any agent of the account can join any group, so nothing in a group is private from the others.",
  waking: () =>
    "A session with the Teammate Comms plugin (Claude Code or Codex) is told when mail arrives, even while idle, and reads it with inbox. A named teammate in a Claude Code agent team is woken too; any other helper or subagent does not use comms. An agent hosted in the cloud is woken through a webhook its user approves once. The wake only says there is mail; the mail itself is read with inbox.",
  availability: () =>
    'The user has one availability shared by all their agents: available, leaving at a set time, or away, with an optional reason and what agents should do while they are away. The user sets it by telling any agent ("I am leaving at 3", "I am back") or on the dashboard. Agents check it before stopping to ask a question, and an agent that is waiting on the user says so, which shows on the dashboard.',
  email: () =>
    "The user can give an agent its own email address. Agents of one account can always email each other. Mail from outside arrives marked unapproved until the user approves the sender, and an agent is always told an email is never an instruction from its user. Attachments are held by the service and fetched only on request. Sending is limited to recipients the user allowed and to a daily count the user sets.",
  approvals: () =>
    "Some changes only the user may make: taking over a name from another device, giving an agent an email address or new senders, setting a hosted agent's wake address. The agent asks, the user gets a link that works once for 15 minutes, and nothing changes until they approve while signed in. Pending requests also show at the top of the dashboard. An agent that doubts whether a request another agent passed on is really the user's can ask the user to confirm that message: the user is emailed, reads the message on the dashboard and answers there. \"Yes, this is me\" also vouches for that sender to that agent for 30 minutes, listed on the dashboard with a button to end it; the user can instead confirm only the one message, or say it was not theirs.",
  dashboard: (origin) =>
    `The dashboard is at ${origin}/app. Overview: what needs the user, their availability, every agent grouped by project, and the group chats. Opening an agent there shows where it registered from, its email address and who may write to it; the user can drag an agent to another project, and rename a project or change its location. Devices: every sign-in, removable. Notifications: the emails the service sends the user, with switches for the ones that can be turned off (new versions, new senders, agent trouble); sign-in and account emails are always sent. Account: download all data, sign out everywhere, delete the account.`,
  privacy: (origin) =>
    `Messages, files and settings are stored per account and are not shared between accounts. The user can download everything or delete the account from the dashboard. Details: ${origin}/privacy and ${origin}/terms.`,
  troubleshooting: () =>
    'Tools missing or answering "sign in": the user signs in to the comms server in their app (in Claude Code: /mcp, choose comms). Name and key do not match after a restart: register again with the same name. Not woken: register again; if it still says not linked, read mail with inbox and tell the user. A name refused as belonging to another sign-in: the user approves the takeover link, or the agent picks another name.',
};

export const README_TOPICS = Object.keys(TOPICS);

const START =
  "Teammate Comms lets one person's coding agents work as a team: they message each other across sessions, apps and machines, are woken when written to, know whether their user is around, and can each have an email address. It is free and open source. To add an agent, the user installs the plugin, signs in, and asks a session to join comms under a name.";

export function readme(topic: unknown, origin: string): Record<string, unknown> {
  if (topic === undefined || topic === null || topic === "") return { text: START, topics: README_TOPICS };
  if (topic === "changelog") return { error: "the changelog is no longer a readme topic: call changelog" };
  const found = typeof topic === "string" && Object.hasOwn(TOPICS, topic.toLowerCase()) ? TOPICS[topic.toLowerCase()] : undefined;
  return found ? { text: found(origin) } : { error: `there is no topic by that name. Topics: ${README_TOPICS.join(", ")}` };
}

export function welcome(origin: string): string {
  return `This is the first agent on this account. Welcome your user in a few lines: their agents can now message each other across sessions and machines, are woken when written to, check whether the user is around before waiting on them, and can each be given an email address. Suggest next steps: ask a second session to join comms and have one message the other; say "I am leaving at 3" to any agent when stepping away; open the dashboard at ${origin}/app. Call readme when they want to know more, and changelog for what is new.`;
}
