import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet, type JWTVerifyGetKey } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import { createApp, METADATA_PATH } from "../src/app";
import { bearer, identify, uuidv5 } from "../src/auth";
import { appName, signInId } from "../src/signin";
import { mintTicket } from "../src/ticket";

const ISSUER = "https://auth.staging.example.app";
const ORIGIN = "https://staging.example.app";
const AUDIENCE = `${ORIGIN}/mcp`;
const LINK_KEY = "k".repeat(43);
const env = { STAGE: "staging", PUBLIC_ORIGIN: ORIGIN, MCP_RESOURCE: AUDIENCE, AUTH_ISSUER: ISSUER, LINK: "on", LINK_KEY };

let keys: JWTVerifyGetKey;
let sign: (claims: Record<string, unknown>, options?: { alg?: string; key?: CryptoKey; expires?: string | null }) => Promise<string>;
let stranger: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  stranger = (await generateKeyPair("RS256")).privateKey;
  keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256" }] });
  sign = async (claims, options = {}) => {
    const jwt = new SignJWT({ iss: ISSUER, aud: AUDIENCE, sub: "user_1", ...claims })
      .setProtectedHeader({ alg: options.alg ?? "RS256", kid: "k1" })
      .setIssuedAt();
    if (options.expires !== null) jwt.setExpirationTime(options.expires ?? "5m");
    return jwt.sign(options.key ?? pair.privateKey);
  };
});

const config = () => ({ issuer: ISSUER, audience: AUDIENCE, keys });

