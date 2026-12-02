import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { Account } from "../../src/account";
import { BAD_KEY, FOREIGN, LIMITS, REMOVED_SIGNIN } from "../../src/account-store";

type Stub = DurableObjectStub<Account>;
const accounts = (env as unknown as { ACCOUNT: DurableObjectNamespace<Account> }).ACCOUNT;
let serial = 0;
const fresh = () => accounts.get(accounts.idFromName(`signins-${++serial}`));
const A = "a".repeat(32);
const B = "b".repeat(32);
const SEEN = { label: "claude-code/2.0", place: "Winnipeg, Manitoba, CA" };

type Joined = { agent: string; key: string; error?: string; approval?: string; replaced?: boolean };
const join = async (account: Stub, name: string, signin: string | null, more: object = {}) =>
  (await account.register({ name, ...more }, "", signin ? { id: signin, ...SEEN } : null)) as Joined;
const as = (who: Joined, signin: string) => ({ agent: who.agent, key: who.key, signin });
const dash = (account: Stub, action: string, input: Record<string, unknown> = {}) => account.dashboard(action, input) as Promise<Record<string, unknown>>;
const enforce = (account: Stub) => runInDurableObject(account, async (instance) => {
  (instance as unknown as { store: { strict: boolean } }).store.strict = true;
});
const setEnv = (account: Stub, values: Record<string, unknown>) => runInDurableObject(account, async (instance) => {
  Object.assign((instance as unknown as { env: Record<string, unknown> }).env, values);
});

describe("the list of sign-ins", () => {
  it("records each one once, cleaned up, and says which agents it holds", async () => {
    const account = fresh();
    expect(await account.seeSignIn({ id: A, kind: "app", client: "client_x", subject: "user_01ABC", label: "claude\u0000code\n2.0", place: "Winnipeg" })).toEqual({ revoked: false });
    expect(await account.seeSignIn({ id: A, kind: "app" })).toEqual({ revoked: false });
    expect(await account.seeSignIn({ id: B, kind: "dashboard", label: "Mozilla/5.0" })).toEqual({ revoked: false });
    expect(await account.seeSignIn({ id: "not an id", kind: "app" })).toEqual({ revoked: false });
    await join(account, "ada", A);
    const state = await dash(account, "state", { signin: B });
    const list = state.signins as Record<string, unknown>[];
    expect(list).toHaveLength(2);
    expect(list.find((s) => s.id === A)).toMatchObject({ kind: "app", label: "claude code 2.0", place: "Winnipeg", revoked: false, agents: ["ada"], current: false });
    expect(list.find((s) => s.id === B)).toMatchObject({ kind: "dashboard", label: "Mozilla/5.0", place: null, agents: [], current: true });
    expect(JSON.stringify(state)).not.toContain("user_01ABC");
  });

  it("keeps a bounded number", async () => {
    const account = fresh();
    for (let i = 0; i < LIMITS.signIns + 3; i++) await account.seeSignIn({ id: i.toString(16).padStart(32, "0"), kind: "app" });
    expect(((await dash(account, "state")).signins as unknown[]).length).toBe(LIMITS.signIns);
  });
});

describe("while the rule is only observed", () => {
  it("refuses nothing, and still notes which sign-in holds each agent", async () => {
    const account = fresh();
    const ada = await join(account, "ada", A);
    expect(await join(account, "ada", B)).toMatchObject({ agent: "ada", replaced: true });
    const again = await join(account, "ada", A);
    expect(await account.roster(as(again, B))).toHaveProperty("agents");
    const bob = await join(account, "bob", B);
    expect(await account.remove(as(bob, B), { name: "ada" })).toEqual({ removed: "ada" });
    expect(ada.key).toBeTruthy();
  });
});

