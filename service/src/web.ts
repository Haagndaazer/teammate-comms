import { uuidv5 } from "./auth";
import {
  clearCookie, mintSession, mintState, pkce, readCookie, readSession, readState, safeNext, setCookie, shouldReissue,
  DEVICE_COOKIE, DEVICE_SECONDS, FRESH_COOKIE, SESSION_COOKIE, SESSION_SECONDS, STATE_COOKIE, STATE_SECONDS, type Session,
} from "./session";
import { MAIL_PREFS, prefWords } from "./mails";
import { sameText, usable, verify } from "./signed";
import { describeRequest, newSignInId, type Seen } from "./signin";
import type { Stage, StageEnv } from "./stage";
import { authorizeUrl, exchange, logoutUrl, type Fetcher } from "./workos";

export const HTML_HEADERS: Record<string, string> = {
  "content-security-policy": "default-src 'self'; base-uri 'none'; form-action 'self'; object-src 'none'; frame-ancestors 'none'",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

const ACTIONS = new Set([
  "user", "agents/remove", "agents/move", "projects/set", "projects/delete", "groups/delete", "groups/topic", "groups/remove-member",
  "approvals/decide", "approvals/deny-all", "vouches/end", "wake/set", "wake/clear", "wake/test", "sessions/revoke", "signins/revoke",
  "email/username", "email/address-create", "email/address-delete", "email/settings", "email/approve-sender", "account/delete", "notifications",
]);
const BODY_BYTES = 16_384;

export interface WebParts {
  dashboard(env: StageEnv, accountId: string, action: string, input: Record<string, unknown>): Promise<unknown>;
  validAfter(env: StageEnv, accountId: string, signIn: string | null): Promise<number>;
  signOut?(env: StageEnv, accountId: string, signIn: string | null): Promise<void>;
  // Notes a dashboard sign-in. revoked: the person removed this browser, so it must be noted afresh.
  signedIn?(env: StageEnv, accountId: string, about: Seen & { id: string; subject: string }): Promise<{ revoked: boolean }>;
  asset(env: StageEnv, request: Request, path: string): Promise<Response>;
  // Turns one kind of email off for the account a signed link names. true when it is off.
  unsubscribe?(env: StageEnv, id: string, pref: string): Promise<boolean>;
  fetcher?: Fetcher;
  version: string;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers },
  });
}

function redirect(to: string, cookies: string[] = []): Response {
  const headers = new Headers({ location: to, ...HTML_HEADERS });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 302, headers });
}

function page(status: number, title: string, text: string, button: string | null = null, link: [string, string] = ["Manage emails on the dashboard", "/app#notifications"]): Response {
  const safe = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`
    + `<meta name="robots" content="noindex"><title>${safe(title)} · Teammate Comms</title><link rel="stylesheet" href="/app.css"></head>`
    + `<body class="landing"><main><p class="mark">Teammate Comms</p><h1>${safe(title)}</h1><p class="lede">${safe(text)}</p>`
    + (button ? `<form method="post"><p class="actions"><button type="submit" class="primary">${safe(button)}</button></p></form>` : "")
    + `<p class="actions"><a class="button" href="${safe(link[1])}">${safe(link[0])}</a></p></main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", ...HTML_HEADERS } });
}

// Why a state-changing request is refused, or null when it may proceed.
export function refuseWrite(request: Request, stage: Stage): string | null {
  if (request.method !== "POST") return "use POST";
  if (request.headers.get("origin") !== stage.origin) return "this request did not come from the dashboard";
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") return "this request did not come from the dashboard";
  if (request.headers.get("x-teammate-comms") !== "1") return "this request did not come from the dashboard";
  if (!(request.headers.get("content-type") ?? "").toLowerCase().startsWith("application/json")) return "send JSON";
  return null;
}

async function readBody(request: Request): Promise<Record<string, unknown> | null> {
  const length = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(length) || length > BODY_BYTES) return null;
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = request.body?.getReader();
    while (reader) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      size += value.length;
      if (size > BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, at);
      at += chunk.length;
    }
    const text = new TextDecoder().decode(bytes);
    const body = text ? (JSON.parse(text) as unknown) : {};
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

// "ended" is a session this account signed out: its browser must sign in afresh, not be let back in by the sign-in provider.
async function sessionOf(request: Request, env: StageEnv, stage: Stage, parts: WebParts, now: number): Promise<{ session: Session; cookie: string | null } | "ended" | null> {
  const value = readCookie(request.headers.get("cookie"), SESSION_COOKIE);
  const session = await readSession([env.SESSION_KEY, env.SESSION_KEY_PREVIOUS], stage.name, value, now);
  if (!session) return null;
  if (session.issuedAt < (await parts.validAfter(env, session.account, session.signIn))) return "ended";
  if (!shouldReissue(session, now)) return { session, cookie: null };
  const fresh = await mintSession(env.SESSION_KEY, stage.name, session.account, session.signedInAt, now, session.signIn, session.provider);
  return { session, cookie: fresh ? setCookie(SESSION_COOKIE, fresh, SESSION_SECONDS) : null };
}

