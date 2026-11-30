export const TICKET_PREFIX = "tcl1";
export const TICKET_SECONDS = 7 * 86_400;
export const TICKET_MAX_CHARS = 1_024;
export const LINK_KEY_MIN_CHARS = 43;

export interface TicketClaims {
  stage: string;
  account: string;
  agent: string;
  instance: string;
}

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return null;
  try {
    const raw = atob(text.replaceAll("-", "+").replaceAll("_", "/"));
    return Uint8Array.from(raw, (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function hmacKey(secret: unknown): Promise<CryptoKey | null> {
  if (typeof secret !== "string" || secret.length < LINK_KEY_MIN_CHARS) return null;
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function canIssue(secret: unknown): Promise<boolean> {
  return (await hmacKey(secret)) !== null;
}

// null when this stage has no usable signing key.
export async function mintTicket(secret: unknown, claims: TicketClaims, nowSeconds: number): Promise<string | null> {
  const key = await hmacKey(secret);
  if (!key) return null;
  const payload = toBase64Url(encoder.encode(JSON.stringify({
    v: 1, s: claims.stage, a: claims.account, n: claims.agent, i: claims.instance, e: Math.floor(nowSeconds) + TICKET_SECONDS,
  })));
  const signed = `${TICKET_PREFIX}.${payload}`;
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signed)));
  return `${signed}.${toBase64Url(signature)}`;
}

// The claims when the ticket was signed by one of the given keys for this stage and has not expired.
export async function readTicket(secrets: unknown[], stage: string, ticket: unknown, nowSeconds: number): Promise<TicketClaims | null> {
  if (typeof ticket !== "string" || ticket.length > TICKET_MAX_CHARS) return null;
  const parts = ticket.split(".");
  if (parts.length !== 3 || parts[0] !== TICKET_PREFIX) return null;
  const signature = fromBase64Url(parts[2]!);
  const payload = fromBase64Url(parts[1]!);
  if (!signature || !payload) return null;
  const signed = encoder.encode(`${parts[0]}.${parts[1]}`);
  let good = false;
  for (const secret of secrets) {
    const key = await hmacKey(secret);
    if (key && (await crypto.subtle.verify("HMAC", key, signature, signed))) good = true;
  }
  if (!good) return null;
  let claims: Record<string, unknown>;
  try {
    claims = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payload));
  } catch {
    return null;
  }
  const { v, s, a, n, i, e } = claims ?? {};
  if (v !== 1 || s !== stage) return null;
  if (typeof a !== "string" || typeof n !== "string" || typeof i !== "string" || !a || !n || !i) return null;
  if (!Number.isInteger(e) || (e as number) <= nowSeconds || (e as number) > nowSeconds + TICKET_SECONDS + 60) return null;
  return { stage, account: a, agent: n, instance: i };
}
