import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp, withHsts } from "../src/app";
import { uuidv5 } from "../src/auth";
import { DEVICE_COOKIE, FRESH_COOKIE, mintSession, SESSION_COOKIE, STATE_COOKIE } from "../src/session";
import { sign } from "../src/signed";
import type { StageEnv } from "../src/stage";
import type { Fetcher } from "../src/workos";

const ORIGIN = "https://staging.teammatecomms.app";
const ISSUER = "https://issuer.example";
const KEY = "k".repeat(48);
const env: StageEnv = {
  STAGE: "staging", PUBLIC_ORIGIN: ORIGIN, MCP_RESOURCE: `${ORIGIN}/mcp`, AUTH_ISSUER: ISSUER,
  SESSION_KEY: KEY, WORKOS_CLIENT_ID: "client_1", WORKOS_API_KEY: "sk_test",
};
const ctx = {} as ExecutionContext;
const token = (sub: string) => `h.${btoa(JSON.stringify({ sub })).replaceAll("=", "")}.s`;

function build(overrides: { validAfter?: number; fetcher?: Fetcher; revoked?: string[] } = {}) {
  const seen: Record<string, unknown>[] = [];
  const off: { id: string; pref: string }[] = [];
  const out: { account: string; signIn: string | null }[] = [];
  const calls: { account: string; action: string; input: Record<string, unknown> }[] = [];
  const app = createApp({
    keysFor: () => { throw new Error("not used"); },
    serveMcp: async () => new Response("mcp"),
    serveLink: async () => new Response("link"),
    web: {
      async dashboard(_env, account, action, input) {
        calls.push({ account, action, input });
        if (action === "state") return { agents: [] };
        if (action === "approval") return input.id === "a".repeat(32) ? { sentence: "s" } : { error: "nothing to approve" };
        if (action === "projects/set" && !input.name) return { error: "a project name is needed" };
        return { ok: true };
      },
      signOut: async (_env, account, signIn) => {
        out.push({ account, signIn });
      },
      validAfter: async (_env, _account, signIn) => (signIn && overrides.revoked?.includes(signIn) ? Number.MAX_SAFE_INTEGER : overrides.validAfter ?? 0),
      signedIn: async (_env, account, about) => {
        seen.push({ account, ...about });
        return { revoked: overrides.revoked?.includes(about.id) === true };
      },
      unsubscribe: async (_env, id, pref) => {
        off.push({ id, pref });
        return true;
      },
      asset: async (_env, _request, path) => new Response(`asset ${path}`, { headers: { "content-type": "text/html" } }),
      fetcher: overrides.fetcher ?? (async () => new Response(JSON.stringify({ user: { id: "user_01ABC" }, access_token: token("user_01ABC") }))),
    },
  });
  const call = (path: string, init: RequestInit = {}, with_: StageEnv = env) => app(new Request(`${ORIGIN}${path}`, { redirect: "manual", ...init }), with_, ctx);
  return { call, calls, seen, off, out };
}

const cookies = (response: Response) => response.headers.getSetCookie();
const valueOf = (response: Response, name: string) =>
  cookies(response).map((c) => c.split(";")[0]!).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1) ?? null;
const now = () => Math.floor(Date.now() / 1000);
const sessionCookie = async (account = "acct-1", at = now()) => `${SESSION_COOKIE}=${await mintSession(KEY, "staging", account, at, at)}`;
const write = (cookie: string, body: unknown = {}, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { cookie, origin: ORIGIN, "content-type": "application/json", "x-teammate-comms": "1", ...headers },
  body: JSON.stringify(body),
});

