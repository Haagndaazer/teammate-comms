import { describe, expect, it } from "vitest";
import { uuidv5 } from "../src/auth";
import { hmacHex } from "../src/signed";
import { challenge, checkAddress, deliver, proofOf, WEBHOOK } from "../src/webhook";
import { createApp } from "../src/app";
import type { StageEnv } from "../src/stage";
import { authorizeUrl, deletedUser, EVENT, exchange, type Fetcher, logoutUrl } from "../src/workos";

const token = (sub: string) => `h.${btoa(JSON.stringify({ sub })).replaceAll("=", "")}.s`;
const replying = (status: number, body: unknown): Fetcher => async () => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
const input = { clientId: "client_1", apiKey: "sk_test", code: "code-123", verifier: "v".repeat(64) };

describe("WorkOS sign-in", () => {
  it("builds the authorize address with PKCE", () => {
    const url = new URL(authorizeUrl({ clientId: "client_1", redirectUri: "https://staging.teammatecomms.app/auth/callback", state: "s1", challenge: "c1" }));
    expect(url.origin + url.pathname).toBe("https://api.workos.com/user_management/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "client_1", redirect_uri: "https://staging.teammatecomms.app/auth/callback", response_type: "code",
      provider: "authkit", state: "s1", code_challenge: "c1", code_challenge_method: "S256",
    });
  });

  it("returns the user id only when the access token names the same user", async () => {
    let sent: { url: string; body: Record<string, string> } | null = null;
    const ok: Fetcher = async (url, init) => {
      sent = { url, body: JSON.parse(String(init.body)) as Record<string, string> };
      return new Response(JSON.stringify({ user: { id: "user_01ABC" }, access_token: token("user_01ABC"), refresh_token: "r" }));
    };
    expect(await exchange(input, ok)).toEqual({ user: "user_01ABC", session: null });
    const withSid = `h.${btoa(JSON.stringify({ sub: "user_01ABC", sid: "session_01XYZ" })).replaceAll("=", "")}.s`;
    expect(await exchange(input, replying(200, { user: { id: "user_01ABC" }, access_token: withSid }))).toEqual({ user: "user_01ABC", session: "session_01XYZ" });
    const badSid = `h.${btoa(JSON.stringify({ sub: "user_01ABC", sid: "x&return_to=evil" })).replaceAll("=", "")}.s`;
    expect(await exchange(input, replying(200, { user: { id: "user_01ABC" }, access_token: badSid }))).toEqual({ user: "user_01ABC", session: null });
    expect(logoutUrl("session_01XYZ", "https://a.example/")).toBe("https://api.workos.com/user_management/sessions/logout?session_id=session_01XYZ&return_to=https%3A%2F%2Fa.example%2F");
    expect(logoutUrl("nope", "https://a.example/")).toBeNull();
    expect(logoutUrl(null, "https://a.example/")).toBeNull();
    expect(sent!.url).toBe("https://api.workos.com/user_management/authenticate");
    expect(sent!.body).toEqual({ client_id: "client_1", client_secret: "sk_test", grant_type: "authorization_code", code: "code-123", code_verifier: "v".repeat(64) });
    expect(await exchange(input, replying(200, { user: { id: "user_01ABC" }, access_token: token("user_OTHER") }))).toBeNull();
    expect(await exchange(input, replying(200, { user: { id: "user_01ABC" } }))).toBeNull();
    expect(await exchange(input, replying(200, { user: { id: "bad id!" }, access_token: token("bad id!") }))).toBeNull();
    expect(await exchange(input, replying(400, { error: "invalid_grant" }))).toBeNull();
    expect(await exchange(input, replying(200, "not json"))).toBeNull();
    expect(await exchange(input, async () => { throw new Error("network"); })).toBeNull();
    expect(await exchange({ ...input, code: "bad code" }, ok)).toBeNull();
    expect(await exchange({ ...input, apiKey: "" }, ok)).toBeNull();
  });

  it("gives the dashboard the same account id the MCP path gives for the same person", async () => {
    const issuer = "https://beautiful-nebula-28-staging.authkit.app";
    const user = (await exchange(input, replying(200, { user: { id: "user_01ABC" }, access_token: token("user_01ABC") })))?.user;
    expect(await uuidv5(`${issuer}|${user}`)).toBe(await uuidv5(`${issuer}|user_01ABC`));
  });
});

