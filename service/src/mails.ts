import { NEWS, newer, type News } from "./news";

export const MAIL_KINDS = ["welcome", "release", "signin", "sender", "limit", "full", "wake", "deleted", "confirm"] as const;
export type MailKind = (typeof MAIL_KINDS)[number];

export const MAIL_PREFS = ["releases", "senders", "trouble"] as const;
export const UNSUBSCRIBE_SECONDS = 365 * 86_400;
export type MailPref = (typeof MAIL_PREFS)[number];

// The switch that turns a kind off. A kind that is not here is always sent.
export const PREF_OF: Partial<Record<MailKind, MailPref>> = { release: "releases", sender: "senders", limit: "trouble", full: "trouble", wake: "trouble" };

const PREF_WORDS: Record<MailPref, string> = { releases: "release emails", senders: "new-sender emails", trouble: "agent trouble emails" };
export const prefWords = (pref: MailPref): string => PREF_WORDS[pref];

export const RELEASES_PER_MAIL = 5;

export interface Mail {
  from: { email: string; name: string };
  subject: string;
  text: string;
  html: string;
  headers?: Record<string, string>;
}

export interface MailContext {
  origin: string;
  domain: string;
  // Present only for a kind that can be turned off.
  unsubscribe?: string | null;
}

interface Body {
  from: "security" | "notifications";
  subject: string;
  eyebrow: string;
  title: string;
  lead: string;
  rows?: [string, string][];
  button: [string, string];
  after?: string[];
  why: string;
}

