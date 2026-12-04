import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Account } from "../../src/account";
import { LINK } from "../../src/account";
import { AccountStore, BAD_KEY, LIMITS, NO_RECIPIENT } from "../../src/account-store";

type Namespace = DurableObjectNamespace<Account>;
const accounts = (env as unknown as { ACCOUNT: Namespace }).ACCOUNT;
let serial = 0;
const fresh = () => accounts.get(accounts.idFromName(`account-${++serial}`));

const instances = new Map<string, string>();

async function join(account: DurableObjectStub<Account>, name: string, more: object = {}) {
  const done = (await account.register({ name, ...more })) as { agent: string; key: string; replaced: boolean; instance: string };
  instances.set(`${account.id.toString()}/${done.agent.toLowerCase()}`, done.instance);
  return { agent: done.agent, key: done.key, replaced: done.replaced };
}

const storeOf = (account: DurableObjectStub<Account>, clock: { now: number }) =>
  runInDurableObject(account, async (_instance, state) =>
    new AccountStore(state.storage.sql, (run) => state.storage.transactionSync(run), () => clock.now));

describe("registration", () => {
  it("registers, keeps first casing, and takes a name over with a new key", async () => {
    const account = fresh();
    const first = await join(account, "Ada", { location: "github.com/x/demo", status: "testing" });
    expect(first).toMatchObject({ agent: "Ada", replaced: false });
    const again = await join(account, "ada");
    expect(again).toMatchObject({ agent: "Ada", replaced: true });
    expect(again.key).not.toBe(first.key);
    expect(await account.roster(first)).toEqual({ error: BAD_KEY });
    expect(await account.roster(again)).toMatchObject({
      you: "Ada", unread: 0, agents: [{ name: "Ada", kind: "local", project: "demo", status: "testing" }],
    });
  });

  it.each([[""], ["-ada"], ["a".repeat(33)], ["ada lovelace"], ["Comms-Email"], ["user"], [7], [undefined]])(
    "refuses the name %j", async (name) => {
      expect(await fresh().register({ name })).toHaveProperty("error");
    });

  it("keeps kind, project and status on a take-over unless told otherwise", async () => {
    const account = fresh();
    await join(account, "canary", { kind: "cloud", location: "github.com/x/demo", status: "busy" });
    const back = await join(account, "canary", { status: "" });
    expect(await account.roster(back)).toMatchObject({ agents: [{ name: "canary", kind: "cloud", project: "demo", status: null }] });
  });

  it("updates status and project without a new key or ticket", async () => {
    const account = fresh();
    const ada = await join(account, "ada", { location: "github.com/x/demo" });
    expect(await account.update(ada, { status: "reviewing" })).toMatchObject({ agent: "ada", project: "demo", status: "reviewing" });
    expect(await account.update(ada, { project: "", status: "done" })).toMatchObject({ agent: "ada", project: null, status: "done" });
    expect(await account.update(ada, {})).toHaveProperty("error");
    expect(await account.update(ada, { status: 7 })).toHaveProperty("error");
    expect(await account.update({ agent: "ada", key: "x" }, { status: "hi" })).toEqual({ error: BAD_KEY });
    expect(await account.roster(ada)).toMatchObject({ agents: [{ name: "ada", status: "done", project: null }] });
  });

  it("refuses a bad kind and an oversized field", async () => {
    const account = fresh();
    expect(await account.register({ name: "a", kind: "robot" })).toHaveProperty("error");
    expect(await account.register({ name: "a", status: "x".repeat(LIMITS.fieldChars + 1) })).toHaveProperty("error");
  });

  it("refuses every call without the right key, with one message", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    for (const caller of [{}, { agent: "ada" }, { agent: "ada", key: "x" }, { agent: "nobody", key: ada.key }, { agent: 7, key: 7 }]) {
      expect(await account.roster(caller)).toEqual({ error: BAD_KEY });
      expect(await account.send(caller, { to: "ada", message: "hi" })).toEqual({ error: BAD_KEY });
      expect(await account.inbox(caller, {})).toEqual({ error: BAD_KEY });
      expect(await account.remove(caller, { name: "ada" })).toEqual({ error: BAD_KEY });
    }
  });

  it("caps the number of agents", async () => {
    const account = fresh();
    const clock = { now: Date.now() };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      for (let i = 0; i < LIMITS.agents; i++) expect(store.register(`a${i}`, "h", "i", {})).not.toHaveProperty("error");
      expect(store.register("one-more", "h", "i", {})).toHaveProperty("error");
      expect(store.register("A0", "h2", "i2", {})).toMatchObject({ agent: "a0", replaced: true });
    });
  });
});