describe("an agent name held by another sign-in", () => {
  it("cannot be taken over, used or removed without the person's approval", async () => {
    const account = fresh();
    await enforce(account);
    const ada = await join(account, "ada", A);
    const bob = await join(account, "bob", B);
    const refused = await join(account, "ada", B);
    expect(refused.error).toContain("different sign-in");
    expect(refused.approval).toMatch(/^[0-9a-f]{32}$/);
    expect((await join(account, "ada", B)).approval).toBe(refused.approval);
    expect(await account.roster(as(ada, A))).toHaveProperty("agents");
    expect(await account.roster(as(ada, B))).toEqual({ error: FOREIGN });
    expect(await account.remove(as(bob, B), { name: "ada" })).toMatchObject({ error: expect.stringContaining("Only your user") });
    expect(await account.roster(as(ada, A))).toHaveProperty("agents");

    const view = await dash(account, "approval", { id: refused.approval });
    expect(view).toMatchObject({ kind: "takeover", sentence: "Let a session from a different sign-in register as ada" });
    expect(JSON.stringify(view)).toContain("claude-code/2.0");
    expect(JSON.stringify(view)).toContain("Winnipeg");

    expect(await dash(account, "approvals/decide", { id: refused.approval, approve: true })).toEqual({ decided: "approved" });
    expect(await account.roster(as(ada, A))).toEqual({ error: BAD_KEY });
    const mine = await join(account, "ada", B);
    expect(mine).toMatchObject({ agent: "ada", replaced: true });
    expect(await account.roster(as(mine, B))).toHaveProperty("agents");
    expect((await join(account, "ada", A)).error).toContain("different sign-in");
    expect(await join(account, "ada", B)).toMatchObject({ replaced: true });
  });

  it("stays with its holder when the person denies, and the holder is told", async () => {
    const account = fresh();
    await enforce(account);
    const ada = await join(account, "ada", A);
    const refused = await join(account, "ada", B);
    expect(await dash(account, "approvals/decide", { id: refused.approval, approve: false })).toEqual({ decided: "denied" });
    const page = (await account.inbox(as(ada, A), {})) as { messages: { message: string }[] };
    expect(page.messages[0]!.message).toContain("denied");
    expect((await join(account, "ada", B)).error).toContain("different sign-in");
  });

  it("lets its own sign-in remove it, and a temporary agent from the same sign-in", async () => {
    const account = fresh();
    await enforce(account);
    const ada = await join(account, "ada", A);
    await join(account, "helper", A, { temporary: true });
    expect(await account.remove(as(ada, A), { name: "helper" })).toEqual({ removed: "helper" });
    expect(await account.remove(as(ada, A), { name: "ada" })).toEqual({ removed: "ada" });
  });

  it("an agent from before sign-ins were noted belongs to the first sign-in that proves its key", async () => {
    const account = fresh();
    const old = await join(account, "old", null);
    const idle = await join(account, "idle", null);
    await enforce(account);
    expect(await account.roster(as(old, A))).toHaveProperty("agents");
    expect(await account.roster(as(old, B))).toEqual({ error: FOREIGN });
    expect((await join(account, "idle", B)).approval).toMatch(/^[0-9a-f]{32}$/);
    expect(idle.key).toBeTruthy();
  });
});

describe("removing a sign-in", () => {
  it("shuts it out with the agents it holds, and ends the app's grant at the provider", async () => {
    const account = fresh();
    await enforce(account);
    await account.seeSignIn({ id: A, kind: "app", client: "client_x", subject: "user_01ABC", ...SEEN });
    await account.seeSignIn({ id: B, kind: "dashboard", subject: "user_01ABC" });
    const ada = await join(account, "ada", A);
    const asked: { url: string; method: string }[] = [];
    await setEnv(account, { WORKOS_API_KEY: "sk_test", EMAIL: undefined });
    await runInDurableObject(account, async (instance) => {
      instance.fetcher = async (url, init) => {
        asked.push({ url, method: String(init.method) });
        return new Response(null, { status: 204 });
      };
    });
    expect(await dash(account, "signins/revoke", { id: "f".repeat(32) })).toHaveProperty("error");
    expect(await dash(account, "signins/revoke", { id: A })).toEqual({ removed: A, agents: ["ada"], ended_at_provider: true });
    expect(asked).toEqual([{ url: "https://api.workos.com/user_management/users/user_01ABC/authorized_applications/client_x", method: "DELETE" }]);
    expect(await account.seeSignIn({ id: A, kind: "app" })).toEqual({ revoked: true });
    expect(await account.roster(as(ada, A))).toEqual({ error: BAD_KEY });
    expect(await join(account, "eve", A)).toEqual({ error: REMOVED_SIGNIN });
    for (let i = 0; i < LIMITS.signIns + 2; i++) await account.seeSignIn({ id: i.toString(16).padStart(32, "0"), kind: "app" });
    expect(await account.seeSignIn({ id: A, kind: "app" })).toEqual({ revoked: true });
    expect(await account.sessionsValidAfter(A)).toBe(Number.MAX_SAFE_INTEGER);
    expect(await account.sessionsValidAfter(B)).toBe(0);
    await account.seeSignIn({ id: B, kind: "dashboard" });
    expect(await dash(account, "signins/revoke", { id: B })).toEqual({ removed: B, agents: [], ended_at_provider: true });
    expect(asked).toHaveLength(1);
    expect(await account.sessionsValidAfter(B)).toBe(Number.MAX_SAFE_INTEGER);
    expect(((await dash(account, "state")).signins as { revoked: boolean }[]).filter((s) => s.revoked)).toHaveLength(2);
  });
});

