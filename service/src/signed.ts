export const SIGNING_KEY_MIN_CHARS = 43;
const MAX_CHARS = 2_048;
const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function fromBase64Url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return null;
  try {
    return Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

async function hmacKey(secret: unknown): Promise<CryptoKey | null> {
  if (typeof secret !== "string" || secret.length < SIGNING_KEY_MIN_CHARS) return null;
  return crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function usable(secret: unknown): Promise<boolean> {
  return (await hmacKey(secret)) !== null;
}

export function randomToken(bytes = 32): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Base64Url(text: string): Promise<string> {
  return toBase64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
}

export function sameText(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return diff === 0;
}

// "<prefix>.<payload>.<signature>". The prefix keeps one kind of signed value from being accepted as another.
export async function sign(prefix: string, secret: unknown, claims: Record<string, unknown>): Promise<string | null> {
  const key = await hmacKey(secret);
  if (!key) return null;
  const signed = `${prefix}.${toBase64Url(encoder.encode(JSON.stringify(claims)))}`;
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(signed)));
  return `${signed}.${toBase64Url(signature)}`;
}

export async function verify(prefix: string, secrets: unknown[], value: unknown): Promise<Record<string, unknown> | null> {
  if (typeof value !== "string" || value.length > MAX_CHARS) return null;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== prefix) return null;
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
  try {
    const claims = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(payload)) as unknown;
    return claims && typeof claims === "object" && !Array.isArray(claims) ? (claims as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const out = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(text)));
  return [...out].map((b) => b.toString(16).padStart(2, "0")).join("");
}
