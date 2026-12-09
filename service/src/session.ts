import { randomToken, sha256Base64Url, sign, verify } from "./signed";

export const SESSION_COOKIE = "__Host-tc_session";
export const STATE_COOKIE = "__Host-tc_state";
export const DEVICE_COOKIE = "__Host-tc_device";
export const FRESH_COOKIE = "__Host-tc_fresh";
export const DEVICE_SECONDS = 400 * 86_400;
export const SESSION_SECONDS = 86_400;
export const REISSUE_AFTER_SECONDS = 3_600;
export const SIGN_IN_SECONDS = 7 * 86_400;
export const STATE_SECONDS = 600;
const SESSION_PREFIX = "tcs1";
const STATE_PREFIX = "tcs0";

export interface Session {
  account: string;
  issuedAt: number;
  signedInAt: number;
  signIn: string | null;
  provider: string | null;
}

export interface SignInState {
  state: string;
  verifier: string;
  next: string;
}

const whole = (value: unknown): value is number => Number.isInteger(value) && (value as number) > 0;

export async function mintSession(
  secret: unknown, stage: string, account: string, signedInAt: number, now: number, signIn: string | null = null, provider: string | null = null,
): Promise<string | null> {
  const expires = Math.min(now + SESSION_SECONDS, signedInAt + SIGN_IN_SECONDS);
  return sign(SESSION_PREFIX, secret, {
    v: 1, s: stage, a: account, i: Math.floor(now), o: Math.floor(signedInAt), e: Math.floor(expires), ...(signIn ? { d: signIn } : {}), ...(provider ? { p: provider } : {}),
  });
}

export async function readSession(secrets: unknown[], stage: string, value: unknown, now: number): Promise<Session | null> {
  const claims = await verify(SESSION_PREFIX, secrets, value);
  if (!claims || claims.v !== 1 || claims.s !== stage) return null;
  const { a, i, o, e, d, p } = claims;
  if (typeof a !== "string" || !a || !whole(i) || !whole(o) || !whole(e)) return null;
  if (e <= now || i > now + 60 || o > i || now > o + SIGN_IN_SECONDS) return null;
  return { account: a, issuedAt: i, signedInAt: o, signIn: typeof d === "string" && /^[0-9a-f]{32}$/.test(d) ? d : null,
    provider: typeof p === "string" && /^session_[A-Za-z0-9]{1,64}$/.test(p) ? p : null,
  };
}

export const shouldReissue = (session: Session, now: number) => now - session.issuedAt > REISSUE_AFTER_SECONDS;

export async function mintState(secret: unknown, stage: string, state: SignInState, now: number): Promise<string | null> {
  return sign(STATE_PREFIX, secret, { v: 1, s: stage, t: state.state, c: state.verifier, n: state.next, e: Math.floor(now) + STATE_SECONDS });
}

export async function readState(secrets: unknown[], stage: string, value: unknown, now: number): Promise<SignInState | null> {
  const claims = await verify(STATE_PREFIX, secrets, value);
  if (!claims || claims.v !== 1 || claims.s !== stage) return null;
  const { t, c, n, e } = claims;
  if (typeof t !== "string" || typeof c !== "string" || typeof n !== "string" || !whole(e) || e <= now) return null;
  return { state: t, verifier: c, next: safeNext(n) };
}

// Only these two places may be returned to after signing in.
export function safeNext(value: unknown): string {
  return typeof value === "string" && /^\/approve\/[0-9a-f]{32}$/.test(value) ? value : "/app";
}

export async function pkce(): Promise<{ verifier: string; challenge: string; state: string }> {
  const verifier = randomToken(48);
  return { verifier, challenge: await sha256Base64Url(verifier), state: randomToken(24) };
}

export function setCookie(name: string, value: string, maxAge: number): string {
  return `${name}=${value}; Path=/; Max-Age=${Math.floor(maxAge)}; HttpOnly; Secure; SameSite=Lax`;
}

export const clearCookie = (name: string) => `${name}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;

export function readCookie(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim() || null;
  }
  return null;
}
