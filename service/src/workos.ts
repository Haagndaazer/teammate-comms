const AUTHORIZE = "https://api.workos.com/user_management/authorize";
const AUTHENTICATE = "https://api.workos.com/user_management/authenticate";
const TIMEOUT_MS = 5_000;
const USER_ID = /^[A-Za-z0-9_]{1,128}$/;

export type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export function authorizeUrl(input: { clientId: string; redirectUri: string; state: string; challenge: string }): string {
  const url = new URL(AUTHORIZE);
  url.searchParams.set("client_id", input.clientId);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("provider", "authkit");
  url.searchParams.set("state", input.state);
  url.searchParams.set("code_challenge", input.challenge);
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

function subjectOf(token: unknown): string | null {
  if (typeof token !== "string") return null;
  const middle = token.split(".")[1];
  if (!middle || !/^[A-Za-z0-9_-]+$/.test(middle)) return null;
  try {
    const claims = JSON.parse(atob(middle.replaceAll("-", "+").replaceAll("_", "/"))) as { sub?: unknown };
    return typeof claims.sub === "string" ? claims.sub : null;
  } catch {
    return null;
  }
}

// The signed-in person's WorkOS user id, or null. Nothing else from the reply is kept.
export async function exchange(
  input: { clientId: string; apiKey: string; code: string; verifier: string },
  fetcher: Fetcher = (url, init) => fetch(url, init),
): Promise<string | null> {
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
  return subjectOf(reply.access_token) === id ? id : null;
}
