import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { Account } from "../../src/account";
import { AccountStore, LIMITS } from "../../src/account-store";
import { compose, MAIL_KINDS, PREF_OF, releasesAfter, RELEASES_PER_MAIL } from "../../src/mails";
import { NEWS } from "../../src/news";
import { verify } from "../../src/signed";

type Stub = DurableObjectStub<Account>;
type Sent = { from: { email: string; name: string }; to: string; subject: string; text: string; html: string; headers?: Record<string, string> };
const accounts = (env as unknown as { ACCOUNT: DurableObjectNamespace<Account> }).ACCOUNT;
let serial = 0;
const fresh = () => accounts.get(accounts.idFromName(`mails-${++serial}`));
const A = "a".repeat(32);
const B = "b".repeat(32);
const KEY = "k".repeat(48);
const DOMAIN = "staging.teammatecomms.app";
const AUTH = "mx.cloudflare.net; dkim=pass header.d=example.com; dmarc=pass header.from=example.com";
const CONTEXT = { origin: "https://comms.example", domain: "mail.example", unsubscribe: "https://comms.example/unsubscribe?t=x" };
const LATEST = NEWS[NEWS.length - 1]!.version;

const dash = (account: Stub, action: string, input: Record<string, unknown> = {}) => account.dashboard(action, input) as Promise<Record<string, unknown>>;
const storeOf = (account: Stub, clock: { now: number }) =>
  runInDurableObject(account, async (_instance, state) => new AccountStore(state.storage.sql, (run) => state.storage.transactionSync(run), () => clock.now));
const queued = (account: Stub) =>
  runInDurableObject(account, async (_instance, state) => state.storage.sql.exec("SELECT kind FROM notices ORDER BY id").toArray().map((r) => String(r.kind)));

async function wired(account: Stub, allowed = true) {
  const sent: Sent[] = [];
  await runInDurableObject(account, async (instance) => {
    Object.assign((instance as unknown as { env: Record<string, unknown> }).env, {
      WORKOS_API_KEY: "sk_test", MAIL_DOMAIN: DOMAIN, PUBLIC_ORIGIN: "https://comms.example", SESSION_KEY: KEY, STAGE: "staging",
      EMAIL: { async send(message: Sent) { sent.push(message); } },
    });
    const real = instance as unknown as Account;
    real.sendAllowed = async () => allowed;
    real.fetcher = async (url) => new Response(JSON.stringify(url.endsWith("/users/user_01ABC") ? { email: "me@example.com" } : {}));
  });
  return sent;
}

const incoming = (to: string, from: string) => ({
  to, rawSize: 2_000,
  headers: [{ key: "authentication-results", value: AUTH }, { key: "from", value: `Pat <${from}>` }],
  parsedFrom: from, subject: "<b>Pay now</b>", text: "Body", html: "", attachments: [],
});

