import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Account } from "../../src/account";
import { AccountStore } from "../../src/account-store";
import type { Directory } from "../../src/directory";
import { EmailStore } from "../../src/email-store";
import worker, { handedIn, handOff, type Env, type HandedMail, type HandedOutcome } from "../../src/index";
import { RetryLater } from "../../src/mail-in";
import { mailSuffix, STAGING_SUFFIX } from "../../src/stage";

const base = env as unknown as Env;
const DOMAIN = "staging.teammatecomms.app";
const bindings = env as unknown as { ACCOUNT: DurableObjectNamespace<Account>; DIRECTORY: DurableObjectNamespace<Directory> };

function inbound(to: string, more: Partial<{ rawSize: number; raw: ArrayBuffer | ReadableStream<Uint8Array> }> = {}) {
  const state = { rejected: null as string | null, forwarded: [] as string[] };
  return {
    state,
    message: {
      to, from: "pat@example.com", rawSize: more.rawSize ?? 5, raw: more.raw ?? new TextEncoder().encode("hello").buffer as ArrayBuffer,
      setReject: (reason: string) => { state.rejected = reason; },
      forward: async (dest: string) => { state.forwarded.push(dest); },
    },
  };
}

describe("the staging suffix", () => {
  it("is used only on staging, and only when the setting names it exactly", () => {
    expect(mailSuffix({ STAGE: "staging", MAIL_SUFFIX: STAGING_SUFFIX })).toBe("-staging");
    expect(mailSuffix({ STAGE: "staging", MAIL_SUFFIX: "" })).toBe("");
    expect(mailSuffix({ STAGE: "staging", MAIL_SUFFIX: "-other" })).toBe("");
    expect(mailSuffix({ STAGE: "production", MAIL_SUFFIX: STAGING_SUFFIX })).toBe("");
  });

  it("ends every address staging gives out", async () => {
    const account = bindings.ACCOUNT.get(bindings.ACCOUNT.idFromName("handoff-suffix"));
    await runInDurableObject(account, async (_instance, state) => {
      const store = new AccountStore(state.storage.sql, (run) => state.storage.transactionSync(run), () => 1_800_000_000_000);
      const emails = new EmailStore(state.storage.sql, (run) => state.storage.transactionSync(run), () => 1_800_000_000_000, store, DOMAIN, STAGING_SUFFIX);
      store.register("ada", "h", "i", {});
      emails.setUsername("colton");
      expect(emails.addressFor("ada")).toMatchObject({ address: `ada-colton-staging@${DOMAIN}` });
      expect(emails.createAddress("ada")).toMatchObject({ address: `ada-colton-staging@${DOMAIN}` });
    });
  });

  it("is a username production never gives out", async () => {
    const directory = bindings.DIRECTORY.get(bindings.DIRECTORY.idFromName("handoff-dir"));
    expect(await directory.claim("acct-1", "staging")).toEqual({ error: "that username is not available. Choose another" });
  });
});

describe("production handing staging mail over", () => {
  const production = (staging?: Env["STAGING_MAIL"]) => ({ ...base, STAGE: "production", STAGING_MAIL: staging }) as Env;

  it("passes the message and applies staging's answer", async () => {
    const got: { mail: HandedMail; forward: unknown }[] = [];
    let answer: HandedOutcome = {};
    const staging = { receive: async (mail: HandedMail, forward?: (to: string) => Promise<unknown>) => { got.push({ mail, forward }); await forward?.("owner@example.com"); return answer; } };
    const one = inbound(`ada-colton-staging+tag@${DOMAIN}`, { raw: new Response("hello").body as ReadableStream<Uint8Array> });
    await handOff(one.message, production(staging));
    expect(one.state.rejected).toBeNull();
    expect(got[0]!.mail).toMatchObject({ to: `ada-colton-staging+tag@${DOMAIN}`, from: "pat@example.com", rawSize: 5 });
    expect(new TextDecoder().decode(got[0]!.mail.raw)).toBe("hello");
    expect(one.state.forwarded).toEqual(["owner@example.com"]);

    answer = { reject: "no such address" };
    const two = inbound(`ada-colton-staging@${DOMAIN}`);
    await handOff(two.message, production(staging));
    expect(two.state.rejected).toBe("no such address");

    answer = { retry: true };
    await expect(handOff(inbound(`ada-colton-staging@${DOMAIN}`).message, production(staging))).rejects.toBeInstanceOf(RetryLater);
  });

  it("sends no body for a message too large to read, refuses when staging is not bound, and asks for a retry when staging fails", async () => {
    const got: HandedMail[] = [];
    const staging = { receive: async (mail: HandedMail) => { got.push(mail); return {}; } };
    await handOff(inbound(`ada-colton-staging@${DOMAIN}`, { rawSize: 1e9 }).message, production(staging));
    expect(got[0]!.raw.byteLength).toBe(0);
    expect(got[0]!.rawSize).toBe(1e9);

    const unbound = inbound(`ada-colton-staging@${DOMAIN}`);
    await handOff(unbound.message, production());
    expect(unbound.state.rejected).toBe("no such address");

    const broken = { receive: async () => { throw new Error("down"); } };
    await expect(handOff(inbound(`ada-colton-staging@${DOMAIN}`).message, production(broken))).rejects.toBeInstanceOf(RetryLater);
  });
});

