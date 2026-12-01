import PostalMime from "postal-mime";
import { MAIL, validUsername, type Outcome } from "./email-store";

export interface InboundMessage {
  to: string;
  rawSize: number;
  raw: ReadableStream<Uint8Array> | ArrayBuffer;
  setReject(reason: string): void;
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
  lookup(username: string): Promise<string | null>;
  knows?(account: string, to: string): Promise<boolean>;
  receive(account: string, mail: Parsed): Promise<Outcome>;
  parse?: (raw: ReadableStream<Uint8Array> | ArrayBuffer) => Promise<Omit<Parsed, "to" | "rawSize">>;
  now?: () => number;
}

const MISS_MS = 60_000;
const misses = new Map<string, number>();

// The username a recipient address names on this mail domain, or null.
export function usernameOf(to: unknown, domain: string): string | null {
  if (typeof to !== "string" || to.length > 254) return null;
  const text = to.trim().toLowerCase();
  const at = text.lastIndexOf("@");
  if (at < 1 || !domain || text.slice(at + 1) !== domain.toLowerCase()) return null;
  const base = text.slice(0, at).split("+")[0]!;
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
  const username = usernameOf(message.to, parts.domain);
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
  const body = small ? await (parts.parse ?? parseMime)(message.raw) : empty;
  const outcome = await parts.receive(account, { to: message.to, rawSize: message.rawSize, ...body });
  if ("reject" in outcome) return message.setReject(outcome.reject);
  if ("retry" in outcome) throw new Error(`mailbox asks the sender to retry: ${outcome.retry}`);
}

export const forgetMisses = () => misses.clear();