describe("wake address rules", () => {
  it.each([
    "https://hooks.example.com/wake", "https://a.b.example.org:443/x?y=1", "HTTPS://Hooks.Example.COM/Path",
  ])("accepts %s", (address) => {
    expect(checkAddress(address)).toHaveProperty("address");
  });

  it.each([
    "http://hooks.example.com/wake", "https://user:pass@hooks.example.com/", "https://hooks.example.com:8443/", "https://127.0.0.1/",
    "https://2130706433/", "https://[::1]/", "https://localhost/", "https://intranet/", "https://printer.local/", "https://svc.internal/",
    "https://teammatecomms.app/mcp", "https://staging.teammatecomms.app/x", "https://example.com./x".replace("example.com.", "host.123"),
    "https://router.home.arpa/", "https://files.corp/", "https://%6c%6f%63%61%6c%68%6f%73%74/", "https://hooks.example.com.:8080/",
    "ftp://hooks.example.com/", "not an address", "", `https://hooks.example.com/${"x".repeat(WEBHOOK.addressChars)}`, 7,
  ])("refuses %s", (address) => {
    expect(checkAddress(address)).toHaveProperty("error");
  });

  it("drops the fragment and reports the host", () => {
    expect(checkAddress("https://Hooks.Example.com/wake#frag")).toEqual({ address: "https://hooks.example.com/wake", host: "hooks.example.com" });
  });
});

describe("wake requests", () => {
  const body = { id: "e1", agent: "canary", unread: 2, latest: 9, urgent: false, from: ["ada"] };

  it("signs time and body, sends no message text, and never follows a redirect", async () => {
    let seen: { url: string; init: RequestInit } | null = null;
    const ok: Fetcher = async (url, init) => {
      seen = { url, init };
      return new Response("ignored", { status: 200 });
    };
    expect(await deliver(ok, "https://hooks.example.com/wake", "secret-1", body, 1_800_000_000_000)).toBe(true);
    const headers = seen!.init.headers as Record<string, string>;
    const sentBody = String(seen!.init.body);
    expect(JSON.parse(sentBody)).toEqual({ type: "wake", ...body });
    expect(headers["x-teammate-comms-time"]).toBe("1800000000");
    expect(headers["x-teammate-comms-signature"]).toBe(await hmacHex("secret-1", `1800000000.${sentBody}`));
    expect(headers["user-agent"]).toContain("TeammateComms");
    expect(seen!.init.redirect).toBe("manual");
    expect(seen!.init.method).toBe("POST");
  });

  it("counts a redirect, an error status, and a network error as failures", async () => {
    expect(await deliver(replying(302, ""), "https://h.example.com/", "s", body, 0)).toBe(false);
    expect(await deliver(replying(500, ""), "https://h.example.com/", "s", body, 0)).toBe(false);
    expect(await deliver(async () => { throw new Error("down"); }, "https://h.example.com/", "s", body, 0)).toBe(false);
  });

  it("verifies a receiver only when it answers with a proof made from the signing secret", async () => {
    const proof = await proofOf("s", "tok-123");
    const echo: Fetcher = async (_url, init) => new Response(String(init.body));
    expect(await challenge(echo, "https://h.example.com/", "s", "tok-123", 0)).toBe(false);
    expect(await challenge(replying(200, { proof }), "https://h.example.com/", "s", "tok-123", 0)).toBe(true);
    expect(await challenge(replying(200, { proof: await proofOf("other", "tok-123") }), "https://h.example.com/", "s", "tok-123", 0)).toBe(false);
    expect(await challenge(replying(200, "hello"), "https://h.example.com/", "s", "tok-123", 0)).toBe(false);
    expect(await challenge(replying(500, proof), "https://h.example.com/", "s", "tok-123", 0)).toBe(false);
    expect(await challenge(replying(200, "x".repeat(WEBHOOK.challengeBytes) + proof), "https://h.example.com/", "s", "tok-123", 0)).toBe(false);
    expect(await challenge(async () => { throw new Error("down"); }, "https://h.example.com/", "s", "tok-123", 0)).toBe(false);
  });
});

