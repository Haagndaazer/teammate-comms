import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { StageEnv } from "../src/stage";
import { mintTicket, type TicketClaims } from "../src/ticket";

const ORIGIN = "https://staging.teammatecomms.app";
const KEY = "k".repeat(48);
const env: StageEnv = { STAGE: "staging", PUBLIC_ORIGIN: ORIGIN, MCP_RESOURCE: `${ORIGIN}/mcp`, AUTH_ISSUER: "", LINK: "on", LINK_KEY: KEY };
const claims: TicketClaims = { stage: "staging", account: "acct-1", agent: "helper", instance: "inst-1" };

function build() {
  const left: TicketClaims[] = [];
  const answered: TicketClaims[] = [];
  const app = createApp({
    keysFor: () => { throw new Error("not used"); },
    serveMcp: async () => new Response("mcp"),
    serveLink: async () => new Response("link"),
    leave: async (_env, who) => { left.push(who); },
    answered: async (_env, who) => { answered.push(who); },
    project: async (_env, who, location) => ({ project: `${who.agent} at ${location}` }),
  });
  const call = (init: RequestInit, with_: StageEnv = env, path = "/link/leave") => app(new Request(`${ORIGIN}${path}`, init), with_, {} as ExecutionContext);
  return { call, left, answered };
}

describe("a temporary agent's plugin saying it has stopped", () => {
  it("is passed on for a valid link ticket", async () => {
    const { call, left } = build();
    const ticket = (await mintTicket(KEY, claims, Date.now() / 1000))!;
    const done = await call({ method: "POST", headers: { authorization: `Bearer ${ticket}` } });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ ok: true });
    expect(left).toEqual([claims]);
  });

  it("answers the same way for a bad, missing or other stage's ticket, without acting", async () => {
    const { call, left } = build();
    const other = (await mintTicket(KEY, { ...claims, stage: "production" }, Date.now() / 1000))!;
    const old = (await mintTicket(KEY, claims, Date.now() / 1000 - 8 * 86_400))!;
    const attempts: Record<string, string>[] = [{}, { authorization: "Bearer nonsense" }, { authorization: `Bearer ${other}` }, { authorization: `Bearer ${old}` }];
    for (const headers of attempts) {
      const done = await call({ method: "POST", headers });
      expect(done.status).toBe(200);
      expect(await done.json()).toEqual({ ok: true });
    }
    expect(left).toEqual([]);
  });

  it("is refused from a web page, by another method, and when linking is off", async () => {
    const { call, left } = build();
    const ticket = (await mintTicket(KEY, claims, Date.now() / 1000))!;
    expect((await call({ method: "POST", headers: { authorization: `Bearer ${ticket}`, origin: "https://evil.example" } })).status).toBe(403);
    expect((await call({ method: "GET", headers: { authorization: `Bearer ${ticket}` } })).status).toBe(405);
    expect((await call({ method: "POST", headers: { authorization: `Bearer ${ticket}` } }, { ...env, LINK: "off" })).status).toBe(404);
    expect(left).toEqual([]);
  });
});

describe("a plugin saying the user answered its session", () => {
  it("is passed on for a valid link ticket and for nothing else", async () => {
    const { call, left, answered } = build();
    const ticket = (await mintTicket(KEY, claims, Date.now() / 1000))!;
    expect((await call({ method: "POST", headers: { authorization: `Bearer ${ticket}` } }, env, "/link/answered")).status).toBe(200);
    expect(answered).toEqual([claims]);
    expect(left).toEqual([]);
    expect(await (await call({ method: "POST", headers: { authorization: "Bearer nonsense" } }, env, "/link/answered")).json()).toEqual({ ok: true });
    expect((await call({ method: "POST", headers: { authorization: `Bearer ${ticket}`, origin: "https://evil.example" } }, env, "/link/answered")).status).toBe(403);
    expect((await call({ method: "GET", headers: { authorization: `Bearer ${ticket}` } }, env, "/link/answered")).status).toBe(405);
    expect((await call({ method: "POST", headers: { authorization: `Bearer ${ticket}` } }, { ...env, LINK: "off" }, "/link/answered")).status).toBe(404);
    expect(answered).toEqual([claims]);
  });
});

describe("a plugin saying where its session's project lives", () => {
  it("answers for a valid link ticket and a location, and says nothing useful otherwise", async () => {
    const { call } = build();
    const ticket = (await mintTicket(KEY, claims, Date.now() / 1000))!;
    const send = (body: string, bearer = ticket) =>
      call({ method: "POST", headers: { authorization: `Bearer ${bearer}` }, body }, env, "/link/project").then((r) => r.json());
    expect(await send(JSON.stringify({ location: "github.com/o/r" }))).toEqual({ project: "helper at github.com/o/r" });
    expect(await send(JSON.stringify({ location: "github.com/o/r" }), "nonsense")).toEqual({ ok: true });
    expect(await send(JSON.stringify({ location: 7 }))).toEqual({ ok: true });
    expect(await send("not json")).toEqual({ ok: true });
    expect(await send(JSON.stringify({ location: "x".repeat(3000) }))).toEqual({ ok: true });
    expect((await call({ method: "GET" }, env, "/link/project")).status).toBe(405);
    expect((await call({ method: "POST", headers: { origin: "https://evil.example" } }, env, "/link/project")).status).toBe(403);
  });
});