describe("identify", () => {
  it("accepts this stage's token and derives a stable account id", async () => {
    const a = await identify(await sign({}), config());
    const b = await identify(await sign({}), config());
    expect(a).toEqual({ accountId: await uuidv5(`${ISSUER}|user_1`), subject: "user_1", signIn: await signInId("", ""), client: "" });
    const first = await identify(await sign({ client_id: "client_a", sid: "consent_1", jti: "t1" }), config());
    const refreshed = await identify(await sign({ client_id: "client_a", sid: "consent_1", jti: "t2" }), config());
    const other = await identify(await sign({ client_id: "client_a", sid: "consent_2" }), config());
    expect(first).toMatchObject({ client: "client_a", signIn: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(refreshed?.signIn).toBe(first?.signIn);
    expect(other?.signIn).not.toBe(first?.signIn);
    expect(other?.accountId).toBe(a?.accountId);
    expect(b?.accountId).toBe(a?.accountId);
    expect(a?.accountId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("gives another issuer's same user a different account", async () => {
    expect(await uuidv5(`${ISSUER}|user_1`)).not.toBe(await uuidv5("https://auth.example.app|user_1"));
  });

  it.each([
    ["another stage's issuer", { iss: "https://auth.example.app" }],
    ["another audience", { aud: "https://example.app/mcp" }],
    ["the dashboard's audience", { aud: ORIGIN }],
    ["two audiences", { aud: [AUDIENCE, "https://example.app/mcp"] }],
    ["no subject", { sub: "" }],
    ["a subject that is not text", { sub: 7 }],
  ])("refuses %s", async (_name, claims) => {
    expect(await identify(await sign(claims), config())).toBeNull();
  });

  it("refuses an expired token, one with no expiry, a stranger's key and garbage", async () => {
    expect(await identify(await sign({}, { expires: "-1m" }), config())).toBeNull();
    expect(await identify(await sign({}, { expires: null }), config())).toBeNull();
    expect(await identify(await sign({}, { key: stranger }), config())).toBeNull();
    expect(await identify("not.a.token", config())).toBeNull();
    const unsigned = `${btoa(JSON.stringify({ alg: "none" }))}.${btoa(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: "user_1" }))}.`;
    expect(await identify(unsigned, config())).toBeNull();
  });

  it("refuses when the stage has no issuer or audience to check against", async () => {
    const token = await sign({});
    expect(await identify(token, { ...config(), issuer: "" })).toBeNull();
    expect(await identify(token, { ...config(), audience: "" })).toBeNull();
  });
});

describe("bearer", () => {
  it("reads only a well-formed bearer header", () => {
    expect(bearer("Bearer abc.def-_~+/=")).toBe("abc.def-_~+/=");
    expect(bearer("bearer abc")).toBeNull();
    expect(bearer("Bearer a b")).toBeNull();
    expect(bearer("Basic abc")).toBeNull();
    expect(bearer(null)).toBeNull();
  });
});

describe("app", () => {
  const ctx = {} as ExecutionContext;
  const app = () => createApp({
    keysFor: () => keys,
    serveMcp: async (_request, _env, _ctx, who) => Response.json({ account: who.identity.accountId, stage: who.stage.name }),
    serveLink: async (_env, claims) => Response.json({ link: claims }),
  });
  const call = (path: string, headers: Record<string, string> = {}, over: object = {}) =>
    app()(new Request(`${ORIGIN}${path}`, { method: path === "/mcp" ? "POST" : "GET", headers }), { ...env, ...over }, ctx);

  it("publishes where to sign in, naming only this stage", async () => {
    for (const path of [METADATA_PATH, `${METADATA_PATH}/mcp`]) {
      const res = await call(path);
      expect(await res.json()).toEqual({ resource: AUDIENCE, authorization_servers: [ISSUER], bearer_methods_supported: ["header"] });
    }
  });

  it("answers 401 with the pointer when there is no token or a bad one", async () => {
    const tries: Record<string, string>[] = [{}, { authorization: "Bearer nope" }, { authorization: `Bearer ${await sign({ aud: ORIGIN })}` }];
    for (const headers of tries) {
      const res = await call("/mcp", headers);
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toBe(`Bearer resource_metadata="${ORIGIN}${METADATA_PATH}"`);
    }
  });

  it("serves MCP to a signed-in caller", async () => {
    const res = await call("/mcp", { authorization: `Bearer ${await sign({})}` });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ account: await uuidv5(`${ISSUER}|user_1`), stage: "staging" });
  });

  it("serves nothing behind sign-in when no issuer is set", async () => {
    expect((await call("/mcp", { authorization: `Bearer ${await sign({})}` }, { AUTH_ISSUER: "" })).status).toBe(503);
    expect((await call(METADATA_PATH, {}, { AUTH_ISSUER: "" })).status).toBe(503);
  });

  it("opens the link only to a valid ticket asking for a socket, never a web page or a sign-in token", async () => {
    const claims = { stage: "staging", account: "acct-1", agent: "ada", instance: "inst-1" };
    const now = Date.now() / 1000;
    const authorization = `Bearer ${await mintTicket(LINK_KEY, claims, now)}`;
    const link = (headers: Record<string, string>, over: object = {}) =>
      app()(new Request(`${ORIGIN}/link`, { headers }), { ...env, ...over }, ctx);
    expect(await (await link({ authorization, upgrade: "websocket" })).json()).toEqual({ link: claims });
    expect((await link({ upgrade: "websocket" })).status).toBe(401);
    expect((await link({ authorization: `Bearer ${await sign({})}`, upgrade: "websocket" })).status).toBe(401);
    expect((await link({ authorization: `Bearer ${await mintTicket("x".repeat(43), claims, now)}`, upgrade: "websocket" })).status).toBe(401);
    expect((await link({ authorization })).status).toBe(426);
    expect((await link({ authorization, upgrade: "websocket", origin: "https://evil.example" })).status).toBe(403);
    expect((await link({ authorization, upgrade: "websocket" }, { LINK: "off" })).status).toBe(404);
    expect((await link({ authorization, upgrade: "websocket" }, { LINK_KEY: undefined })).status).toBe(503);
    expect((await link({ authorization, upgrade: "websocket" }, { LINK_KEY: "short" })).status).toBe(503);
    const rotated = { LINK_KEY: "n".repeat(43), LINK_KEY_PREVIOUS: LINK_KEY };
    expect((await link({ authorization, upgrade: "websocket" }, rotated)).status).toBe(200);
  });

  it("still serves MCP when the link key is missing", async () => {
    const res = await call("/mcp", { authorization: `Bearer ${await sign({})}` }, { LINK_KEY: undefined });
    expect(res.status).toBe(200);
  });

  it("keeps health and unknown paths as before", async () => {
    expect(await (await call("/health")).json()).toMatchObject({ ok: true, stage: "staging", sign_in: true });
    expect((await call("/other")).status).toBe(404);
  });
});

describe("the name shown for a signed-in app", () => {
  it("shortens a browser and keeps any other client as sent", () => {
    expect(appName("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0")).toBe("Edge on Windows");
    expect(appName("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15")).toBe("Safari on macOS");
    expect(appName("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0")).toBe("Firefox on Linux");
    expect(appName("Mozilla/5.0 something")).toBe("A browser");
    expect(appName("claude-code/2.1.333 (cli)")).toBe("claude-code/2.1.333 (cli)");
    expect(appName(null)).toBeNull();
  });
});
