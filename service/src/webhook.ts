import { hmacHex } from "./signed";
import type { Fetcher } from "./workos";

export const WEBHOOK = {
  addressChars: 500,
  timeoutMs: 5_000,
  challengeBytes: 1_024,
  perAccount: 5,
  minGapMs: 60_000,
  retryMs: 60_000,
  failuresToStop: 5,
  perDay: 1_000,
  challengesPerHour: 20,
  keyChars: 512,
  userAgent: "TeammateComms-Wake/1 (+https://teammatecomms.app; abuse: abuse@teammatecomms.app)",
} as const;

const OWN = "teammatecomms.app";

// The cleaned address, or why it is refused. The host is judged as the URL parser reads it.
export function checkAddress(value: unknown): { address: string; host: string } | { error: string } {
  if (typeof value !== "string" || !value.trim() || value.length > WEBHOOK.addressChars) {
    return { error: `the address must be an https address of at most ${WEBHOOK.addressChars} characters` };
  }
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return { error: "that is not a web address" };
  }
  if (url.protocol !== "https:") return { error: "the address must start with https://" };
  if (url.username || url.password) return { error: "the address must not contain a user name or password" };
  if (url.port && url.port !== "443") return { error: "the address must use the standard https port" };
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  const labels = host.split(".");
  const last = labels[labels.length - 1] ?? "";
  if (labels.length < 2 || labels.some((l) => !l) || !/^[a-z][a-z0-9-]*$/.test(last) || host.startsWith("[")) {
    return { error: "the address must use a public host name, not a number or a single word" };
  }
  if (["localhost", "local", "internal", "lan", "home", "test", "invalid", "example", "arpa", "corp", "intranet", "localdomain", "onion"].includes(last) || host === OWN || host.endsWith(`.${OWN}`)) {
    return { error: "that host cannot be used as a wake address" };
  }
  url.hash = "";
  return { address: url.toString(), host };
}

// A receiver's own key, for one that cannot answer a signed check, as pasted: with or without "Authorization: Bearer". null when it is not usable.
export function checkKey(given: unknown): string | null {
  const value = typeof given === "string" ? given.trim().replace(/^authorization\s*:\s*/i, "").replace(/^bearer\s+/i, "").trim() : given;
  return typeof value === "string" && value.length >= 8 && value.length <= WEBHOOK.keyChars && /^[\x21-\x7e]+$/.test(value) ? value : null;
}

export interface WakeBody {
  id: string;
  agent: string;
  unread: number;
  latest: number;
  urgent: boolean;
  from: string[];
}

async function post(fetcher: Fetcher, address: string, secret: string, body: string, now: number, bearer = false): Promise<Response | null> {
  const time = String(Math.floor(now / 1000));
  try {
    return await fetcher(address, {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/json",
        "user-agent": WEBHOOK.userAgent,
        ...(bearer
          ? { authorization: `Bearer ${secret}` }
          : { "x-teammate-comms-time": time, "x-teammate-comms-signature": await hmacHex(secret, `${time}.${body}`) }),
      },
      body,
      signal: AbortSignal.timeout(WEBHOOK.timeoutMs),
    });
  } catch {
    return null;
  }
}

// true when the receiver answered 2xx. A redirect, another status, a timeout or an error is a failure.
// With bearer, the secret is the receiver's own key and the request says in words what to do, for a receiver that starts an agent.
export async function deliver(fetcher: Fetcher, address: string, secret: string, body: WakeBody, now: number, bearer = false): Promise<boolean> {
  const words = body.id === "test"
    ? "This is a test from your user's Teammate Comms dashboard. There is nothing to read and nothing to do."
    : `Check your Teammate Comms inbox as ${body.agent}: call the comms inbox tool with agent ${body.agent} and no key. Do not register again.`;
  const note = bearer ? { note: words } : {};
  const response = await post(fetcher, address, secret, JSON.stringify({ type: "wake", ...note, ...body }), now, bearer);
  if (!response) return false;
  await response.body?.cancel().catch(() => undefined);
  return response.status >= 200 && response.status < 300;
}

// What a receiver must send back to a verify request: only someone holding the signing secret can compute it.
export const proofOf = (secret: string, token: string) => hmacHex(secret, `verify.${token}`);

// Proves the receiver expects these requests: it must answer 2xx with the proof in the first kilobyte of its reply.
export async function challenge(fetcher: Fetcher, address: string, secret: string, token: string, now: number): Promise<boolean> {
  const response = await post(fetcher, address, secret, JSON.stringify({ type: "verify", token }), now);
  if (!response) return false;
  if (response.status < 200 || response.status >= 300 || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    return false;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < WEBHOOK.challengeBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value.slice(0, WEBHOOK.challengeBytes - size));
      size += value.length;
    }
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.length;
  }
  return new TextDecoder().decode(all).includes(await proofOf(secret, token));
}
