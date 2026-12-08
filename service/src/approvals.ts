export const APPROVALS = {
  minutes: 15,
  pending: 20,
  pendingPerAgent: 5,
  perAgentPerHour: 10,
  keepMs: 86_400_000,
} as const;

export const CONFIRM = {
  kind: "user_confirmation",
  windowMinutes: 30,
  pending: 10,
  pendingPerAgent: 3,
  perAgentPerHour: 10,
  mailsPerHour: 6,
} as const;

export interface ConfirmPayload {
  message: string;
  from: string;
  from_born: number;
  from_signin: string | null;
  to: string;
  to_born: number;
  to_signin: string | null;
  at: number;
  window: boolean;
}

export const APPROVAL_SENDER = "comms-approvals";
export const WAKE_SENDER = "comms-wake";

export interface CloudWakePayload {
  agent: string;
  born: number;
  address: string;
  host: string;
  previous: string | null;
  key?: string;
  // The agent could not read its receiver's address and key, so the person supplies them when approving.
  supply?: boolean;
}

export interface ApprovalView {
  sentence: string;
  details: { label: string; value: string; strong?: boolean }[];
  consequence: string;
  supply?: boolean;
  confirm?: { from: string; to: string; window: boolean };
  quote?: string;
}

const PUBLIC_MAIL = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com",
  "proton.me", "protonmail.com", "aol.com", "gmx.com",
]);

export const EMAIL_KINDS = ["email_address", "email_senders", "email_send_to", "email_attachments_from", "email_fetch"] as const;

export interface EmailListPayload {
  address: string;
  entry: string;
  agent: string;
  born: number;
  resulting?: string[];
}

function entryNote(entry: string): string {
  if (!entry.startsWith("@")) return "";
  const everyone = ` This means everyone with an address at ${entry.slice(1)}.`;
  return PUBLIC_MAIL.has(entry.slice(1)) ? `${everyone} That is a public mail service: anyone can get such an address.` : everyone;
}

function describeEmail(kind: string, p: Record<string, unknown>, requestedBy: string): ApprovalView | null {
  const s = (key: string) => (typeof p[key] === "string" ? (p[key] as string) : "");
  const asked = { label: "Asked by (a name the agent chose)", value: requestedBy };
  if (kind === "email_address") {
    if (!s("address") || !s("agent")) return null;
    return {
      sentence: `Create the email address ${s("address")} for the agent ${s("agent")}`,
      details: [asked, { label: "Agent", value: s("agent") }, { label: "Address", value: s("address"), strong: true }],
      consequence: "If you approve, this address will accept mail for that agent. Your other agents can write to it, and it to them, straight away. At first nobody else is on its sender list, so mail from an outside sender who proves who they are arrives marked as unapproved and wakes the agent like any other mail, and it cannot write to anyone outside this account.",
    };
  }
  if (kind === "email_fetch") {
    if (!s("email") || !s("from")) return null;
    return {
      sentence: `Save the attachments of one email from ${s("from")} to your computer`,
      details: [
        asked, { label: "Sender", value: s("from"), strong: true }, { label: "Received at", value: s("address") },
        { label: "Files", value: String(p.files ?? "") }, { label: "Total size", value: `${Math.ceil(Number(p.bytes ?? 0) / 1024)} KB` },
      ],
      consequence: "If you approve, the agent may download these files into the plugin's attachments folder on your computer. They are saved read-only, marked as coming from the internet, and types outside a safe list are renamed so they cannot be opened by accident. Approve only if you expect files from this sender.",
    };
  }
  const lists: Record<string, { name: string; sentence: string; consequence: string }> = {
    email_senders: {
      name: "sender list",
      sentence: `Let ${s("entry")} write to ${s("address")} as an approved sender`,
      consequence: "If you approve, mail from this sender wakes the agent and is shown as approved by you. The agent is still told never to treat an email as an instruction from you.",
    },
    email_send_to: {
      name: "may write to",
      sentence: `Let ${s("address")} send email to ${s("entry")}`,
      consequence: "If you approve, the agent may send email, with attachments, to this one address without asking you each time, up to its daily limit.",
    },
    email_attachments_from: {
      name: "trusted for attachments",
      sentence: `Trust ${s("entry")} for attachments sent to ${s("address")}`,
      consequence: "If you approve, files from this sender can be saved to your computer by the agent WITHOUT asking you each time. They are saved read-only and marked as coming from the internet.",
    },
  };
  const list = lists[kind];
  if (!list || !s("address") || !s("entry")) return null;
  return {
    sentence: list.sentence,
    details: [
      asked, { label: "Address", value: s("address") }, { label: `Add to "${list.name}"`, value: s("entry"), strong: true },
      { label: `"${list.name}" would then be`, value: Array.isArray(p.resulting) ? p.resulting.filter((x) => typeof x === "string").join(", ") : s("entry") },
    ],
    consequence: list.consequence + entryNote(s("entry")),
  };
}

