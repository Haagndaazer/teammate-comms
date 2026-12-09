import { hmacHex, sameText } from "./signed";

const AUTHORIZE = "https://api.workos.com/user_management/authorize";
const AUTHENTICATE = "https://api.workos.com/user_management/authenticate";
const LOGOUT = "https://api.workos.com/user_management/sessions/logout";
const PROVIDER_SESSION = /^session_[A-Za-z0-9]{1,64}$/;
const TIMEOUT_MS = 5_000;
const USER_ID = /^[A-Za-z0-9_]{1,128}$/;

const USERS = "https://api.workos.com/user_management/users";
// WorkOS retries a failed delivery for up to 3 days, and acting on the same event twice changes nothing.
export const EVENT = { toleranceMs: 4 * 86_400_000, bodyMax: 65_536 } as const;

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export function authorizeUrl(input: { clientId: string; redirectUri: string; state: string; challenge: string; fresh?: boolean }): string {
  const url = new URL(AUTHORIZE);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("provider", "authkit");
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (input.fresh) url.searchParams.set("max_age", "0");
  return url.toString();
}

// Where the browser goes to end the sign-in provider's own session, or null when the session id is not one of theirs.
export function logoutUrl(session: string | null, returnTo: string): string | null {
  if (!session || !PROVIDER_SESSION.test(session)) return null;
  const url = new URL(LOGOUT);
  url.searchParams.set("session_id", session);
  url.searchParams.set("return_to", returnTo);
  return url.toString();
}

function claimsOf(token: unknown): { sub?: unknown; sid?: unknown } | null {
  if (typeof token !== "string") return null;
  const middle = token.split(".")[1];
  if (!middle || !/^[A-Za-z0-9_-]+$/.test(middle)) return null;
  try {
    const claims = JSON.parse(atob(middle.replaceAll("-", "+").replaceAll("_", "/"))) as unknown;
    return claims && typeof claims === "object" ? (claims as { sub?: unknown; sid?: unknown }) : null;
  } catch {
    return null;
  }
}

// The signed-in person's WorkOS user id and the provider session to end at sign-out, or null. Nothing else from the reply is kept.
export async function exchange(
  input: { clientId: string; apiKey: string; code: string; verifier: string },
  fetcher: Fetcher = (url, init) => fetch(url, init),
): Promise<{ user: string; session: string | null } | null> {
  if (!input.clientId || !input.apiKey || !/^[A-Za-z0-9._~-]{1,512}$/.test(input.code)) return null;
  let response: Response;
  try {
    response = await fetcher(AUTHENTICATE, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: input.clientId, client_secret: input.apiKey, grant_type: "authorization_code",
        code: input.code, code_verifier: input.verifier,
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  let reply: { user?: { id?: unknown }; access_token?: unknown };
  try {
    reply = (await response.json()) as typeof reply;
  } catch {
    return null;
  }
  const id = reply?.user?.id;
  if (typeof id !== "string" || !USER_ID.test(id)) return null;
  const claims = claimsOf(reply.access_token);
  if (claims?.sub !== id) return null;
  return { user: id, session: typeof claims.sid === "string" && PROVIDER_SESSION.test(claims.sid) ? claims.sid : null };
}

async function ask(url: string, method: string, apiKey: string, fetcher: Fetcher): Promise<Response | null> {
  try {
    return await fetcher(url, { method, headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    return null;
  }
}

// The person's email address, looked up when it is needed and never stored.
export async function userEmail(user: string, apiKey: string, fetcher: Fetcher = (url, init) => fetch(url, init)): Promise<string | null> {
  if (!apiKey || !USER_ID.test(user)) return null;
  const response = await ask(`${USERS}/${user}`, "GET", apiKey, fetcher);
  if (!response?.ok) {
    await response?.body?.cancel().catch(() => undefined);
    return null;
  }
  try {
    const email = ((await response.json()) as { email?: unknown })?.email;
    return typeof email === "string" && /^[^\s@<>,;]{1,64}@[^\s@<>,;]{1,255}$/.test(email) ? email : null;
  } catch {
    return null;
  }
}

// Removes the person's record at the sign-in provider, with their email address and every grant. true when it is gone.
export async function deleteUser(user: string, apiKey: string, fetcher: Fetcher = (url, init) => fetch(url, init)): Promise<boolean> {
  if (!apiKey || !USER_ID.test(user)) return false;
  const response = await ask(`${USERS}/${user}`, "DELETE", apiKey, fetcher);
  await response?.body?.cancel().catch(() => undefined);
  return response !== null && (response.ok || response.status === 404);
}

// Ends an app's grant for this person at the sign-in provider, so it cannot fetch new tokens. true when it is gone.
export async function revokeApp(user: string, client: string, apiKey: string, fetcher: Fetcher = (url, init) => fetch(url, init)): Promise<boolean> {
  if (!apiKey || !USER_ID.test(user) || !client || client.length > 200 || /^\.+$/.test(client)) return false;
  const response = await ask(`${USERS}/${user}/authorized_applications/${encodeURIComponent(client)}`, "DELETE", apiKey, fetcher);
  await response?.body?.cancel().catch(() => undefined);
  return response !== null && (response.ok || response.status === 404);
}

// A signed WorkOS event saying a user was deleted: that user's id. "other" for any other signed event, null when the signature does not hold.
export async function deletedUser(body: string, header: string | null, secret: string | undefined, now: number): Promise<string | "other" | null> {
  if (!secret || !header || body.length > EVENT.bodyMax) return null;
  const fields = new Map(header.split(",").map((part) => part.trim().split("=", 2) as [string, string]));
  const at = fields.get("t") ?? "";
  const given = fields.get("v1") ?? "";
  if (!/^\d{10,16}$/.test(at) || !/^[0-9a-f]{64}$/.test(given)) return null;
  if (Math.abs(now - Number(at)) > EVENT.toleranceMs) return null;
  if (!sameText(await hmacHex(secret, `${at}.${body}`), given)) return null;
  let event: { event?: unknown; data?: { id?: unknown } };
  try {
    event = JSON.parse(body) as typeof event;
  } catch {
    return "other";
  }
  const id = event?.data?.id;
  return event?.event === "user.deleted" && typeof id === "string" && USER_ID.test(id) ? id : "other";
}
