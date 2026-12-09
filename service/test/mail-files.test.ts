import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import type { Outcome } from "../src/email-store";
import { fileAddress } from "../src/files";
import { forgetMisses, forStaging, operatorBox, receiveMail, RetryLater, usernameOf, type Parsed } from "../src/mail-in";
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

describe("staging addresses on a shared mail domain", () => {
  it("reads the username and operator mailbox behind the suffix, with or without a tag", () => {
    expect(usernameOf(`ada-colton-staging@${DOMAIN}`, DOMAIN, "-staging")).toBe("colton");
    expect(usernameOf(`ada-colton-staging+billing@${DOMAIN}`, DOMAIN, "-staging")).toBe("colton");
    expect(usernameOf(`ada-colton@${DOMAIN}`, DOMAIN, "-staging")).toBe("colton");
    expect(usernameOf(`ada-colton-staging@${DOMAIN}`, DOMAIN)).toBe("staging");
    expect(usernameOf(`colton-staging@${DOMAIN}`, DOMAIN, "-staging")).toBeNull();
    expect(operatorBox(`privacy-staging+x@${DOMAIN}`, DOMAIN, "-staging")).toBe("privacy");
    expect(operatorBox(`privacy-staging@${DOMAIN}`, DOMAIN)).toBeNull();
    expect(operatorBox(`privacy@${DOMAIN}`, DOMAIN)).toBe("privacy");
  });

  it.each([
    [`ada-colton-staging@${DOMAIN}`, true], [`Ada-Colton-STAGING+tag@${DOMAIN}`, true], [`privacy-staging@${DOMAIN}`, true],
    [`ada-colton@${DOMAIN}`, false], [`-staging@${DOMAIN}`, false], [`ada-colton+x-staging@${DOMAIN}`, false],
    [`ada-colton-staging@other.example`, false], [`ada-stagingx@${DOMAIN}`, false], [7, false],
  ])("%s is for staging: %s", (to, expected) => {
    expect(forStaging(to, DOMAIN)).toBe(expected);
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

  it("forwards operator mail and hands it to the operator's agent, and asks for a retry when neither worked", async () => {
    const forwarded: string[] = [];
    const delivered: unknown[] = [];
    const mail = (to: string, forwardFails = false) => {
      const m = message(to);
      return { ...m, message: { ...m.message, from: "pat@example.com", forward: async (dest: string) => { if (forwardFails) throw new Error("no"); forwarded.push(dest); } } };
    };
    const operator = (ok: boolean) => ({ forwardTo: "owner@example.com", deliver: async (got: unknown) => { delivered.push(got); return ok; } });
    const one = mail(`Privacy+tag@${DOMAIN}`);
    const { parts: p, seen } = parts();
    await receiveMail(one.message, { ...p, operator: operator(true) });
    expect(one.state.rejected).toBeNull();
    expect(forwarded).toEqual(["owner@example.com"]);
    expect(delivered).toEqual([{ box: "privacy", from: "pat@example.com", subject: "s", text: "t" }]);
    expect(seen.lookups).toEqual([]);
    await receiveMail(mail(`abuse@${DOMAIN}`, true).message, { ...p, operator: operator(true) });
    expect(delivered.at(-1)).toMatchObject({ box: "abuse", text: "t\n\n(Forwarding this email to the operator's own mailbox failed: no. Tell the operator.)" });
    await receiveMail(mail(`abuse@${DOMAIN}`).message, { ...p, operator: operator(false) });
    await expect(receiveMail(mail(`abuse@${DOMAIN}`, true).message, { ...p, operator: operator(false) })).rejects.toThrow("retry");
    const unset = mail(`privacy@${DOMAIN}`);
    await receiveMail(unset.message, p);
    expect(unset.state.rejected).toBe("no such address");
    const elsewhere = mail("privacy@other.example");
    await receiveMail(elsewhere.message, { ...p, operator: operator(true) });
    expect(elsewhere.state.rejected).toBe("no such address");
    forwarded.length = 0;
    delivered.length = 0;
    await receiveMail(mail(`legal@${DOMAIN}`).message, { ...p, parse: async () => { throw new Error("bad mime"); }, operator: operator(true) });
    await receiveMail({ ...mail(`legal@${DOMAIN}`).message, rawSize: 1e9 }, { ...p, operator: operator(true) });
    expect(forwarded).toHaveLength(2);
    expect(delivered).toEqual(Array(2).fill({ box: "legal", from: "pat@example.com", subject: "", text: "(This email was too large or too damaged to show here.)" }));
  });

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
    await expect(receiveMail(message(`ada-colton@${DOMAIN}`).message, parts({ retry: "rate" }).parts)).rejects.toBeInstanceOf(RetryLater);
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
  const FILE_KEY = "f".repeat(48);
  const env: StageEnv = { STAGE: "staging", PUBLIC_ORIGIN: ORIGIN, MCP_RESOURCE: `${ORIGIN}/mcp`, AUTH_ISSUER: "", SESSION_KEY: FILE_KEY };
  const at = async (kind: "up" | "dl", account: string, ticket: string) => (await fileAddress(FILE_KEY, ORIGIN, kind, account, ticket)).slice(ORIGIN.length);
  const calls: { kind: string; account: string; ticket: string; size?: number }[] = [];
  const USED = "u".repeat(43);
  const app = createApp({
    keysFor: () => { throw new Error("not used"); },
    serveMcp: async () => new Response("mcp"),
    serveLink: async () => new Response("link"),
    files: {
      async uploadSize(_env, _account, ticket) {
        return ticket === TICKET || ticket === USED ? 4 : null;
      },
      async upload(_env, account, ticket, bytes) {
        calls.push({ kind: "up", account, ticket, size: bytes.byteLength });
        return bytes.byteLength !== 4 ? "size" : new Uint8Array(bytes)[0] === 9 ? "digest" : ticket === USED ? "gone" : "stored";
      },
      async download(_env, account, ticket) {
        calls.push({ kind: "dl", account, ticket });
        return ticket === TICKET ? { name: "a.pdf", size: 3, sha256: "ab".repeat(32), bytes: [new Uint8Array([1, 2]).buffer, new Uint8Array([3]).buffer] } : null;
      },
    },
  });
  const call = (path: string, init: RequestInit = {}) => app(new Request(`${ORIGIN}${path}`, init), env, {} as ExecutionContext);

  it("builds signed addresses, and turns an unsigned or wrongly signed one away before any account is looked at", async () => {
    const made = await fileAddress(FILE_KEY, ORIGIN, "dl", ACCOUNT, TICKET);
    expect(made).toMatch(new RegExp(`^${ORIGIN}/dl/${ACCOUNT}\.${TICKET}\.[0-9a-f]{32}$`));
    const before = calls.length;
    expect((await call(`/dl/${ACCOUNT}.${TICKET}`)).status).toBe(404);
    expect((await call(`/dl/${ACCOUNT}.${TICKET}.${"0".repeat(32)}`)).status).toBe(404);
    expect((await call((await at("up", ACCOUNT, TICKET)).replace("/up/", "/dl/"))).status).toBe(404);
    expect((await call(`/up/${ACCOUNT}.${TICKET}.${"0".repeat(32)}`, { method: "PUT", body: new Uint8Array([1, 2, 3, 4]), headers: { "content-length": "4" } })).status).toBe(404);
    expect(calls.length).toBe(before);
  });

  it("accepts an upload once the bytes arrive, and refuses a wrong file", async () => {
    const good = await call(await at("up", ACCOUNT, TICKET), { method: "PUT", body: new Uint8Array([1, 2, 3, 4]), headers: { "content-length": "4" } });
    expect(good.status).toBe(200);
    expect(await good.json()).toEqual({ uploaded: true });
    expect(calls.filter((c) => c.kind === "up")).toHaveLength(1);
    expect((await call(await at("up", ACCOUNT, TICKET), { method: "GET" })).status).toBe(404);
    expect((await call(`/up/not-an-account.${TICKET}`, { method: "PUT", body: "x" })).status).toBe(404);
    expect((await call(`/up/${ACCOUNT}.short`, { method: "PUT", body: "x" })).status).toBe(404);
  });

  it("says in plain words why an upload was refused", async () => {
    const put = (ticket: string, bytes: number[], headers: Record<string, string> = { "content-length": String(bytes.length) }) =>
      at("up", ACCOUNT, ticket).then((path) => call(path, { method: "PUT", body: new Uint8Array(bytes), headers }));
    const said = async (response: Response) => ((await response.json()) as { error: string }).error;

    const unknown = await put("x".repeat(43), [1, 2, 3, 4]);
    expect(unknown.status).toBe(410);
    expect(unknown.headers.get("content-type")).toContain("application/json");
    const unknownSaid = await said(unknown);
    expect(unknownSaid).toContain("expired or was already used");
    expect(unknownSaid).toContain("email_attach");
    const used = await put(USED, [1, 2, 3, 4]);
    expect(used.status).toBe(410);
    expect(await said(used)).toBe(unknownSaid);

    const short = await put(TICKET, [1]);
    expect(short.status).toBe(400);
    expect(await said(short)).toContain("the file is 1 bytes but email_attach was told 4");
    const long = await put(TICKET, [1, 2, 3, 4, 5, 6]);
    expect(long.status).toBe(413);
    expect(await said(long)).toContain("the file is 6 bytes but email_attach was told 4");
    const huge = await call(await at("up", ACCOUNT, TICKET), { method: "PUT", body: "x", headers: { "content-length": String(30 * 1024 * 1024) } });
    expect(huge.status).toBe(413);
    expect(await said(huge)).toContain("email_attach");
    const unsized = await put(TICKET, [1, 2, 3, 4], {});
    expect(unsized.status).toBe(411);
    expect(await said(unsized)).toContain("curl --upload-file");

    const wrong = await put(TICKET, [9, 2, 3, 4]);
    expect(wrong.status).toBe(422);
    expect(await said(wrong)).toContain("SHA-256 does not match");
    expect((await put(TICKET, [9, 2, 3, 4])).status).toBe(422);
  });

  it("serves a download as an attachment that a browser will not open, and nothing for a bad ticket", async () => {
    const file = await call(await at("dl", ACCOUNT, TICKET));
    expect(file.status).toBe(200);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
    expect(file.headers.get("content-type")).toBe("application/octet-stream");
    expect(file.headers.get("content-disposition")).toBe("attachment");
    expect(file.headers.get("x-content-type-options")).toBe("nosniff");
    expect(file.headers.get("cache-control")).toBe("no-store");
    expect((await call(await at("dl", ACCOUNT, "x".repeat(43)))).status).toBe(404);
    expect((await call(await at("dl", ACCOUNT, TICKET), { method: "POST" })).status).toBe(404);
    expect((await call(`/dl/../etc`)).status).toBe(404);
  });
});