describe("signing in to the dashboard", () => {
  it("sends the browser to AuthKit with PKCE and remembers the state in a signed cookie", async () => {
    const { call } = build();
    const response = await call("/auth/login?next=/approve/" + "b".repeat(32));
    expect(response.status).toBe(302);
    const to = new URL(response.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://api.workos.com/user_management/authorize");
    expect(to.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/callback`);
    expect(to.searchParams.get("code_challenge_method")).toBe("S256");
    expect(cookies(response)[0]).toContain(`${STATE_COOKIE}=`);
    expect(cookies(response)[0]).toContain("HttpOnly");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("completes sign-in with the account id the MCP path would give, and returns to the saved page", async () => {
    const { call } = build();
    const login = await call("/auth/login?next=/approve/" + "b".repeat(32));
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    const stateCookie = `${STATE_COOKIE}=${valueOf(login, STATE_COOKIE)}`;
    const done = await call(`/auth/callback?code=abc123&state=${state}`, { headers: { cookie: stateCookie } });
    expect(done.status).toBe(302);
    expect(done.headers.get("location")).toBe("/approve/" + "b".repeat(32));
    const session = valueOf(done, SESSION_COOKIE)!;
    expect(session).toBeTruthy();
    expect(cookies(done).some((c) => c.startsWith(`${STATE_COOKIE}=;`))).toBe(true);
    const state2 = await call("/api/state", { headers: { cookie: `${SESSION_COOKIE}=${session}` } });
    expect(await state2.json()).toMatchObject({ account: await uuidv5(`${ISSUER}|user_01ABC`), stage: "staging" });
  });

  it("notes each dashboard sign-in, and a removed one is signed out", async () => {
    const { call, calls, seen } = build();
    const login = await call("/auth/login");
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    const done = await call(`/auth/callback?code=abc123&state=${state}`, {
      headers: { cookie: `${STATE_COOKIE}=${valueOf(login, STATE_COOKIE)}`, "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36" },
    });
    const cookie = `${SESSION_COOKIE}=${valueOf(done, SESSION_COOKIE)}`;
    expect(seen).toEqual([{ account: await uuidv5(`${ISSUER}|user_01ABC`), id: expect.stringMatching(/^[0-9a-f]{32}$/), subject: "user_01ABC", label: "Chrome on Windows", place: null }]);
    const id = String(seen[0]!.id);
    expect((await call("/api/state", { headers: { cookie } })).status).toBe(200);
    expect(calls.at(-1)).toMatchObject({ action: "state", input: { signin: id } });
    const other = await call("/api/signins/revoke", write(cookie, { id: "e".repeat(32) }));
    expect(other.headers.get("set-cookie")).toBeNull();
    const own = await call("/api/signins/revoke", write(cookie, { id }));
    expect(own.headers.get("set-cookie")).toContain(`${SESSION_COOKIE}=;`);
    const { call: later, seen: after } = build({ revoked: [id] });
    expect((await later("/api/state", { headers: { cookie } })).status).toBe(401);

    expect(valueOf(done, DEVICE_COOKIE)).toBe(id);
    const again = async (with_: ReturnType<typeof build>, device: string) => {
      const start = await with_.call("/auth/login");
      const key = new URL(start.headers.get("location")!).searchParams.get("state")!;
      return with_.call(`/auth/callback?code=abc123&state=${key}`, { headers: { cookie: `${STATE_COOKIE}=${valueOf(start, STATE_COOKIE)}; ${DEVICE_COOKIE}=${device}` } });
    };
    const same = build();
    expect(valueOf(await again(same, id), DEVICE_COOKIE)).toBe(id);
    expect(same.seen.map((s) => s.id)).toEqual([id]);
    const removed = { call: later, calls: [], seen: after, off: [], out: [] };
    const fresh = valueOf(await again(removed, id), DEVICE_COOKIE);
    expect(fresh).toMatch(/^[0-9a-f]{32}$/);
    expect(fresh).not.toBe(id);
    expect(after.map((s) => s.id)).toEqual([id, fresh]);
    expect(valueOf(await again(build(), "not-an-id"), DEVICE_COOKIE)).toMatch(/^[0-9a-f]{32}$/);
  });

  it("refuses a wrong state, a missing cookie, an error reply and a failed exchange, without a session", async () => {
    const failing = build({ fetcher: async () => new Response("{}", { status: 400 }) });
    for (const { call } of [build(), failing]) {
      const login = await call("/auth/login");
      const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
      const stateCookie = `${STATE_COOKIE}=${valueOf(login, STATE_COOKIE)}`;
      const attempts = call === failing.call
        ? [call(`/auth/callback?code=abc&state=${state}`, { headers: { cookie: stateCookie } })]
        : [
            call(`/auth/callback?code=abc&state=wrong`, { headers: { cookie: stateCookie } }),
            call(`/auth/callback?code=abc&state=${state}`),
            call(`/auth/callback?error=access_denied&state=${state}`, { headers: { cookie: stateCookie } }),
          ];
      for (const response of await Promise.all(attempts)) {
        expect(response.status).toBe(400);
        expect(await response.clone().text()).toContain("Sign-in did not finish");
        expect(response.headers.get("location") ?? "/?signin=failed").toBe("/?signin=failed");
        expect(valueOf(response, SESSION_COOKIE)).toBeNull();
      }
    }
  });

  it("answers 503 when the stage has no session key or WorkOS values", async () => {
    const { call } = build();
    for (const missing of ["SESSION_KEY", "WORKOS_CLIENT_ID", "WORKOS_API_KEY"] as const) {
      expect((await call("/auth/login", {}, { ...env, [missing]: undefined })).status).toBe(503);
      expect((await call("/api/state", {}, { ...env, [missing]: undefined })).status).toBe(503);
    }
  });
});

describe("dashboard requests", () => {
  it("needs a session for every API call and for the approve page", async () => {
    const { call, calls } = build();
    expect((await call("/api/state")).status).toBe(401);
    expect((await call("/api/state", { headers: { cookie: `${SESSION_COOKIE}=garbage` } })).status).toBe(401);
    expect((await call("/api/user", write(`${SESSION_COOKIE}=garbage`, { status: "away" }))).status).toBe(401);
    const page = await call("/approve/" + "a".repeat(32));
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("/auth/login?next=" + encodeURIComponent("/approve/" + "a".repeat(32)));
    expect(calls).toEqual([]);
  });

  it("refuses a session issued before the account's sign-out-everywhere time, or from the other stage", async () => {
    const cookie = await sessionCookie("acct-1", now() - 100);
    const ended = await build({ validAfter: now() - 50 }).call("/api/state", { headers: { cookie } });
    expect(ended.status).toBe(401);
    expect(valueOf(ended, FRESH_COOKIE)).toBe("1");
    expect(cookies(ended).some((c) => c.startsWith(`${SESSION_COOKIE}=;`))).toBe(true);
    const link = await build({ validAfter: now() - 50 }).call("/approve/" + "a".repeat(32), { headers: { cookie } });
    expect(link.status).toBe(302);
    expect(valueOf(link, FRESH_COOKIE)).toBe("1");
    expect(valueOf(await build().call("/api/state"), FRESH_COOKIE)).toBeNull();
    expect((await build({ validAfter: now() - 500 }).call("/api/state", { headers: { cookie } })).status).toBe(200);
    const other = `${SESSION_COOKIE}=${await mintSession(KEY, "production", "acct-1", now(), now())}`;
    expect((await build().call("/api/state", { headers: { cookie: other } })).status).toBe(401);
  });

  it("renews a session that is more than an hour old", async () => {
    const { call } = build();
    const fresh = await call("/api/state", { headers: { cookie: await sessionCookie() } });
    expect(valueOf(fresh, SESSION_COOKIE)).toBeNull();
    const old = await call("/api/state", { headers: { cookie: await sessionCookie("acct-1", now() - 4_000) } });
    expect(old.status).toBe(200);
    expect(valueOf(old, SESSION_COOKIE)).toBeTruthy();
  });

  it("passes a write to the signed-in person's own account only when it comes from the dashboard page", async () => {
    const { call, calls } = build();
    const cookie = await sessionCookie("acct-9");
    const ok = await call("/api/user", write(cookie, { status: "away" }));
    expect(ok.status).toBe(200);
    expect(calls).toEqual([{ account: "acct-9", action: "user", input: { status: "away" } }]);
    const bad: RequestInit[] = [
      { ...write(cookie), method: "GET", body: undefined },
      write(cookie, {}, { origin: "https://evil.example" }),
      write(cookie, {}, { "sec-fetch-site": "cross-site" }),
      write(cookie, {}, { "x-teammate-comms": "0" }),
      write(cookie, {}, { "content-type": "text/plain" }),
      { method: "POST", headers: { cookie, "content-type": "application/json", "x-teammate-comms": "1" }, body: "{}" },
    ];
    for (const init of bad) expect([403, 404]).toContain((await call("/api/user", init)).status);
    expect(calls).toHaveLength(1);
    expect((await call("/api/user", { ...write(cookie), body: "[1]" })).status).toBe(400);
    expect((await call("/api/user", { ...write(cookie), body: "x".repeat(20_000) })).status).toBe(400);
    expect((await call("/api/nope", write(cookie))).status).toBe(404);
    expect((await call("/api/state", write(cookie))).status).toBe(404);
    const refused = await call("/api/projects/set", write(cookie, {}));
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "a project name is needed" });
  });

  it("sends an approval link to the dashboard and serves one approval to a signed-in person, and the same answer for a missing or foreign id", async () => {
    const { call, calls } = build();
    const cookie = await sessionCookie("acct-2");
    const page = await call("/approve/" + "a".repeat(32), { headers: { cookie } });
    expect(page.status).toBe(302);
    const late = await call("/approve/" + "c".repeat(32), { headers: { cookie } });
    expect(late.status).toBe(410);
    expect(await late.text()).toContain("no longer waiting");
    expect(page.headers.get("location")).toBe("/app#approvals");
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(await (await call("/api/approval/" + "a".repeat(32), { headers: { cookie } })).json()).toMatchObject({ sentence: "s", account: "acct-2" });
    const missing = await call("/api/approval/" + "c".repeat(32), { headers: { cookie } });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "nothing to approve" });
    expect((await call("/approve/not-an-id", { headers: { cookie } })).status).toBe(404);
    expect(calls.every((c) => c.account === "acct-2")).toBe(true);
  });

  it("signs out, and signing out everywhere also clears the cookie", async () => {
    const { call, calls } = build();
    const cookie = await sessionCookie();
    const out = await call("/auth/logout", write(cookie));
    expect(out.status).toBe(200);
    expect(cookies(out)[0]).toContain("Max-Age=0");
    expect((await call("/auth/logout", { method: "POST" })).status).toBe(403);
    const everywhere = await call("/api/sessions/revoke", write(cookie));
    expect(everywhere.status).toBe(200);
    expect(cookies(everywhere).some((c) => c.startsWith(`${SESSION_COOKIE}=;`))).toBe(true);
    expect(calls.at(-1)).toMatchObject({ action: "sessions/revoke" });
  });

  it("signing out ends the session at the sign-in provider, and the next sign-in asks who you are", async () => {
    const sid = `h.${btoa(JSON.stringify({ sub: "user_01ABC", sid: "session_01XYZ" })).replaceAll("=", "")}.s`;
    const { call } = build({ fetcher: async () => new Response(JSON.stringify({ user: { id: "user_01ABC" }, access_token: sid })) });
    const login = await call("/auth/login");
    expect(new URL(login.headers.get("location")!).searchParams.has("max_age")).toBe(false);
    const state = new URL(login.headers.get("location")!).searchParams.get("state")!;
    const done = await call(`/auth/callback?code=abc123&state=${state}`, { headers: { cookie: `${STATE_COOKIE}=${valueOf(login, STATE_COOKIE)}` } });
    expect(cookies(done).some((c) => c.startsWith(`${FRESH_COOKIE}=;`))).toBe(true);
    const cookie = `${SESSION_COOKIE}=${valueOf(done, SESSION_COOKIE)}`;
    const wanted = `https://api.workos.com/user_management/sessions/logout?session_id=session_01XYZ&return_to=${encodeURIComponent(ORIGIN + "/")}`;
    const out = await call("/auth/logout", write(cookie));
    expect(await out.json()).toEqual({ ok: true, leave: wanted });
    expect(cookies(out).some((c) => c.startsWith(`${SESSION_COOKIE}=;`))).toBe(true);
    expect(valueOf(out, FRESH_COOKIE)).toBe("1");
    const everywhere = await call("/api/sessions/revoke", write(cookie));
    expect(await everywhere.json()).toMatchObject({ leave: wanted });
    expect(valueOf(everywhere, FRESH_COOKIE)).toBe("1");
    expect(await (await call("/api/account/delete", write(cookie, { confirm: "DELETE" }))).json()).toMatchObject({ leave: "/" });
    const old = await call("/auth/logout", write(await sessionCookie()));
    expect(await old.json()).toEqual({ ok: true, leave: "/" });
    const early = now() - 7200;
    const aged = await call("/api/state", { headers: { cookie: `${SESSION_COOKIE}=${await mintSession(KEY, "staging", "acct-1", early, early, null, "session_01XYZ")}` } });
    const renewed = await call("/auth/logout", write(`${SESSION_COOKIE}=${valueOf(aged, SESSION_COOKIE)}`));
    expect(await renewed.json()).toEqual({ ok: true, leave: wanted });
    const again = await call("/auth/login", { headers: { cookie: `${FRESH_COOKIE}=1` } });
    expect(new URL(again.headers.get("location")!).searchParams.get("max_age")).toBe("0");
  });

  it("signing out ends that session on the server, not only in the browser", async () => {
    const { call, out } = build();
    const at = now();
    const signIn = "e".repeat(32);
    const cookie = `${SESSION_COOKIE}=${await mintSession(KEY, "staging", "acct-1", at, at, signIn)}`;
    const done = await call("/auth/logout", write(cookie));
    expect(done.status).toBe(200);
    expect(out).toEqual([{ account: "acct-1", signIn }]);
    await call("/auth/logout", write("", {}));
    await call("/auth/logout", write(`${SESSION_COOKIE}=garbage`));
    expect(out).toHaveLength(1);
  });

  it("sends Strict-Transport-Security on every response, including refusals", async () => {
    const { call } = build();
    const wanted = "max-age=31536000; includeSubDomains";
    for (const path of ["/health", "/mcp", "/nowhere", "/auth/login", "/app", "/unsubscribe"]) {
      expect((await call(path)).headers.get("strict-transport-security"), path).toBe(wanted);
    }
    expect(wanted).not.toContain("preload");
  });

  it("keeps the header when the response headers cannot be changed, and leaves a socket upgrade alone", () => {
    const wanted = "max-age=31536000; includeSubDomains";
    const frozen = new Response("body", { status: 404, statusText: "Not Found", headers: { "x-a": "1" } });
    const locked = new Headers({ "x-a": "1" });
    locked.set = () => { throw new TypeError("immutable"); };
    Object.defineProperty(frozen, "headers", { value: locked });
    const copied = withHsts(frozen);
    expect(copied).not.toBe(frozen);
    expect(copied.status).toBe(404);
    expect(copied.headers.get("strict-transport-security")).toBe(wanted);
    const upgraded = { status: 101, headers: new Headers(), webSocket: {} } as unknown as Response;
    expect(withHsts(upgraded)).toBe(upgraded);
    expect(upgraded.headers.has("strict-transport-security")).toBe(false);
  });

  it("says Repository, not Location, for a project's address on the dashboard", () => {
    const script = readFileSync(resolve(__dirname, "../public/app.js"), "utf8");
    expect(script).toContain('createTextNode("Repository")');
    expect(script).not.toContain('createTextNode("Location")');
    expect(script).toContain("or a folder path when the project is not under version control");
  });

  it("turns one kind of email off from a signed link, only on a POST, with no sign-in", async () => {
    const { call, off } = build();
    const id = "d".repeat(64);
    const e = now() + 86_400;
    const good = await sign("unsub", KEY, { d: id, k: "releases", s: "staging", e });
    const shown = await call(`/unsubscribe?t=${good}`);
    expect(shown.status).toBe(200);
    expect(await shown.text()).toContain('<form method="post">');
    expect(shown.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(off).toEqual([]);
    const done = await call(`/unsubscribe?t=${good}`, { method: "POST", body: "List-Unsubscribe=One-Click", headers: { "content-type": "application/x-www-form-urlencoded" } });
    expect(done.status).toBe(200);
    expect(await done.text()).toContain("no more release emails");
    expect(off).toEqual([{ id, pref: "releases" }]);
    for (const bad of [
      await sign("unsub", KEY, { d: id, k: "security", s: "staging", e }),
      await sign("unsub", KEY, { d: id, k: "releases", s: "production", e }),
      await sign("unsub", KEY, { d: "not-an-id", k: "releases", s: "staging", e }),
      await sign("unsub", "x".repeat(48), { d: id, k: "releases", s: "staging", e }),
      await sign("session", KEY, { d: id, k: "releases", s: "staging", e }),
      "",
    ]) {
      expect((await call(`/unsubscribe?t=${bad}`, { method: "POST" })).status).toBe(400);
    }
    expect((await call(`/unsubscribe?t=${good}`, { method: "DELETE" })).status).toBe(405);
    expect(off).toHaveLength(1);
  });

  it("refuses an unsubscribe link that is a year old or has no expiry, and says so", async () => {
    const { call, off } = build();
    const id = "d".repeat(64);
    for (const claims of [{ e: now() - 1 }, { e: now() }, {}, { e: "never" }]) {
      const link = await sign("unsub", KEY, { d: id, k: "releases", s: "staging", ...claims });
      for (const method of ["GET", "POST"]) {
        const answered = await call(`/unsubscribe?t=${link}`, { method });
        expect(answered.status).toBe(410);
        const words = await answered.text();
        expect(words).toContain("This link has expired");
        expect(words).toContain("notification settings on the dashboard");
      }
    }
    expect(off).toEqual([]);
  });

  it("leaves the MCP and health routes as they were", async () => {
    const { call } = build();
    expect((await call("/health")).status).toBe(200);
    expect((await call("/mcp")).status).toBe(401);
    expect((await call("/nothing")).status).toBe(404);
  });
});
