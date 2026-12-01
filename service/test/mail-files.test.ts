import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Outcome } from "../src/email-store";
import { fileAddress } from "../src/files";
import { forgetMisses, receiveMail, usernameOf, type Parsed } from "../src/mail-in";
import type { StageEnv } from "../src/stage";

const DOMAIN = "staging.teammatecomms.app";
const ACCOUNT = "11111111-2222-5333-8444-555555555555";
const TICKET = "t".repeat(43);

describe("which account a recipient belongs to", () => {
  it.each([
    [`ada-colton@${DOMAIN}`, "colton"], [`Ada-Colton@${DOMAIN.toUpperCase()}`, "colton"], [`ada-b-colton+billing@${DOMAIN}`, "colton"],
    [`canary-2-user9@${DOMAIN}`, "user9"],
  ])("%s belongs to %s", (to, username) => {
    expect(usernameOf(to, DOMAIN)).toBe(username);
  });

  it.each([
    `colton@${DOMAIN}`, `-colton@${DOMAIN}`, `ada-@${DOMAIN}`, `ada-co@${DOMAIN}`, `ada-colton@other.example`, `ada-colton@evil.${DOMAIN}`,
    `ada-col_ton@${DOMAIN}`, `ada-cölton@${DOMAIN}`, "no-at-sign", "", 7, `${"a".repeat(260)}-colton@${DOMAIN}`,
  ])("%s belongs to nobody", (to) => {
    expect(usernameOf(to, DOMAIN)).toBeNull();
  });
});

describe("the mail handler", () => {
  beforeEach(() => forgetMisses());

  function message(to: string, rawSize = 1_000) {
    const state = { rejected: null as string | null };
    return { state, message: { to, rawSize, raw: new ArrayBuffer(0), setReject: (reason: string) => { state.rejected = reason; } } };
  }
  const body = { headers: [{ key: "from", value: "pat@example.com" }], parsedFrom: "pat@example.com", subject: "s", text: "t", html: "", attachments: [] };

  function parts(outcome: Outcome = { accept: true }) {
    const seen = { lookups: [] as string[], received: [] as { account: string; mail: Parsed }[], parsed: 0 };
    return {
      seen,
      parts: {
        domain: DOMAIN,
        lookup: async (username: string) => { seen.lookups.push(username); return username === "colton" ? ACCOUNT : null; },
        receive: async (account: string, mail: Parsed) => { seen.received.push({ account, mail }); return outcome; },
        parse: async () => { seen.parsed++; return body; },
        now: () => 1_000_000,
      },
    };
  }

  it("hands a message to the account that owns the username", async () => {
    const { parts: p, seen } = parts();
    const m = message(`ada-colton@${DOMAIN}`);
    await receiveMail(m.message, p);
    expect(m.state.rejected).toBeNull();
    expect(seen.received).toEqual([{ account: ACCOUNT, mail: { to: `ada-colton@${DOMAIN}`, rawSize: 1_000, ...body } }]);
  });

  it("rejects unknown addresses before parsing, and remembers an unknown username for a minute", async () => {
    const { parts: p, seen } = parts();
    for (const to of [`ada-nobody@${DOMAIN}`, `ada-nobody@${DOMAIN}`, `x@elsewhere.example`]) {
      const m = message(to);
      await receiveMail(m.message, p);
      expect(m.state.rejected).toBe("no such address");
    }
    expect(seen.lookups).toEqual(["nobody"]);
    expect(seen.parsed).toBe(0);
    expect(seen.received).toEqual([]);
  });

  it("passes on a refusal, asks the sender to retry when the mailbox says so, and does not parse an oversized message", async () => {
    const refused = parts({ reject: "the sender could not be verified" });
    const one = message(`ada-colton@${DOMAIN}`);
    await receiveMail(one.message, refused.parts);
    expect(one.state.rejected).toBe("the sender could not be verified");
    await expect(receiveMail(message(`ada-colton@${DOMAIN}`).message, parts({ retry: "rate" }).parts)).rejects.toThrow("retry");
    const big = parts({ reject: "the message is too large for this mailbox" });
    const two = message(`ada-colton@${DOMAIN}`, 16 * 1024 * 1024);
    await receiveMail(two.message, big.parts);
    expect(big.seen.parsed).toBe(0);
    expect(big.seen.received[0]!.mail.rawSize).toBe(16 * 1024 * 1024);
    expect(two.state.rejected).toContain("too large");
  });
});