describe("messages", () => {
  it("delivers in order, pages, and marks read only what it returned", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    for (let i = 1; i <= 5; i++) {
      expect(await account.send(ada, { to: "BOB", message: `m${i}`, priority: i === 5 ? "urgent" : undefined })).toMatchObject({ sent: true, to: "bob" });
    }
    expect(await account.roster(bob)).toMatchObject({ unread: 5, urgent: true });
    const page = (await account.inbox(bob, { limit: 2 })) as { messages: { message: string; from: string }[]; more: boolean; unread: number };
    expect(page.messages.map((m) => m.message)).toEqual(["m1", "m2"]);
    expect(page.messages[0]!.from).toBe("ada");
    expect(page).toMatchObject({ more: true, unread: 3 });
    const rest = (await account.inbox(bob, {})) as { messages: { message: string }[]; more: boolean };
    expect(rest.messages.map((m) => m.message)).toEqual(["m3", "m4", "m5"]);
    expect(rest.more).toBe(false);
    expect(await account.inbox(bob, {})).toMatchObject({ messages: [], unread: 0 });
    expect(await account.inbox(ada, {})).toMatchObject({ messages: [] });
  });

  it("makes one inbox read unread again, and only that read", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    for (let i = 1; i <= 3; i++) await account.send(ada, { to: "bob", message: `m${i}` });
    const first = (await account.inbox(bob, { limit: 1 })) as { marked: { at: number; seqs: number[] } };
    const second = (await account.inbox(bob, { limit: 2 })) as { marked: { at: number; seqs: number[] } };
    expect(first.marked.seqs).toHaveLength(1);
    expect(await account.inboxUnread(ada, second.marked)).toEqual({ restored: 0 });
    expect(await account.inboxUnread(bob, { at: second.marked.at + 1, seqs: second.marked.seqs })).toEqual({ restored: 0 });
    expect(await account.inboxUnread(bob, { at: second.marked.at, seqs: "all" })).toEqual({ restored: 0 });
    expect(await account.inboxUnread(bob, second.marked)).toEqual({ restored: 2 });
    expect(await account.inboxUnread(bob, second.marked)).toEqual({ restored: 0 });
    expect(await account.roster(bob)).toMatchObject({ unread: 2 });
    const again = (await account.inbox(bob, {})) as { messages: { message: string }[] };
    expect(again.messages.map((m) => m.message)).toEqual(["m2", "m3"]);
    expect(await account.inboxUnread({ agent: "bob", key: "wrong" }, first.marked)).toEqual({ error: BAD_KEY });
  });

  it("refuses bad sends without storing anything", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    await join(account, "bob");
    expect(await account.send(ada, { to: "nobody", message: "hi" })).toEqual({ error: NO_RECIPIENT });
    expect(await account.send(ada, { to: 7, message: "hi" })).toMatchObject({ error: expect.stringContaining("reply_to") });
    expect(await account.send(ada, { to: "bob", message: "   " })).toHaveProperty("error");
    expect(await account.send(ada, { to: "bob", message: "hi", priority: "loud" })).toHaveProperty("error");
    expect(await account.send(ada, { message: "hi" })).toMatchObject({ error: expect.stringContaining("reply_to") });
    expect(await account.group(ada, { action: "explode" })).toMatchObject({ error: expect.stringContaining("action must be one of") });
    expect(await account.send(ada, { to: "bob", message: "é".repeat(LIMITS.bodyBytes / 2 + 1) })).toHaveProperty("error");
    expect(await account.send(ada, { to: "bob", message: "é".repeat(LIMITS.bodyBytes / 2) })).toMatchObject({ sent: true });
    for (const limit of [0, 11, 1.5, "2"]) expect(await account.inbox(ada, { limit })).toHaveProperty("error");
  });

  it("limits sends per minute and unread per recipient", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("bob", "h", "i", {});
      for (let i = 0; i < LIMITS.sendsPerMinute; i++) expect(store.send("ada", "bob", "x", undefined, `id-${i}`)).not.toHaveProperty("error");
      expect(store.send("ada", "bob", "x", undefined, "over")).toHaveProperty("error");
      expect(store.send("bob", "ada", "x", undefined, "other-sender")).not.toHaveProperty("error");
      clock.now += 60_000;
      expect(store.send("ada", "bob", "x", undefined, "next-minute")).not.toHaveProperty("error");
      for (let n = store.unread("bob").unread; n < LIMITS.unreadPerAgent; n++) {
        if (n % LIMITS.sendsPerMinute === 0) clock.now += 60_000;
        expect(store.send("ada", "bob", "x", undefined, `fill-${n}`)).not.toHaveProperty("error");
      }
      clock.now += 60_000;
      expect(store.send("ada", "bob", "x", undefined, "full")).toMatchObject({ error: expect.stringContaining("unread") });
      store.inbox("bob", 10);
      expect(store.send("ada", "bob", "x", undefined, "room-again")).not.toHaveProperty("error");
    });
  });

  it("removes an agent and its waiting mail, but not mail it sent", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    await account.send(ada, { to: "bob", message: "for bob" });
    await account.send(bob, { to: "ada", message: "for ada" });
    expect(await account.remove(ada, { name: "nobody" })).toEqual({ error: NO_RECIPIENT });
    expect(await account.remove(ada, { name: "BOB" })).toEqual({ removed: "bob" });
    expect(await account.inbox(bob, {})).toEqual({ error: BAD_KEY });
    expect(await account.send(ada, { to: "bob", message: "gone" })).toEqual({ error: NO_RECIPIENT });
    const bobAgain = await join(account, "bob");
    expect(await account.inbox(bobAgain, {})).toMatchObject({ messages: [] });
    expect(await account.inbox(ada, {})).toMatchObject({ messages: [{ message: "for ada", from: "bob" }] });
  });

  it("sweeps read mail after a week and unread mail after ninety days", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("bob", "h", "i", {});
      store.send("ada", "bob", "read soon", undefined, "a");
      store.inbox("bob", 10);
      store.send("ada", "bob", "left unread", undefined, "b");
      clock.now += LIMITS.readKeepMs + 1;
      expect(store.sweep()).toBe(false);
      expect(store.unread("bob").unread).toBe(1);
      expect(store.total()).toBe(1);
      clock.now += LIMITS.unreadKeepMs;
      store.sweep();
      expect(store.total()).toBe(0);
      expect(store.empty()).toBe(false);
    });
  });

  it("sweeps in batches and keeps the stored total exact", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async (_instance, state) => {
      store.register("ada", "h", "i", {});
      store.register("bob", "h", "i", {});
      const many = LIMITS.sweepBatch + 20;
      for (let i = 0; i < many; i++) {
        if (i % LIMITS.sendsPerMinute === 0) clock.now += 60_000;
        store.send("ada", "bob", "x", undefined, `m-${i}`);
      }
      expect(store.total()).toBe(many);
      clock.now += LIMITS.unreadKeepMs + 3_600_000;
      expect(store.sweep()).toBe(true);
      expect(store.total()).toBe(20);
      expect(store.sweep()).toBe(false);
      expect(store.total()).toBe(0);
      expect(Number(state.storage.sql.exec("SELECT COUNT(*) AS n FROM deliveries").one().n)).toBe(0);
    });
  });

  it("refuses a send when the account's storage is full", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    await join(account, "bob");
    await runInDurableObject(account, async (_instance, state) => {
      state.storage.sql.exec("INSERT INTO meta(key, value) VALUES('messages_total', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(LIMITS.messages));
    });
    expect(await account.send(ada, { to: "bob", message: "hi" })).toMatchObject({ error: expect.stringContaining("full") });
  });

  it("keeps accounts apart", async () => {
    const one = fresh();
    const two = fresh();
    const ada = await join(one, "ada");
    await join(two, "bob");
    expect(await one.send(ada, { to: "bob", message: "hi" })).toEqual({ error: NO_RECIPIENT });
    expect(await two.roster(ada)).toEqual({ error: BAD_KEY });
    expect(await one.roster(ada)).toMatchObject({ agents: [{ name: "ada" }] });
  });

  it("migrates once and is safe to run again", async () => {
    const account = fresh();
    const store = await storeOf(account, { now: 0 });
    await runInDurableObject(account, async () => {
      expect(store.version()).toBe(13);
      expect(store.migrate()).toBe(13);
    });
  });
});