describe("the email about a new sign-in", () => {
  it("goes to the person for every sign-in after the first, a few an hour at most", async () => {
    const account = fresh();
    const sent: { from: { email: string }; to: string; subject: string; text: string }[] = [];
    await setEnv(account, {
      WORKOS_API_KEY: "sk_test", MAIL_DOMAIN: "mail.example", PUBLIC_ORIGIN: "https://comms.example",
      EMAIL: { async send(message: (typeof sent)[number]) { sent.push(message); } },
    });
    await runInDurableObject(account, async (instance) => {
      instance.sendAllowed = async () => true;
      instance.fetcher = async (url) => new Response(JSON.stringify(url.endsWith("/users/user_01ABC") ? { email: "me@example.com" } : {}));
    });
    await account.seeSignIn({ id: A, kind: "app", subject: "user_01ABC", ...SEEN });
    await account.seeSignIn({ id: A, kind: "app", subject: "user_01ABC", ...SEEN });
    await account.seeSignIn({ id: B, kind: "dashboard", subject: "user_01ABC", label: "Mozilla/5.0\r\nBcc: x@evil.example", place: "Lyon, FR" });
    await vi.waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[0]!.subject).toBe("Welcome to Teammate Comms");
    expect(sent[1]).toMatchObject({ from: { email: "security@mail.example" }, to: "me@example.com", subject: "New sign-in to Teammate Comms" });
    expect(sent[1]!.text).toContain("Approximate location: Lyon, FR");
    expect(sent[1]!.text).toContain("App: Mozilla/5.0 Bcc: x@evil.example");
    expect(sent[1]!.text).toContain("https://comms.example/app");
    for (let i = 0; i < 8; i++) await account.seeSignIn({ id: i.toString(16).padStart(32, "c"), kind: "app", subject: "user_01ABC" });
    await vi.waitFor(() => expect(sent).toHaveLength(LIMITS.signInMailsPerHour + 1));
    await new Promise((done) => setTimeout(done, 100));
    expect(sent).toHaveLength(LIMITS.signInMailsPerHour + 1);
  });

  it("is skipped quietly when sending is not set up or the address is unknown", async () => {
    const account = fresh();
    await account.seeSignIn({ id: A, kind: "app", subject: "user_01ABC" });
    expect(await account.seeSignIn({ id: B, kind: "app", subject: "user_01ABC" })).toEqual({ revoked: false });
  });
});

describe("a hosted agent", () => {
  it("is known by its sign-in, so a run that has no key can still act as it", async () => {
    const account = fresh();
    const bot = await join(account, "bot", A, { kind: "cloud" });
    const ada = await join(account, "ada", A);
    expect(await account.roster({ agent: "bot", signin: A })).toHaveProperty("agents");
    expect(await account.roster({ agent: "bot", key: "wrong", signin: A })).toHaveProperty("agents");
    expect(await account.roster(as(bot, B))).toHaveProperty("agents");
    expect(await account.roster({ agent: "bot", signin: B })).toEqual({ error: BAD_KEY });
    expect(await account.roster({ agent: "bot" })).toEqual({ error: BAD_KEY });
    expect(await account.roster({ agent: "ada", signin: A })).toEqual({ error: BAD_KEY });
    expect(ada.key).toBeTruthy();
    await enforce(account);
    expect(await account.roster({ agent: "bot", signin: A })).toHaveProperty("agents");
    expect(await account.roster(as(bot, B))).toEqual({ error: FOREIGN });
  });
});