describe("one-time file addresses", () => {
  const ORIGIN = "https://staging.teammatecomms.app";
  const env: StageEnv = { STAGE: "staging", PUBLIC_ORIGIN: ORIGIN, MCP_RESOURCE: `${ORIGIN}/mcp`, AUTH_ISSUER: "", LINK: "off" };
  const calls: { kind: string; account: string; ticket: string; size?: number }[] = [];
  const app = createApp({
    keysFor: () => { throw new Error("not used"); },
    serveMcp: async () => new Response("mcp"),
    serveLink: async () => new Response("link"),
    files: {
      async uploadSize(_env, _account, ticket) {
        return ticket === TICKET ? 4 : null;
      },
      async upload(_env, account, ticket, bytes) {
        calls.push({ kind: "up", account, ticket, size: bytes.byteLength });
        return bytes.byteLength === 4;
      },
      async download(_env, account, ticket) {
        calls.push({ kind: "dl", account, ticket });
        return ticket === TICKET ? { name: "a.pdf", size: 3, sha256: "ab".repeat(32), bytes: [new Uint8Array([1, 2]).buffer, new Uint8Array([3]).buffer] } : null;
      },
    },
  });
  const call = (path: string, init: RequestInit = {}) => app(new Request(`${ORIGIN}${path}`, init), env, {} as ExecutionContext);

  it("builds addresses that carry the account and the ticket", () => {
    expect(fileAddress(ORIGIN, "dl", ACCOUNT, TICKET)).toBe(`${ORIGIN}/dl/${ACCOUNT}.${TICKET}`);
  });

  it("accepts an upload once the bytes arrive, and refuses a wrong file", async () => {
    const good = await call(`/up/${ACCOUNT}.${TICKET}`, { method: "PUT", body: new Uint8Array([1, 2, 3, 4]), headers: { "content-length": "4" } });
    expect((await call(`/up/${ACCOUNT}.${TICKET}`, { method: "PUT", body: new Uint8Array([1, 2, 3, 4]) })).status).toBe(404);
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ uploaded: true });
    const bad = await call(`/up/${ACCOUNT}.${TICKET}`, { method: "POST", body: new Uint8Array([1]), headers: { "content-length": "1" } });
    expect(bad.status).toBe(404);
    expect((await call(`/up/${ACCOUNT}.${"u".repeat(43)}`, { method: "PUT", body: new Uint8Array([1, 2, 3, 4]) })).status).toBe(404);
    expect(calls.filter((c) => c.kind === "up")).toHaveLength(1);
    expect((await call(`/up/${ACCOUNT}.${TICKET}`, { method: "GET" })).status).toBe(404);
    expect((await call(`/up/not-an-account.${TICKET}`, { method: "PUT", body: "x" })).status).toBe(404);
    expect((await call(`/up/${ACCOUNT}.short`, { method: "PUT", body: "x" })).status).toBe(404);
    expect((await call(`/up/${ACCOUNT}.${TICKET}`, { method: "PUT", body: "x", headers: { "content-length": String(30 * 1024 * 1024) } })).status).toBe(404);
  });

  it("serves a download as an attachment that a browser will not open, and nothing for a bad ticket", async () => {
    const file = await call(`/dl/${ACCOUNT}.${TICKET}`);
    expect(file.status).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(file.headers.get("content-type")).toBe("application/octet-stream");
    expect(file.headers.get("content-disposition")).toBe("attachment");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(file.headers.get("cache-control")).toBe("no-store");
    expect((await call(`/dl/${ACCOUNT}.${"x".repeat(43)}`)).status).toBe(404);
    expect((await call(`/dl/${ACCOUNT}.${TICKET}`, { method: "POST" })).status).toBe(404);
    expect((await call(`/dl/../etc`)).status).toBe(404);
  });
});
