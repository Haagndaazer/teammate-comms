import PostalMime from "postal-mime";
import { MAIL, validUsername, type Outcome } from "./email-store";
import { STAGING_SUFFIX } from "./stage";

// Thrown when a mailbox is full or over its rate: the sending server tries again, and nothing is wrong with the service.
export class RetryLater extends Error {}

export interface InboundMessage {
  to: string;
  from?: string;
  rawSize: number;
  raw: ReadableStream<Uint8Array> | ArrayBuffer;
  setReject(reason: string): void;
  forward?(to: string): Promise<unknown>;
}

// Mail for the people who run the service, not for an agent.
export const OPERATOR_BOXES = ["privacy", "abuse", "security", "legal", "postmaster"] as const;

export interface OperatorMail {
  box: string;
  from: string;
  subject: string;
  text: string;
}

export interface Parsed {
  to: string;
  rawSize: number;
  headers: { key: string; value: string }[];
  parsedFrom: string;
  subject: string;
  text: string;
  html: string;
  attachments: { name: string; type: string; bytes: ArrayBuffer }[];
}

export interface MailParts {
  domain: string;
  suffix?: string;
  lookup(username: string): Promise<string | null>;
  knows?(account: string, to: string): Promise<boolean>;
  receive(account: string, mail: Parsed): Promise<Outcome>;
  parse?: (raw: ReadableStream<Uint8Array> | ArrayBuffer) => Promise<Omit<Parsed, "to" | "rawSize">>;
  now?: () => number;
  // Where operator mail goes: forwarded to a mailbox, handed to an agent's inbox, or both.
  operator?: { forwardTo?: string; deliver?(mail: OperatorMail): Promise<boolean> };
}

const MISS_MS = 60_000;
const misses = new Map<string, number>();

// The local part of an address on this mail domain, without its +tag and without the stage's suffix, or null.
function baseLocal(to: unknown, domain: string, suffix = ""): string | null {
  if (typeof to !== "string" || to.length > 254 || !domain) return null;
  const text = to.trim().toLowerCase();
  const at = text.lastIndexOf("@");
  if (at < 1 || text.slice(at + 1) !== domain.toLowerCase()) return null;
  const base = text.slice(0, at).split("+")[0]!;
  return suffix && base.endsWith(suffix) ? base.slice(0, -suffix.length) : base;
}

// Whether an address on this mail domain belongs to staging: production hands such mail over.
export function forStaging(to: unknown, domain: string): boolean {
  const base = baseLocal(to, domain);
  return base !== null && base.length > STAGING_SUFFIX.length && base.endsWith(STAGING_SUFFIX);
}

// The operator mailbox a recipient address names on this mail domain, or null.
export function operatorBox(to: unknown, domain: string, suffix = ""): string | null {
  const local = baseLocal(to, domain, suffix);
  return local !== null && (OPERATOR_BOXES as readonly string[]).includes(local) ? local : null;
}

async function receiveOperatorMail(message: InboundMessage, parts: MailParts, box: string): Promise<void> {
  const to = parts.operator ?? {};
  if (!to.forwardTo && !to.deliver) return message.setReject("no such address");
  let body: Omit<Parsed, "to" | "rawSize"> | null = null;
  if (message.rawSize <= MAIL.rawBytes) {
    try {
      body = await (parts.parse ?? parseMime)(message.raw);
    } catch {
      body = null;
    }
  }
  let reached = false;
  let unforwarded = "";
  if (to.forwardTo && message.forward) {
    try {
      await message.forward(to.forwardTo);
      reached = true;
    } catch (e) {
      unforwarded = e instanceof Error ? e.message.slice(0, 200) : "unknown error";
      console.log(`operator mail forward failed: ${unforwarded}`);
    }
  }
  if (to.deliver) {
    const mail = {
      box, from: message.from || body?.parsedFrom || "unknown", subject: body?.subject ?? "",
      text: (body ? body.text : "(This email was too large or too damaged to show here.)")
        + (unforwarded ? `\n\n(Forwarding this email to the operator's own mailbox failed: ${unforwarded}. Tell the operator.)` : ""),
    };
    try {
      reached = (await to.deliver(mail)) || reached;
    } catch {
      reached = reached || false;
    }
  }
  if (!reached) throw new Error("operator mail could not be delivered; the sender is asked to retry");
}

// The username a recipient address names on this mail domain, or null.
export function usernameOf(to: unknown, domain: string, suffix = ""): string | null {
  const base = baseLocal(to, domain, suffix);
  if (base === null) return null;
  const hyphen = base.lastIndexOf("-");
  if (hyphen < 1) return null;
  const username = base.slice(hyphen + 1);
  return validUsername(username) ? username : null;
}

function toBuffer(content: unknown): ArrayBuffer {
  if (content instanceof ArrayBuffer) return content;
  if (ArrayBuffer.isView(content)) return content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength) as ArrayBuffer;
  return new TextEncoder().encode(typeof content === "string" ? content : "").buffer as ArrayBuffer;
}

async function parseMime(raw: ReadableStream<Uint8Array> | ArrayBuffer): Promise<Omit<Parsed, "to" | "rawSize">> {
  const parsed = await PostalMime.parse(raw);
  return {
    headers: (parsed.headers ?? []).map((h) => ({ key: String(h.key).toLowerCase(), value: String(h.value) })),
    parsedFrom: parsed.from?.address ?? "",
    subject: parsed.subject ?? "",
    text: parsed.text ?? "",
    html: parsed.html ?? "",
    attachments: (parsed.attachments ?? []).map((a) => ({ name: a.filename ?? "", type: a.mimeType ?? "", bytes: toBuffer(a.content) })),
  };
}

// Handles one incoming message. A refused message is rejected to the sending server; a throw asks it to try again later.
export async function receiveMail(message: InboundMessage, parts: MailParts): Promise<void> {
  const now = (parts.now ?? Date.now)();
  const box = operatorBox(message.to, parts.domain, parts.suffix);
  if (box) return receiveOperatorMail(message, parts, box);
  const username = usernameOf(message.to, parts.domain, parts.suffix);
  if (!username) return message.setReject("no such address");
  if ((misses.get(username) ?? 0) > now) return message.setReject("no such address");
  const account = await parts.lookup(username);
  if (!account) {
    if (misses.size > 5_000) misses.clear();
    misses.set(username, now + MISS_MS);
    return message.setReject("no such address");
  }
  if (parts.knows && !(await parts.knows(account, message.to))) return message.setReject("no such address");
  const empty = { headers: [], parsedFrom: "", subject: "", text: "", html: "", attachments: [] };
  const small = message.rawSize <= MAIL.rawBytes;
  let body: Omit<Parsed, "to" | "rawSize"> = empty;
  const raw = small && !(message.raw instanceof ArrayBuffer) ? await new Response(message.raw).arrayBuffer() : message.raw;
  try {
    if (small) body = await (parts.parse ?? parseMime)(raw);
  } catch {
    return message.setReject("this email could not be read");
  }
  const outcome = await parts.receive(account, { to: message.to, rawSize: message.rawSize, ...body });
  if ("reject" in outcome) return message.setReject(outcome.reject);
  if ("retry" in outcome) throw new RetryLater(`mailbox asks the sender to retry: ${outcome.retry}`);
}

export const forgetMisses = () => misses.clear();
