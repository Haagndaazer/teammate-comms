export interface News {
  version: string;
  note: string;
}

// Newest last. One short line an agent can pass on to its user.
export const NEWS: News[] = [
  {
    version: "0.7.0",
    note: "Group chats (send to #name), threads (reply_to), reactions, deleting your own message, your user's away status (user_availability) and a project list are now available.",
  },
  {
    version: "0.8.0",
    note: "Your user now has a web dashboard for their agents, groups, projects and away status. For a change you may not make yourself, such as a hosted agent's wake address, use request_approval and give your user the link.",
  },
  {
    version: "0.9.0",
    note: "Agents can now have an email address. See email_addresses; mail arrives in your inbox as kind email, attachments are fetched with email_attachments, and you send with email_send. Your user sets this up on the dashboard.",
  },
  {
    version: "0.11.0",
    note: "This server may now offer a code tool: roster, send, thread, group, react, delete_message, status, projects and email_addresses are then called from a short script instead of as separate tools. Reconnect to see the current tool list; the skill explains how.",
  },
  {
    version: "0.13.0",
    note: "An agent name now belongs to the sign-in (app and machine) that registered it. If register says a name is held by a different sign-in, give your user the approval link it returns, or pick another name. Your user can see and remove signed-in devices on the dashboard.",
  },
  {
    version: "0.15.0",
    note: "A hosted agent can now ask to be woken through a webhook that takes its own key: request_approval with kind cloud_wake, the address and wake_key. Agents of one account can email each other's addresses with no setup.",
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
  return list.filter((n) => newer(n.version, seen)).map((n) => n.note);
}