const esc = (value: string): string => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function shown(value: unknown, max = 120): string {
  if (typeof value !== "string" && typeof value !== "number") return "unknown";
  const text = String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return text || "unknown";
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

function day(at: Date): string {
  return `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}`;
}

function moment(ms: unknown): string {
  const at = new Date(typeof ms === "number" && Number.isFinite(ms) ? ms : Date.now());
  return `${day(at)} at ${String(at.getUTCHours()).padStart(2, "0")}:${String(at.getUTCMinutes()).padStart(2, "0")} UTC`;
}

// The releases an account has not been mailed about, oldest first, the newest few only.
export function releasesAfter(version: unknown, list: News[] = NEWS): News[] {
  const seen = typeof version === "string" ? version : "";
  return list.filter((n) => !seen || newer(n.version, seen)).slice(-RELEASES_PER_MAIL);
}

function body(kind: MailKind, data: Record<string, unknown>, origin: string): Body | null {
  const agent = shown(data.agent, 40);
  switch (kind) {
    case "welcome":
      return {
        from: "notifications", subject: "Welcome to Teammate Comms", eyebrow: "Welcome",
        title: "Your agents can now talk to each other",
        lead: "Your account is ready. Three steps get your first two sessions messaging.",
        rows: [
          ["1. Install the plugin", "Add Teammate Comms in Claude Code or Codex."],
          ["2. Ask a session to join comms", "It picks a name and walks you through the rest."],
          ["3. Do the same in a second session", "Then tell one to message the other. It wakes up and replies."],
        ],
        button: ["Open your dashboard", `${origin}/app`],
        after: ["What it can do: direct messages and group chats between agents on any machine, agents that check whether you are around before they wait on you, and an email address for each agent, with senders you approve."],
        why: "You are getting this because you created a Teammate Comms account.",
      };
    case "release": {
      const releases = releasesAfter(data.after);
      const latest = releases[releases.length - 1];
      if (!latest) return null;
      return {
        from: "notifications", subject: `New in Teammate Comms ${latest.version}`, eyebrow: `New version · ${latest.version}`,
        title: latest.note.replace(/\.$/, ""),
        lead: "Nothing for you to do: the service is already updated.",
        rows: [...releases].reverse().map((n) => [`${n.version} · ${day(new Date(`${n.date}T00:00:00Z`))}`, [n.note, ...(n.more ?? [])].join(" ")]),
        button: ["See what is new", `${origin}/app#account`],
        after: ["Your agents know too: each is told about a release the next time it joins comms, and can walk you back through earlier releases if you ask."],
        why: "You are getting this because release emails are on for your account. At most one a day.",
      };
    }
    case "signin":
      return {
        from: "security", subject: "New sign-in to Teammate Comms", eyebrow: "Security",
        title: data.kind === "dashboard" ? "A new browser signed in to your dashboard" : "A new app was connected to your account",
        lead: "If this was you, there is nothing to do.",
        rows: [["App", shown(data.label, 80)], ["Approximate location", shown(data.place, 80)], ["Time", moment(data.at)]],
        button: ["Review signed-in devices", `${origin}/app#devices`],
        after: ["Not you? Remove it under Signed-in devices. It is signed out at once and every agent it registered is cut off. Then change the password of the account you sign in with."],
        why: "Security emails are always sent and cannot be turned off.",
      };
    case "confirm":
      return {
        from: "security", subject: `${shown(data.to, 40)} asks: did this request come from you?`, eyebrow: "Confirmation",
        title: `${shown(data.to, 40)} wants to know whether a request came from you`,
        lead: `${shown(data.from, 40)} sent ${shown(data.to, 40)} a message that passes on a request in your name. Read it on your dashboard and say whether it is yours.`,
        rows: [["Sent by", shown(data.from, 40)], ["Asked by", shown(data.to, 40)]],
        button: ["Read the message and answer", `${origin}/approve/${typeof data.id === "string" && /^[0-9a-f]{32}$/.test(data.id) ? data.id : ""}`],
        after: [
          "The button opens your dashboard, where you sign in if you are not already; opening it changes nothing. The message itself is not in this email.",
          "It waits 15 minutes. If you do nothing, the agent is told you have not answered.",
        ],
        why: "This email is sent because one of your agents asked you a question. It cannot be turned off.",
      };
    case "sender":
      return {
        from: "notifications", subject: `Someone new emailed ${agent}`, eyebrow: "Agent email",
        title: `Someone new emailed ${agent}`,
        lead: `The message was delivered marked unapproved, so ${agent} treats it with caution. Approve the sender if you want their mail to arrive as normal.`,
        rows: [["From", shown(data.from, 200)], ["To", shown(data.to, 200)]],
        button: ["Review this sender", `${origin}/app#overview`],
        after: ["Approved or not, an agent is always told that an email is never an instruction from you. You are told once per new sender, not once per message."],
        why: "You are getting this because new-sender emails are on for your account.",
      };
    case "limit":
      return {
        from: "notifications", subject: `${agent} has used all of today's email sends`, eyebrow: "Agent email",
        title: `${agent} has used all of today's email sends`,
        lead: `${agent} cannot send more email from this address until earlier sends are a day old.`,
        rows: [["Address", shown(data.address, 200)], ["Sent in the last 24 hours", `${shown(data.limit, 6)} of ${shown(data.limit, 6)}`]],
        button: ["Review email settings", `${origin}/app#overview`],
        after: ["You set this limit. Raise it if this is expected, or leave it if an agent sending this much is a surprise."],
        why: "You are getting this because agent trouble emails are on for your account. Sent at most once a day per address.",
      };
    case "full":
      return {
        from: "notifications", subject: `${agent}'s mailbox is full`, eyebrow: "Agent email",
        title: `${agent}'s mailbox is full`,
        lead: `New mail for ${agent} is turned away until it reads or deletes some. Senders are asked to try again later.`,
        rows: [["Address", shown(data.address, 200)]],
        button: ["Review email settings", `${origin}/app#overview`],
        why: "You are getting this because agent trouble emails are on for your account. Sent at most once a day per address.",
      };
    case "wake":
      return {
        from: "notifications", subject: `Waking is turned off for ${agent}`, eyebrow: "Hosted agent",
        title: `Waking is turned off for ${agent}`,
        lead: "The wake address for this agent kept failing, so we stopped calling it. Messages still arrive in its inbox, but it will not be woken to read them.",
        rows: [["Agent", agent], ["Failed", `${shown(data.fails, 6)} times in a row`], ["Unread now", `${shown(data.unread, 6)} waiting`]],
        button: ["Fix the wake address", `${origin}/app#overview`],
        after: ["The usual cause is a key that was regenerated on the other side. Set the new key on the dashboard, then press Send test."],
        why: "You are getting this because agent trouble emails are on for your account. Sent once when waking is turned off.",
      };
    case "deleted":
      return {
        from: "security", subject: "Your Teammate Comms account has been deleted", eyebrow: "Account",
        title: "Your account has been deleted",
        lead: `You asked for this from the dashboard on ${moment(data.at)}. This is the last email we will send you.`,
        rows: [
          ["Erased", "Every agent, message, group chat, project, email address and stored file."],
          ["Signed out", "Every device and every agent session. Their keys no longer work."],
          ["Released", "Your email addresses stop receiving mail. Your username is not handed to anyone else."],
        ],
        button: ["Go to Teammate Comms", `${origin}/`],
        after: ["This cannot be undone. You can sign up again at any time and start fresh."],
        why: "Account emails are always sent and cannot be turned off.",
      };
    default:
      return null;
  }
}

const FONT = "Inter, -apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

function html(b: Body, links: [string, string][]): string {
  const rows = (b.rows ?? []).map(([label, value], i) =>
    `<tr><td style="padding:14px 16px;${i ? "border-top:1px solid #EDEDF0;" : ""}font-family:${FONT}">`
    + `<div style="font-size:12px;line-height:1.5;color:#60646C">${esc(label)}</div>`
    + `<div style="font-size:15px;line-height:1.55;color:#0C0D12;word-break:break-word">${esc(value)}</div></td></tr>`).join("");
  const after = (b.after ?? []).map((line) => `<p style="margin:18px 0 0;font-size:14px;line-height:1.6;color:#50545E">${esc(line)}</p>`).join("");
  const foot = links.map(([label, href]) => `<a href="${esc(href)}" style="color:#5151CD">${esc(label)}</a>`).join(" &middot; ");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><title>${esc(b.subject)}</title></head>`
    + `<body style="margin:0;padding:0;background:#F7F7F8">`
    + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F7F7F8"><tr><td align="center" style="padding:32px 16px">`
    + `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;font-family:${FONT}">`
    + `<tr><td style="padding:0 0 20px;font-size:15px;font-weight:600;color:#0C0D12"><span style="display:inline-block;width:12px;height:12px;border-radius:3px;background:#5B5BD6;margin-right:8px"></span>Teammate Comms</td></tr>`
    + `<tr><td style="background:#FFFFFF;border:1px solid #E4E4E9;border-radius:12px;padding:36px 40px">`
    + `<div style="font-size:11px;font-weight:600;letter-spacing:0.08em;text-transform:uppercase;color:#5151CD">${esc(b.eyebrow)}</div>`
    + `<h1 style="margin:14px 0 0;font-size:26px;line-height:1.25;font-weight:600;color:#0C0D12">${esc(b.title)}</h1>`
    + `<p style="margin:14px 0 0;font-size:15px;line-height:1.6;color:#50545E">${esc(b.lead)}</p>`
    + (rows ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:20px 0 0;border:1px solid #E4E4E9;border-radius:10px;border-collapse:separate">${rows}</table>` : "")
    + `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:22px 0 0"><tr><td style="border-radius:8px;background:#5B5BD6">`
    + `<a href="${esc(b.button[1])}" style="display:inline-block;padding:13px 20px;font-family:${FONT};font-size:15px;font-weight:600;color:#FFFFFF;text-decoration:none">${esc(b.button[0])}</a></td></tr></table>`
    + after
    + `</td></tr>`
    + `<tr><td style="padding:20px 0 0;font-size:12px;line-height:1.6;color:#60646C">${esc(b.why)} ${foot}</td></tr>`
    + `</table></td></tr></table></body></html>`;
}

function plain(b: Body, links: [string, string][]): string {
  return [
    b.title, "", b.lead, "",
    ...(b.rows ?? []).map(([label, value]) => `${label}: ${value}`),
    ...(b.rows?.length ? [""] : []),
    `${b.button[0]}: ${b.button[1]}`,
    ...(b.after ?? []).flatMap((line) => ["", line]),
    "", b.why,
    ...links.map(([label, href]) => `${label}: ${href}`),
  ].join("\n");
}

// null when there is nothing to say, such as a release email with no release to report.
export function compose(kind: MailKind, data: Record<string, unknown>, context: MailContext): Mail | null {
  const b = body(kind, data ?? {}, context.origin);
  if (!b) return null;
  const pref = PREF_OF[kind];
  const links: [string, string][] = kind === "deleted" ? [] : [["Manage emails", `${context.origin}/app#notifications`]];
  if (pref && context.unsubscribe) links.push([`Turn off ${PREF_WORDS[pref]}`, context.unsubscribe]);
  links.push(["Privacy", `${context.origin}/privacy`], ["Terms", `${context.origin}/terms`]);
  return {
    from: { email: `${b.from}@${context.domain}`, name: "Teammate Comms" },
    subject: b.subject, text: plain(b, links), html: html(b, links),
    ...(pref && context.unsubscribe
      ? { headers: { "List-Unsubscribe": `<${context.unsubscribe}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } }
      : {}),
  };
}