describe("WorkOS saying a user was deleted", () => {
  const SECRET = "whsec_test";
  const NOW = 1_800_000_000_000;
  const body = JSON.stringify({ event: "user.deleted", id: "event_1", data: { object: "user", id: "user_01ABC", email: "me@example.com" } });
  const signed = async (text: string, at = NOW, secret = SECRET) => `t=${at}, v1=${await hmacHex(secret, `${at}.${text}`)}`;

  it("accepts only a body signed with the secret, at about the present time", async () => {
    expect(await deletedUser(body, await signed(body), SECRET, NOW)).toBe("user_01ABC");
    expect(await deletedUser(body, (await signed(body)).replace(", ", ","), SECRET, NOW)).toBe("user_01ABC");
    expect(await deletedUser(body, await signed(body), SECRET, NOW + EVENT.toleranceMs)).toBe("user_01ABC");
    expect(await deletedUser(body, await signed(body), SECRET, NOW + EVENT.toleranceMs + 1)).toBeNull();
    expect(await deletedUser(body, await signed(body), SECRET, NOW - EVENT.toleranceMs - 1)).toBeNull();
    expect(await deletedUser(body + " ", await signed(body), SECRET, NOW)).toBeNull();
    expect(await deletedUser(body, await signed(body, NOW, "other"), SECRET, NOW)).toBeNull();
    expect(await deletedUser(body, await signed(body), undefined, NOW)).toBeNull();
    expect(await deletedUser(body, await signed(body), "", NOW)).toBeNull();
    expect(await deletedUser(body, null, SECRET, NOW)).toBeNull();
    expect(await deletedUser(body, "t=abc, v1=def", SECRET, NOW)).toBeNull();
    expect(await deletedUser(body, `v1=${"0".repeat(64)}`, SECRET, NOW)).toBeNull();
  });

  it("acts on a deleted user only", async () => {
    for (const other of [
      JSON.stringify({ event: "user.updated", data: { id: "user_01ABC" } }),
      JSON.stringify({ event: "user.deleted", data: { id: "bad id!" } }),
      JSON.stringify({ event: "user.deleted", data: {} }),
      JSON.stringify({ event: "user.deleted" }),
      "not json", "null", "[]",
    ]) expect(await deletedUser(other, await signed(other), SECRET, NOW)).toBe("other");
  });

  it("serves the address: erases the matching account, and answers ok to any other signed event", async () => {
    const ORIGIN = "https://staging.teammatecomms.app";
    const ISSUER = "https://issuer.example.com";
    const env: StageEnv = { STAGE: "staging", PUBLIC_ORIGIN: ORIGIN, MCP_RESOURCE: `${ORIGIN}/mcp`, AUTH_ISSUER: ISSUER, WORKOS_WEBHOOK_SECRET: SECRET };
    const gone: string[] = [];
    const app = createApp({
      keysFor: () => { throw new Error("not used"); },
      serveMcp: async () => new Response("mcp"),
      serveLink: async () => new Response("link"),
      userDeleted: async (_env, account, subject) => { gone.push(`${account} ${subject}`); },
    });
    const post = async (text: string, header: string | null, with_: StageEnv = env, method = "POST") => {
      const answer = await app(new Request(`${ORIGIN}/hooks/workos`, {
        method, body: method === "POST" ? text : undefined, headers: header ? { "workos-signature": header } : {},
      }), with_, {} as ExecutionContext);
      return answer.status;
    };
    const fresh = async (text: string) => signed(text, Date.now());
    expect(await post(body, await fresh(body))).toBe(200);
    expect(gone).toEqual([`${await uuidv5(`${ISSUER}|user_01ABC`)} user_01ABC`]);
    const updated = JSON.stringify({ event: "user.updated", data: { id: "user_01ABC" } });
    expect(await post(updated, await fresh(updated))).toBe(200);
    expect(gone).toHaveLength(1);
    expect(await post(body, await signed(body, Date.now(), "other"))).toBe(401);
    expect(await post(body, null)).toBe(401);
    expect(await post(body, await signed(body, Date.now() - EVENT.toleranceMs - 60_000))).toBe(401);
    const big = "x".repeat(EVENT.bodyMax + 10);
    expect(await post(big, await fresh(big))).toBe(401);
    expect(await post(body, await fresh(body), { ...env, WORKOS_WEBHOOK_SECRET: undefined })).toBe(503);
    expect(await post(body, await fresh(body), { ...env, AUTH_ISSUER: "" })).toBe(503);
    expect(await post("", null, env, "GET")).toBe(405);
    expect(gone).toHaveLength(1);
  });
});