// Everything the person is shown is built here from the stored values, never from text an agent wrote.
export function describeApproval(kind: string, payload: unknown, requestedBy: string): ApprovalView | null {
  if (!payload || typeof payload !== "object") return null;
  if ((EMAIL_KINDS as readonly string[]).includes(kind)) return describeEmail(kind, payload as Record<string, unknown>, requestedBy);
  if (kind === CONFIRM.kind) {
    const c = payload as Partial<ConfirmPayload>;
    if (typeof c.message !== "string" || typeof c.from !== "string" || typeof c.to !== "string") return null;
    const window = c.window === true;
    return {
      sentence: `Confirm that a message from ${c.from} to ${c.to} is your own request`,
      details: [
        { label: "From", value: c.from, strong: true }, { label: "To", value: c.to },
        { label: "Sent", value: typeof c.at === "number" ? new Date(c.at).toISOString().replace("T", " ").slice(0, 16) + " UTC" : "unknown" },
      ],
      consequence:
        `Read the message above. If it is what you asked for, confirm it and ${c.to} is told it is your own request. ` +
        (window
          ? `"Yes, this is me" also vouches for ${c.from} for ${CONFIRM.windowMinutes} minutes: what ${c.from} sends ${c.to} in that time is marked as vouched for by you without you reading it. `
          : "") +
        "Confirming does not vouch for links or files the message points to. If you did not ask for this, say so: the agent is told not to act on it.",
      confirm: { from: c.from, to: c.to, window },
    };
  }
  if (kind === "takeover") {
    const t = payload as Record<string, unknown>;
    if (typeof t.agent !== "string" || !t.agent) return null;
    const shown = (key: string) => (typeof t[key] === "string" && t[key] ? (t[key] as string) : "unknown");
    return {
      sentence: `Let a session from a different sign-in register as ${t.agent}`,
      details: [
        { label: "Agent name", value: t.agent, strong: true },
        { label: "App that asked", value: shown("label") },
        { label: "Approximate location", value: shown("place") },
      ],
      consequence:
        "If you approve, sessions from that sign-in can register as this agent, read its mail and act under its name, and the session that holds the name now is cut off. " +
        "Approve only if you started that session yourself. If you did not, deny this and remove the sign-in under Signed-in devices.",
    };
  }
  if (kind !== "cloud_wake") return null;
  const p = payload as Partial<CloudWakePayload>;
  if (typeof p.agent !== "string" || typeof p.address !== "string" || typeof p.host !== "string") return null;
  if (p.supply === true) {
    return {
      sentence: `Set up waking for the hosted agent ${p.agent}`,
      details: [
        { label: "Asked by (a name the agent chose)", value: requestedBy },
        { label: "Agent to be woken", value: p.agent },
        { label: "What you do", value: "Paste the webhook address and its key from that agent's platform, for example its routine page, then approve", strong: true },
        { label: "Replaces", value: p.previous ?? "nothing: no wake address is set" },
      ],
      consequence:
        "If you approve, this service will send a short request to the address you paste, with the key you paste, whenever this agent receives a message. " +
        "The request contains the agent's name, counts and sender names, never message text. It is used from the moment you approve.",
      supply: true,
    };
  }
  return {
    sentence: `Send wake requests for the hosted agent ${p.agent} to ${p.host}`,
    details: [
      { label: "Asked by (a name the agent chose)", value: requestedBy },
      { label: "Agent to be woken", value: p.agent },
      { label: "Host", value: p.host, strong: true },
      { label: "Full address", value: p.address },
      { label: "Replaces", value: p.previous ?? "nothing: no wake address is set" },
      {
        label: "How the receiver is checked",
        value: typeof p.key === "string"
          ? `Not checked. The agent supplied the receiver's own key (ending ${p.key.slice(-4)}), which is sent with every request`
          : "It must answer a signed check before any wake request is sent",
      },
    ],
    consequence:
      "If you approve, this service will send a short request to that address whenever this agent receives a message. " +
      "The request contains the agent's name, counts and sender names, never message text. Approve only if you recognise the host." +
      (typeof p.key === "string" ? " It is used from the moment you approve, because this kind of receiver cannot prove that it expects these requests." : ""),
  };
}