describe("what an email says", () => {
  it("renders every kind as text and as escaped HTML", () => {
    const data = { agent: "<img src=x>", from: "pat@example.com", to: "ada-colton@mail.example", address: "ada-colton@mail.example", limit: 50, fails: 5, unread: 3, after: "0.16.0", at: Date.UTC(2026, 11, 2, 9, 14), label: "a\r\nb", place: "Lyon, FR" };
    for (const kind of MAIL_KINDS) {
      const mail = compose(kind, data, CONTEXT)!;
      expect(/[\r\n]/.test(mail.subject)).toBe(false);
      expect(mail.subject.length).toBeGreaterThan(5);
      expect(mail.html).toContain("Teammate Comms");
      expect(mail.html).not.toContain("<img");
      expect(mail.text).not.toContain("\r");
      expect(mail.text).toContain("https://comms.example/");
      expect(Boolean(mail.headers), kind).toBe(Boolean(PREF_OF[kind]));
      expect(mail.text.includes("unsubscribe?t=x"), kind).toBe(Boolean(PREF_OF[kind]));
      expect(mail.from.email).toMatch(/^(security|notifications)@mail\.example$/);
    }
    expect(compose("signin", data, CONTEXT)!.text).toContain("Time: 2 December 2026 at 09:14 UTC");
    expect(compose("release", data, { ...CONTEXT, unsubscribe: null })!.headers).toBeUndefined();
    expect(compose("deleted", data, CONTEXT)!.text).not.toContain("app#notifications");
    const sly = compose("sender", { agent: "ada", from: 'x"><a href="https://evil.example">y</a>@example.com', to: "a@b.example" }, CONTEXT)!;
    expect(sly.html).not.toContain("https://evil.example\"");
    expect(sly.html).not.toContain("<a href=\"https://evil");
  });

  it("lists only the releases an account has not been mailed about", () => {
    expect(releasesAfter(LATEST)).toEqual([]);
    expect(compose("release", { after: LATEST }, CONTEXT)).toBeNull();
    expect(releasesAfter("0.0.1")).toHaveLength(Math.min(RELEASES_PER_MAIL, NEWS.length));
    const mail = compose("release", { after: NEWS[NEWS.length - 2]!.version }, CONTEXT)!;
    expect(mail.subject).toBe(`New in Teammate Comms ${LATEST}`);
    expect(mail.headers).toEqual({ "List-Unsubscribe": "<https://comms.example/unsubscribe?t=x>", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  });
});

describe("the queue of emails for the person", () => {
  it("skips a kind that is turned off, repeats nothing while a hold lasts, and stays bounded", async () => {
    const account = fresh();
    const clock = { now: 1_000_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
    store.migrate();
    expect(store.mailPrefs()).toEqual({ releases: true, senders: true, trouble: true });
    const hold = { key: "limit|x", ms: LIMITS.troubleNoticeHoldMs };
    store.mailNotice("limit", { agent: "ada" }, hold);
    store.mailNotice("limit", { agent: "ada" }, hold);
    expect(store.pendingNotices().map((n) => n.kind)).toEqual(["limit"]);
    clock.now += LIMITS.troubleNoticeHoldMs + 1;
    store.mailNotice("limit", { agent: "ada" }, hold);
    expect(store.pendingNotices()).toHaveLength(2);

    expect(store.setMailPref("nonsense", false)).toHaveProperty("error");
    expect(store.setMailPref("trouble", "no")).toHaveProperty("error");
    expect(store.setMailPref("trouble", false)).toEqual({ releases: true, senders: true, trouble: false });
    expect(store.pendingNotices()).toEqual([]);
    store.mailNotice("wake", { agent: "bot" });
    store.mailNotice("full", { agent: "ada" });
    expect(store.pendingNotices()).toEqual([]);
    store.mailNotice("signin", {});
    expect(store.pendingNotices().map((n) => n.kind)).toEqual(["signin"]);

    for (let i = 0; i < 6; i++) store.mailNotice("sender", { from: `p${i}@example.com` }, { key: `sender|a|p${i}`, ms: 1_000, perHour: LIMITS.senderNoticesPerHour });
    expect(store.pendingNotices().filter((n) => n.kind === "sender")).toHaveLength(LIMITS.senderNoticesPerHour);
    store.dropNotices();
    for (let i = 0; i < LIMITS.optionalNoticesPerDay + 5; i++) store.mailNotice("release", { after: "0.1.0" });
    expect(store.pendingNotices().length).toBeLessThan(LIMITS.optionalNoticesPerDay);
    store.dropNotices();
    for (let i = 0; i < LIMITS.noticesQueued + 5; i++) store.mailNotice("signin", {});
    expect(store.pendingNotices()).toHaveLength(LIMITS.noticesQueued);
    clock.now += LIMITS.noticeKeepMs + 1;
    expect(store.pendingNotices()).toEqual([]);
    });
  });

  it("mails a release once, and never about versions from before the account was first asked", async () => {
    const account = fresh();
    const store = await storeOf(account, { now: Date.now() });
    await runInDurableObject(account, async (_instance, state) => {
      const set = (version: string) => state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'release_mailed'", version);
      store.migrate();
      store.releaseDue();
      store.releaseDue();
      expect(store.pendingNotices()).toEqual([]);
      set("0.16.0");
      store.releaseDue();
      store.releaseDue();
      expect(store.pendingNotices()).toEqual([{ id: expect.any(Number), kind: "release", data: { after: "0.16.0" } }]);
      set("99.0.0");
      store.releaseDue();
      expect(store.pendingNotices()).toHaveLength(1);
    });
  });
});

describe("emails sent to the person", () => {
  it("welcomes a new account once, and offers a signed way out of optional emails", async () => {
    const account = fresh();
    const sent = await wired(account);
    await account.seeSignIn({ id: A, kind: "dashboard", subject: "user_01ABC" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ to: "me@example.com", subject: "Welcome to Teammate Comms", from: { email: `notifications@${DOMAIN}`, name: "Teammate Comms" } });
    expect(sent[0]!.headers).toBeUndefined();
    expect(await queued(account)).toEqual([]);

    await runInDurableObject(account, async (instance, state) => {
      state.storage.sql.exec("UPDATE meta SET value = '0.16.0' WHERE key = 'release_mailed'");
      (instance as unknown as { store: AccountStore }).store.releaseDue();
      await (instance as unknown as { flushNotices(): Promise<void> }).flushNotices();
    });
    expect(sent).toHaveLength(2);
    const link = /unsubscribe\?t=(\S+)/.exec(sent[1]!.text)![1]!;
    expect(sent[1]!.headers!["List-Unsubscribe"]).toBe(`<https://comms.example/unsubscribe?t=${link}>`);
    const claims = await verify("unsub", [KEY], link);
    expect(claims).toMatchObject({ k: "releases", s: "staging", d: account.id.toString() });
    const left = Number(claims!.e) - Math.floor(Date.now() / 1000);
    expect(left).toBeGreaterThan(365 * 86_400 - 60);
    expect(left).toBeLessThanOrEqual(365 * 86_400);

    expect(await account.unsubscribe("nonsense")).toBe(false);
    expect(await account.unsubscribe("releases")).toBe(true);
    expect((await dash(account, "state")).notifications).toEqual({ releases: false, senders: true, trouble: true });
    expect(await dash(account, "notifications", { key: "releases", on: true })).toEqual({ releases: true, senders: true, trouble: true });
    expect(await dash(account, "notifications", { key: "security", on: false })).toHaveProperty("error");
    expect((await dash(account, "export")).emails_to_you).toEqual({ releases: true, senders: true, trouble: true });
  });

  it("keeps an email queued while the service may not send, and drops it where sending is not set up", async () => {
    const account = fresh();
    const sent = await wired(account, false);
    await account.seeSignIn({ id: A, kind: "app", subject: "user_01ABC" });
    await account.seeSignIn({ id: B, kind: "app", subject: "user_01ABC", label: "codex", place: "Lyon, FR" });
    await new Promise((done) => setTimeout(done, 50));
    expect(sent).toEqual([]);
    expect(await queued(account)).toEqual(["welcome", "signin"]);
    await runInDurableObject(account, async (instance) => {
      (instance as unknown as Account).sendAllowed = async () => true;
      await (instance as unknown as { flushNotices(): Promise<void> }).flushNotices();
    });
    expect(sent.map((m) => m.subject)).toEqual(["Welcome to Teammate Comms", "New sign-in to Teammate Comms"]);
    expect(sent[1]!.from.email).toBe(`security@${DOMAIN}`);

    const bare = fresh();
    await runInDurableObject(bare, async (instance) => { delete (instance as unknown as { env: Record<string, unknown> }).env.EMAIL; });
    await bare.seeSignIn({ id: A, kind: "app", subject: "user_01ABC" });
    await vi.waitFor(async () => expect(await queued(bare)).toEqual([]));
  });

  it("tells the person once about a new sender, and about an address that used up its sends", async () => {
    const account = fresh();
    const ada = (await account.register({ name: "ada" })) as { agent: string; key: string };
    await dash(account, "email/username", { username: "colton" });
    const address = String((await dash(account, "email/address-create", { agent: "ada" })).address);
    const sent = await wired(account);
    await account.seeSignIn({ id: A, kind: "app", subject: "user_01ABC" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    sent.length = 0;

    await account.emailReceive(incoming(address, "pat@example.com"));
    await account.emailReceive(incoming(address, "pat@example.com"));
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]!.subject).toBe("Someone new emailed ada");
    expect(sent[0]!.text).toContain("From: pat@example.com");
    expect(sent[0]!.html).not.toContain("Pay now");

    await dash(account, "email/settings", { address, settings: { senders: ["sam@example.com"], send_to: ["sam@example.com"], send_per_day: 1 } });
    await account.emailReceive(incoming(address, "sam@example.com"));
    const mail = { from: address, to: "sam@example.com", subject: "Hi", body: "Hello" };
    expect(await account.emailSend(ada, mail)).not.toHaveProperty("error");
    expect(await account.emailSend(ada, mail)).toHaveProperty("error");
    expect(await account.emailSend(ada, mail)).toHaveProperty("error");
    await vi.waitFor(() => expect(sent.map((m) => m.subject)).toContain("ada has used all of today's email sends"));
    await new Promise((done) => setTimeout(done, 50));
    expect(sent.filter((m) => m.subject.includes("used all"))).toHaveLength(1);
    expect(sent.filter((m) => m.subject.startsWith("Someone new"))).toHaveLength(1);
  });

  it("gives up on an email the sending service keeps refusing, without holding back the others, and retries on the alarm", async () => {
    const account = fresh();
    const sent = await wired(account);
    let attempts = 0;
    await runInDurableObject(account, async (instance) => {
      (instance as unknown as { env: Record<string, unknown> }).env.EMAIL = {
        async send(message: Sent) {
          if (message.subject.startsWith("Welcome")) {
            attempts++;
            throw Object.assign(new Error("no"), { code: "E_DELIVERY_FAILED" });
          }
          sent.push(message);
        },
      };
    });
    await account.seeSignIn({ id: A, kind: "app", subject: "user_01ABC" });
    await account.seeSignIn({ id: B, kind: "app", subject: "user_01ABC" });
    await vi.waitFor(() => expect(sent.map((m) => m.subject)).toEqual(["New sign-in to Teammate Comms"]));
    await vi.waitFor(async () => expect(await runInDurableObject(account, async (_instance, state) => state.storage.getAlarm())).not.toBeNull());
    expect(await queued(account)).toEqual(["welcome"]);
    for (let i = 0; i < LIMITS.noticeTries; i++) {
      await runInDurableObject(account, async (instance) => (instance as unknown as { flushNotices(): Promise<void> }).flushNotices());
    }
    expect(await queued(account)).toEqual([]);
    expect(attempts).toBe(LIMITS.noticeTries);
    expect(sent).toHaveLength(1);
  });

  it("confirms a deleted account after everything is erased", async () => {
    const account = fresh();
    const sent = await wired(account);
    await account.seeSignIn({ id: A, kind: "dashboard", subject: "user_01ABC" });
    expect(await dash(account, "account/delete", { confirm: "DELETE" })).toEqual({ deleted: true });
    await vi.waitFor(() => expect(sent.map((m) => m.subject)).toContain("Your Teammate Comms account has been deleted"));
    expect(sent.at(-1)).toMatchObject({ to: "me@example.com", from: { email: `security@${DOMAIN}` } });
    expect(await queued(account)).toEqual([]);
  });

  it("removes the sign-in record at the provider when an account is deleted, and says so when it could not", async () => {
    const account = fresh();
    await wired(account);
    const asked: string[] = [];
    let ok = true;
    await runInDurableObject(account, async (instance) => {
      (instance as unknown as Account).fetcher = async (url, init) => {
        asked.push(`${init?.method ?? "GET"} ${url.slice(url.indexOf("/users/"))}`);
        return init?.method === "DELETE" && !ok ? new Response("{}", { status: 500 }) : new Response(JSON.stringify({ email: "me@example.com" }));
      };
    });
    await account.seeSignIn({ id: A, kind: "dashboard", subject: "user_01ABC" });
    expect(await dash(account, "account/delete", { confirm: "DELETE" })).toEqual({ deleted: true });
    expect(asked).toContain("DELETE /users/user_01ABC");
    expect(await account.seeSignIn({ id: A, kind: "dashboard", subject: "user_01ABC" })).toEqual({ revoked: true });
    ok = false;
    const other = fresh();
    await wired(other);
    await runInDurableObject(other, async (instance) => {
      (instance as unknown as Account).fetcher = async (_url, init) => (init?.method === "DELETE" ? new Response("{}", { status: 500 }) : new Response(JSON.stringify({ email: "me@example.com" })));
    });
    await other.seeSignIn({ id: A, kind: "dashboard", subject: "user_01DEF" });
    const kept = await dash(other, "account/delete", { confirm: "DELETE" });
    expect(kept.deleted).toBe(true);
    expect(String(kept.sign_in_kept)).toContain("could not be removed");
    expect(await other.seeSignIn({ id: A, kind: "dashboard", subject: "user_01DEF" })).toEqual({ revoked: false });
  });

  it("erases the account when the provider says its person was deleted, and only for that person", async () => {
    const account = fresh();
    const sent = await wired(account);
    await account.seeSignIn({ id: A, kind: "dashboard", subject: "user_01ABC" });
    await account.register({ name: "helper" });
    expect(await account.providerDeleted("user_OTHER")).toBe(false);
    expect(await account.providerDeleted("")).toBe(false);
    expect((await dash(account, "export", {})).agents).toHaveLength(1);
    expect(await account.providerDeleted("user_01ABC")).toBe(true);
    expect((await dash(account, "export", {})).agents).toEqual([]);
    expect(await account.providerDeleted("user_01ABC")).toBe(true);
    expect(sent.map((m) => m.subject)).not.toContain("Your Teammate Comms account has been deleted");
  });

  it("keeps an account the provider deleted from being started again", async () => {
    const account = fresh();
    await wired(account);
    await account.register({ name: "helper" });
    expect(await account.providerDeleted("user_01ABC")).toBe(true);
    expect(await account.seeSignIn({ id: A, kind: "app", subject: "user_01ABC" })).toEqual({ revoked: true });
    expect(await account.register({ name: "helper" })).toEqual({ error: "this account was deleted" });
    const data = await dash(account, "export", {});
    expect(data.agents).toEqual([]);
    expect(data.sign_ins).toEqual([]);
  });

  it("exports sign-ins without their ids, and forgets old sign-in records on the daily sweep", async () => {
    const account = fresh();
    const clock = { now: 1_000_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.seeSignIn(A, { kind: "dashboard", subject: "user_01ABC", label: "Chrome on Windows", place: "Calgary, AB, CA" });
      store.seeSignIn(B, { kind: "app", subject: "user_01ABC", client: "client_1" });
      store.revokeSignIn(B, "dead", () => "i");
      const out = store.exportAll() as unknown as { sign_ins: Record<string, unknown>[] };
      expect(out.sign_ins).toHaveLength(2);
      expect(out.sign_ins[0]).toMatchObject({ kind: "dashboard", label: "Chrome on Windows", place: "Calgary, AB, CA" });
      expect(JSON.stringify(out.sign_ins)).not.toContain(A);
      clock.now += LIMITS.signInKeepMs + 1;
      store.sweep();
      expect(store.signIns().map((s) => s.id)).toEqual([B]);
      clock.now += LIMITS.revokedSignInKeepMs;
      store.sweep();
      expect(store.signIns()).toEqual([]);
    });
  });

  it("checks for a release on the daily sweep", async () => {
    const account = fresh();
    await account.register({ name: "ada" });
    const sent = await wired(account);
    await account.seeSignIn({ id: A, kind: "app", subject: "user_01ABC" });
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    await runInDurableObject(account, async (_instance, state) => {
      state.storage.sql.exec("UPDATE meta SET value = '0.16.0' WHERE key = 'release_mailed'");
      state.storage.sql.exec("INSERT INTO meta(key, value) VALUES('sweep_at', '1') ON CONFLICT(key) DO UPDATE SET value = '1'");
      await state.storage.setAlarm(Date.now());
    });
    sent.length = 0;
    await runDurableObjectAlarm(account);
    expect(sent.map((m) => m.subject)).toEqual([`New in Teammate Comms ${LATEST}`]);
  });
});