// Where the browser goes after signing out: the sign-in provider's sign-out when its session is known, so the next sign-in asks who you are.
const leaveUrl = (session: Session | null, stage: Stage) => logoutUrl(session?.provider ?? null, `${stage.origin}/`) ?? "/";

const leaving = () => [clearCookie(SESSION_COOKIE), setCookie(FRESH_COOKIE, "1", DEVICE_SECONDS)];

// Handles the dashboard's routes. null means the path is not one of them.
export async function serveWeb(request: Request, env: StageEnv, stage: Stage, parts: WebParts): Promise<Response | null> {
  const url = new URL(request.url);
  const path = url.pathname;
  const web = path.startsWith("/auth/") || path.startsWith("/api/") || path.startsWith("/approve/") || path === "/unsubscribe";
  if (!web) return null;
  const now = Math.floor(Date.now() / 1000);
  const ready = stage.issuer !== null && (await usable(env.SESSION_KEY)) && Boolean(env.WORKOS_CLIENT_ID) && Boolean(env.WORKOS_API_KEY);
  if (!ready) return json({ error: "the dashboard is not set up on this stage" }, 503);

  if (path === "/unsubscribe") {
    if (request.method !== "GET" && request.method !== "POST") return json({ error: "use GET or POST" }, 405);
    const claims = await verify("unsub", [env.SESSION_KEY, env.SESSION_KEY_PREVIOUS], url.searchParams.get("t"));
    const expires = typeof claims?.e === "number" && Number.isFinite(claims.e) ? claims.e : 0;
    if (claims && expires <= now) {
      return page(410, "This link has expired", "Unsubscribe links work for one year. You can change which emails you get in the notification settings on the dashboard.");
    }
    const pref = MAIL_PREFS.find((p) => p === claims?.k);
    const id = typeof claims?.d === "string" && /^[0-9a-f]{64}$/.test(claims.d) ? claims.d : null;
    if (!pref || !id || claims?.s !== stage.name || !parts.unsubscribe) {
      return page(400, "This link is not valid", "Sign in to the dashboard to choose which emails you get.");
    }
    const words = prefWords(pref);
    if (request.method === "GET") return page(200, `Turn off ${words}?`, "You can turn them back on at any time on the dashboard.", `Turn off ${words}`);
    const off = await parts.unsubscribe(env, id, pref).catch(() => false);
    return off
      ? page(200, `You will get no more ${words}`, "You can turn them back on at any time on the dashboard.")
      : page(500, "That did not work", "Try again in a moment, or turn them off on the dashboard.");
  }

  if (path === "/auth/login" && request.method === "GET") {
    const made = await pkce();
    const state = await mintState(env.SESSION_KEY, stage.name, { state: made.state, verifier: made.verifier, next: safeNext(url.searchParams.get("next")) }, now);
    if (!state) return json({ error: "the dashboard is not set up on this stage" }, 503);
    return redirect(
      authorizeUrl({ clientId: env.WORKOS_CLIENT_ID!, redirectUri: `${stage.origin}/auth/callback`, state: made.state, challenge: made.challenge, fresh: readCookie(request.headers.get("cookie"), FRESH_COOKIE) !== null }),
      [setCookie(STATE_COOKIE, state, STATE_SECONDS)],
    );
  }

  if (path === "/auth/callback" && request.method === "GET") {
    const failed = page(
      400, "Sign-in did not finish",
      "You are not signed in and nothing was changed. This happens when the sign-in page was left open for more than 10 minutes, or was opened in two tabs. Start again.",
      null, ["Sign in to Comms", "/auth/login"],
    );
    failed.headers.append("set-cookie", clearCookie(STATE_COOKIE));
    const saved = await readState([env.SESSION_KEY, env.SESSION_KEY_PREVIOUS], stage.name, readCookie(request.headers.get("cookie"), STATE_COOKIE), now);
    const given = url.searchParams.get("state") ?? "";
    const code = url.searchParams.get("code") ?? "";
    if (!saved || url.searchParams.has("error") || !given || !sameText(given, saved.state)) return failed;
    const who = await exchange({ clientId: env.WORKOS_CLIENT_ID!, apiKey: env.WORKOS_API_KEY!, code, verifier: saved.verifier }, parts.fetcher);
    if (!who) return failed;
    const user = who.user;
    const account = await uuidv5(`${stage.issuer}|${user}`);
    const known = readCookie(request.headers.get("cookie"), DEVICE_COOKIE);
    const note = (id: string) => parts.signedIn?.(env, account, { id, subject: user, ...describeRequest(request) }).catch(() => undefined);
    let signIn = known && /^[0-9a-f]{32}$/.test(known) ? known : newSignInId();
    if ((await note(signIn))?.revoked) {
      signIn = newSignInId();
      await note(signIn);
    }
    const session = await mintSession(env.SESSION_KEY, stage.name, account, now, now, signIn, who.session);
    if (!session) return failed;
    return redirect(saved.next, [
      clearCookie(STATE_COOKIE), setCookie(SESSION_COOKIE, session, SESSION_SECONDS), setCookie(DEVICE_COOKIE, signIn, DEVICE_SECONDS), clearCookie(FRESH_COOKIE),
    ]);
  }

  if (path === "/auth/logout") {
    const refusal = refuseWrite(request, stage);
    if (refusal) return json({ error: refusal }, 403);
    const held = await readSession([env.SESSION_KEY, env.SESSION_KEY_PREVIOUS], stage.name, readCookie(request.headers.get("cookie"), SESSION_COOKIE), now);
    if (held && parts.signOut) await parts.signOut(env, held.account, held.signIn).catch(() => undefined);
    const answer = json({ ok: true, leave: leaveUrl(held, stage) });
    for (const cookie of leaving()) answer.headers.append("set-cookie", cookie);
    return answer;
  }

  const held = await sessionOf(request, env, stage, parts, now);
  const found = held === "ended" ? null : held;
  const afresh = held === "ended" ? [clearCookie(SESSION_COOKIE), setCookie(FRESH_COOKIE, "1", DEVICE_SECONDS)] : [];
  const extra: Record<string, string> = found?.cookie ? { "set-cookie": found.cookie } : {};

  const approve = /^\/approve\/([0-9a-f]{32})$/.exec(path);
  if (approve && request.method === "GET") {
    if (!found) return redirect(`/auth/login?next=${encodeURIComponent(path)}`, afresh);
    const waiting = (await parts.dashboard(env, found.session.account, "approval", { id: approve[1] })) as { error?: string };
    if (waiting?.error) {
      return page(
        410, "This request is no longer waiting",
        "It was already answered, or its 15 minutes ran out. If it is still needed, the agent that asked can ask again.",
        null, ["Open the dashboard", "/app"],
      );
    }
    return redirect("/app#approvals", found.cookie ? [found.cookie] : []);
  }

  if (!path.startsWith("/api/")) return json({ error: "not found" }, 404);
  if (!found) {
    const refused = json({ error: "sign in to use the dashboard" }, 401);
    for (const cookie of afresh) refused.headers.append("set-cookie", cookie);
    return refused;
  }
  const account = found.session.account;
  const about = { account, stage: stage.name, version: parts.version };

  if (request.method === "GET" && path === "/api/export") {
    const data = await parts.dashboard(env, account, "export", {});
    return json({ ...about, ...(data as object) }, 200, { ...extra, "content-disposition": 'attachment; filename="teammate-comms-export.json"' });
  }
  if (request.method === "GET" && path === "/api/state") {
    return json({ ...about, ...((await parts.dashboard(env, account, "state", { signin: found.session.signIn })) as object) }, 200, extra);
  }
  const one = /^\/api\/approval\/([0-9a-f]{32})$/.exec(path);
  if (request.method === "GET" && one) {
    const view = (await parts.dashboard(env, account, "approval", { id: one[1] })) as { error?: string };
    return view.error ? json({ error: view.error }, 404, extra) : json({ ...about, ...view }, 200, extra);
  }

  const action = path.slice("/api/".length);
  if (!ACTIONS.has(action)) return json({ error: "not found" }, 404, extra);
  const refusal = refuseWrite(request, stage);
  if (refusal) return json({ error: refusal }, 403, extra);
  const body = await readBody(request);
  if (!body) return json({ error: "send a JSON object of at most 16 KB" }, 400, extra);
  const done = (await parts.dashboard(env, account, action, body)) as { error?: string };
  const own = action === "signins/revoke" && body.id === found.session.signIn;
  const left = (action === "sessions/revoke" || action === "account/delete" || own) && !done?.error;
  const answer = done && typeof done.error === "string"
    ? json({ error: done.error }, 400, extra)
    : json(left ? { ...done, leave: action === "account/delete" ? "/" : leaveUrl(found.session, stage) } : done ?? {}, 200, left ? {} : extra);
  if (left) for (const cookie of leaving()) answer.headers.append("set-cookie", cookie);
  if (action === "account/delete" && !done?.error) answer.headers.append("set-cookie", clearCookie(DEVICE_COOKIE));
  return answer;
}