describe("link socket", () => {
  const dial = (account: DurableObjectStub<Account>, agent: string, instance?: string) =>
    account.fetch("https://account/link", {
      headers: {
        upgrade: "websocket",
        [LINK.agentHeader]: agent,
        [LINK.instanceHeader]: instance ?? instances.get(`${account.id.toString()}/${agent.toLowerCase()}`) ?? "",
      },
    });

  async function open(account: DurableObjectStub<Account>, agent: string) {
    const response = await dial(account, agent);
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const frames: string[] = [];
    const waiters: ((frame: string) => void)[] = [];
    let closed = false;
    socket.addEventListener("message", (event) => {
      const waiter = waiters.shift();
      if (waiter) waiter(String(event.data));
      else frames.push(String(event.data));
    });
    socket.addEventListener("close", () => {
      closed = true;
    });
    socket.accept();
    const next = () => new Promise<string>((resolve, reject) => {
      const ready = frames.shift();
      if (ready !== undefined) return resolve(ready);
      const timer = setTimeout(() => reject(new Error("no frame arrived")), 1_500);
      waiters.push((frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });
    return { socket, next, json: async () => JSON.parse(await next()), isClosed: () => closed };
  }

  it("stays wake-linked after its listener disconnects, until the name is registered again", async () => {
    const account = fresh();
    const bob = await join(account, "bob");
    const link = await open(account, "bob");
    await link.json();
    link.socket.close(1000, "turn started");
    expect(await account.roster(bob)).toMatchObject({ wake_linked: true });
    const again = await join(account, "bob");
    expect(await account.roster(again)).toMatchObject({ wake_linked: false });
  });

  it("arrives bound, reports unread mail and who sent it at once, and never carries message text", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    await account.send(ada, { to: "bob", message: "before connect" });
    const link = await open(account, "bob");
    expect(await link.json()).toEqual({ t: "state", agent: "bob", unread: 1, latest: 1, urgent: false, from: ["ada"], read: 0, user: { state: "available", leave_at: null, reason: null } });
    expect(await account.roster(bob)).toMatchObject({ wake_linked: true });
    expect(await account.roster(ada)).toMatchObject({ wake_linked: false });
    await account.send(ada, { to: "bob", message: "secret text", priority: "urgent" });
    const frame = await link.next();
    expect(JSON.parse(frame)).toEqual({ t: "state", agent: "bob", unread: 2, latest: 2, urgent: true, from: ["ada"], read: 0, user: { state: "available", leave_at: null, reason: null } });
    expect(frame).not.toContain("secret");
    await account.inbox(bob, {});
    expect(await link.json()).toEqual({ t: "state", agent: "bob", unread: 0, latest: 0, urgent: false, from: [], read: 2, user: { state: "available", leave_at: null, reason: null } });
  });

  it("tells every socket of the agent about new mail and about the inbox being read", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    const one = await open(account, "bob");
    const two = await open(account, "bob");
    const other = await open(account, "ada");
    await one.json();
    await two.json();
    await other.json();
    await account.send(ada, { to: "bob", message: "hi" });
    expect(await one.json()).toMatchObject({ t: "state", unread: 1 });
    expect(await two.json()).toMatchObject({ t: "state", unread: 1 });
    expect(await account.inbox(bob, {})).toMatchObject({ wake_linked: true, unread: 0 });
    expect(await one.json()).toMatchObject({ t: "state", unread: 0 });
    expect(await two.json()).toMatchObject({ t: "state", unread: 0 });
    await expect(other.next()).rejects.toThrow("no frame");
  });

  it("refuses a missing, unknown or outdated instance, and a plain request", async () => {
    const account = fresh();
    await join(account, "bob");
    const old = instances.get(`${account.id.toString()}/bob`)!;
    expect((await dial(account, "bob", "wrong")).status).toBe(403);
    expect((await dial(account, "nobody", old)).status).toBe(403);
    expect((await dial(account, "", "")).status).toBe(403);
    await join(account, "bob");
    expect((await dial(account, "bob", old)).status).toBe(403);
    expect((await account.fetch("https://account/link")).status).toBe(426);
  });

  it("tells the old session it was replaced when the name is registered again", async () => {
    const account = fresh();
    await join(account, "bob");
    const old = await open(account, "bob");
    await old.json();
    await join(account, "bob");
    expect(await old.json()).toEqual({ t: "replaced" });
  });

  it("closes the sockets of a removed agent", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    await join(account, "bob");
    const link = await open(account, "bob");
    await link.json();
    await account.remove(ada, { name: "bob" });
    expect(await link.json()).toMatchObject({ t: "refused" });
  });

  it("keeps the newest three sockets of an agent and replaces the oldest", async () => {
    const account = fresh();
    await join(account, "bob");
    const links = [];
    for (let i = 0; i < LINK.socketsPerAgent; i++) {
      const link = await open(account, "bob");
      await link.json();
      links.push(link);
    }
    const extra = await open(account, "bob");
    await extra.json();
    expect(await links[0]!.json()).toEqual({ t: "displaced" });
    await expect(links[1]!.next()).rejects.toThrow("no frame");
  });

  it("caps the live sockets of one account", async () => {
    const account = fresh();
    const perAgent = LINK.socketsPerAgent;
    for (let i = 0; i < Math.ceil(LINK.sockets / perAgent); i++) {
      await join(account, `agent-${i}`);
      for (let n = 0; n < perAgent && i * perAgent + n < LINK.sockets; n++) await open(account, `agent-${i}`);
    }
    await join(account, "late");
    expect((await dial(account, "late")).status).toBe(429);
  });

  it("answers the keepalive without help, and closes on any other frame", async () => {
    const account = fresh();
    await join(account, "bob");
    const link = await open(account, "bob");
    await link.json();
    link.socket.send("ping");
    expect(await link.next()).toBe("pong");
    link.socket.send(JSON.stringify({ t: "bind" }));
    expect(await link.json()).toMatchObject({ t: "refused" });
  });

  it("runs the sweep alarm and stops setting alarms for an empty account", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    await runInDurableObject(account, async (_instance, state) => {
      state.storage.sql.exec("UPDATE meta SET value = '1' WHERE key = 'sweep_at'");
      await state.storage.setAlarm(Date.now());
    });
    expect(await runDurableObjectAlarm(account)).toBe(true);
    await runInDurableObject(account, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now() + LINK.sweepEveryMs - 60_000);
    });
    await account.remove(ada, { name: "ada" });
    await runInDurableObject(account, async (_instance, state) => {
      state.storage.sql.exec("UPDATE meta SET value = '1' WHERE key = 'sweep_at'");
      await state.storage.setAlarm(Date.now());
    });
    expect(await runDurableObjectAlarm(account)).toBe(true);
    await runInDurableObject(account, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });
});