describe("staging taking handed mail", () => {
  const later = () => undefined;

  it("answers for an address nobody holds, and refuses outright when it is not staging", async () => {
    const staging = { ...base, STAGE: "staging", MAIL_SUFFIX: STAGING_SUFFIX } as Env;
    const mail = { to: `ada-nobody9-staging@${DOMAIN}`, from: "pat@example.com", rawSize: 5, raw: new ArrayBuffer(0) };
    expect(await handedIn(mail, undefined, staging, later)).toEqual({ reject: "no such address" });
    expect(await handedIn(mail, undefined, { ...staging, STAGE: "production" } as Env, later)).toEqual({ reject: "no such address" });
  });

  it("does not hand mail on again", async () => {
    let handed = 0;
    const staging = { ...base, STAGE: "staging", MAIL_SUFFIX: STAGING_SUFFIX, STAGING_MAIL: { receive: async () => { handed++; return {}; } } } as Env;
    await handedIn({ to: `ada-nobody8-staging@${DOMAIN}`, rawSize: 5, raw: new ArrayBuffer(0) }, undefined, staging, later);
    expect(handed).toBe(0);
  });
});

describe("the mail handler choosing where mail goes", () => {
  const context = () => {
    const waited: unknown[] = [];
    return { waited, ctx: { waitUntil: (work: unknown) => { waited.push(work); }, passThroughOnException: () => undefined } as unknown as ExecutionContext };
  };
  const binding = () => {
    const got: string[] = [];
    return { got, staging: { receive: async (mail: HandedMail) => { got.push(mail.to); return {} as HandedOutcome; } } };
  };

  it("on production hands over only mail for a staging address", async () => {
    const { got, staging } = binding();
    const production = { ...base, STAGE: "production", PUBLIC_ORIGIN: "https://comms.example", MCP_RESOURCE: "https://comms.example/mcp", STAGING_MAIL: staging } as Env;
    const forStaging = inbound(`ada-nobody7-staging@${DOMAIN}`);
    await worker.email(forStaging.message, production, context().ctx);
    expect(got).toEqual([`ada-nobody7-staging@${DOMAIN}`]);
    expect(forStaging.state.rejected).toBeNull();
    const own = inbound(`ada-nobody7@${DOMAIN}`);
    await worker.email(own.message, production, context().ctx);
    expect(got).toHaveLength(1);
    expect(own.state.rejected).toBe("no such address");
    const twice = inbound(`ada-staging-staging@${DOMAIN}`);
    await worker.email(twice.message, production, context().ctx);
    expect(got).toHaveLength(2);
  });

  it("on staging never hands over, and reads a doubled suffix as the reserved username", async () => {
    const { got, staging } = binding();
    const env = { ...base, STAGE: "staging", MAIL_SUFFIX: STAGING_SUFFIX, STAGING_MAIL: staging } as Env;
    for (const to of [`ada-nobody6-staging@${DOMAIN}`, `ada-staging-staging@${DOMAIN}`]) {
      const m = inbound(to);
      await worker.email(m.message, env, context().ctx);
      expect(m.state.rejected).toBe("no such address");
    }
    expect(got).toEqual([]);
  });

  it("on production asks the sender to retry without raising an alert when staging cannot take the mail", async () => {
    const production = { ...base, STAGE: "production", PUBLIC_ORIGIN: "https://comms.example", MCP_RESOURCE: "https://comms.example/mcp", STAGING_MAIL: { receive: async () => { throw new Error("down"); } } } as Env;
    const { waited, ctx } = context();
    await expect(worker.email(inbound(`ada-nobody5-staging@${DOMAIN}`).message, production, ctx)).rejects.toBeInstanceOf(RetryLater);
    expect(waited).toEqual([]);
  });
});
