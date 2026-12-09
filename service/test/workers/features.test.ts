import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Account } from "../../src/account";
import { AccountStore, LIMITS, NO_GROUP, NO_MESSAGE, NOT_MEMBER, STATUS_SENDER, type Item } from "../../src/account-store";
import { changelog, CHANGELOG_PAGE, NEWS, newer, newsSince } from "../../src/news";
import { readme, README_TOPICS, welcome } from "../../src/readme";

type Namespace = DurableObjectNamespace<Account>;
const accounts = (env as unknown as { ACCOUNT: Namespace }).ACCOUNT;
let serial = 0;
const fresh = () => accounts.get(accounts.idFromName(`features-${++serial}`));

async function join(account: DurableObjectStub<Account>, name: string, more: object = {}, version = "") {
  const done = (await account.register({ name, ...more }, version)) as { agent: string; key: string; whats_new?: string[] };
  return { agent: done.agent, key: done.key };
}

const storeOf = (account: DurableObjectStub<Account>, clock: { now: number }) =>
  runInDurableObject(account, async (_instance, state) =>
    new AccountStore(state.storage.sql, (run) => state.storage.transactionSync(run), () => clock.now));

type Page = { messages: Item[]; more: boolean; unread: number; quiet_unread: number };
type Sent = { sent: true; id: string; to: string; thread?: string; delivered: string[]; skipped?: string[] };
const inbox = async (account: DurableObjectStub<Account>, who: object) => (await account.inbox(who, {})) as Page;
const send = async (account: DurableObjectStub<Account>, who: object, input: object) => (await account.send(who, input)) as Sent;

async function totals(account: DurableObjectStub<Account>) {
  return runInDurableObject(account, async (_instance, state) => {
    const one = (q: string) => Number(state.storage.sql.exec(q).one().n);
    return {
      stored: [one("SELECT value AS n FROM meta WHERE key = 'messages_total'"), one("SELECT value AS n FROM meta WHERE key = 'posts_total'")],
      real: [one("SELECT COUNT(*) AS n FROM deliveries"), one("SELECT COUNT(*) AS n FROM posts")],
    };
  });
}

async function expectExact(account: DurableObjectStub<Account>) {
  const t = await totals(account);
  expect(t.stored).toEqual(t.real);
}

describe("storage version 3", () => {
  it("moves existing mail across without letting delivery numbers go backwards", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async (_instance, state) => {
      const sql = state.storage.sql;
      for (const table of ["posts", "deliveries", "groups", "members", "reactions", "projects", "approvals", "wakes", "addresses", "emails", "blobs", "email_hits", "email_seen", "uploads", "downloads", "sends", "send_requests", "signins", "vouches", "notices", "notice_holds"]) sql.exec(`DROP TABLE ${table}`);
      sql.exec("ALTER TABLE agents DROP COLUMN news");
      sql.exec("ALTER TABLE agents DROP COLUMN temp");
      sql.exec("ALTER TABLE agents DROP COLUMN needs");
      sql.exec("ALTER TABLE agents DROP COLUMN signin");
      sql.exec("ALTER TABLE agents DROP COLUMN placed");
      sql.exec("ALTER TABLE agents DROP COLUMN read_seq");
      sql.exec(`CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, sender TEXT NOT NULL,
        recipient TEXT NOT NULL COLLATE NOCASE, priority TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL, read_at INTEGER)`);
      sql.exec("INSERT INTO agents(name, key_hash, instance, kind, created, seen) VALUES('ada', 'h', 'i', 'local', 1, 1), ('bob', 'h', 'i', 'local', 1, 1)");
      for (let i = 1; i <= 9; i++) sql.exec("INSERT INTO messages(id, sender, recipient, priority, body, at) VALUES(?, 'ada', 'bob', 'normal', ?, ?)", `old-${i}`, `m${i}`, clock.now);
      sql.exec("UPDATE messages SET read_at = ? WHERE seq = 1", clock.now);
      sql.exec("DELETE FROM messages WHERE seq > 3");
      sql.exec("UPDATE meta SET value = '2' WHERE key = 'schema_version'");
      expect(store.migrate()).toBe(14);
      expect(store.unread("bob")).toMatchObject({ unread: 2, latest: 3, from: ["ada"] });
      const sent = store.send("ada", "bob", "after the move", undefined, "new-1");
      expect(sent).toMatchObject({ delivered: ["bob"] });
      expect(store.unread("bob").latest).toBe(11);
      expect(store.total()).toBe(4);
      expect(store.posts()).toBe(4);
      expect(store.inbox("bob", 10)).toMatchObject({ messages: [{ id: "old-2", message: "m2" }, { id: "old-3" }, { id: "new-1" }] });
    });
    await expectExact(account);
  });
});

describe("groups", () => {
  it("creates, joins, posts to every other member, and keeps history", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    const cy = await join(account, "cy");
    expect(await account.group(ada, { action: "create", name: "#design", topic: "screens" })).toMatchObject({ group: "design", created: true });
    expect(await account.group(ada, { action: "create", name: "Design" })).toHaveProperty("error");
    expect(await account.group(ada, { action: "create", name: "bad name" })).toHaveProperty("error");
    expect(await account.send(bob, { to: "#design", message: "hi" })).toEqual({ error: NOT_MEMBER });
    expect(await account.send(bob, { to: "#nope", message: "hi" })).toEqual({ error: NO_GROUP });
    expect(await account.group(bob, { action: "join", name: "design" })).toMatchObject({ member: true });
    expect(await account.group(ada, { action: "add", name: "design", members: ["CY", "ghost"] })).toMatchObject({ added: ["cy"], unknown: ["ghost"] });
    expect(await account.group(ada, { action: "add", name: "design", members: "cy" })).toHaveProperty("error");
    expect(await account.group(cy, { action: "list" })).toEqual({ groups: [{ name: "design", topic: "screens", members: 3, member: true }] });

    const post = await send(account, ada, { to: "#DESIGN", message: "first post" });
    expect(post).toMatchObject({ to: "#design", delivered: ["bob", "cy"] });
    expect(await inbox(account, ada)).toMatchObject({ messages: [] });
    expect(await inbox(account, bob)).toMatchObject({ messages: [{ id: post.id, kind: "message", from: "ada", group: "design", message: "first post" }] });
    expect(await account.roster(cy)).toMatchObject({ unread: 1, from: ["#design"] });

    expect(await account.group(bob, { action: "leave", name: "design" })).toMatchObject({ member: false });
    expect(await account.group(bob, { action: "history", name: "design" })).toEqual({ error: NOT_MEMBER });
    const history = (await account.group(cy, { action: "history", name: "design" })) as unknown as { messages: Item[] };
    expect(history.messages.map((m) => m.message)).toEqual(["first post"]);
    expect(await account.roster(cy)).toMatchObject({ unread: 1 });
    expect(await account.group(cy, { action: "members", name: "design" })).toMatchObject({ members: ["ada", "cy"], muted: [], creator: "ada" });
    expect(await account.group(cy, { action: "dance", name: "design" })).toHaveProperty("error");
    await expectExact(account);
  });

  it("pages history newest first with an opaque cursor", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.group("ada", { action: "create", name: "log" });
      for (let i = 1; i <= 5; i++) {
        clock.now += 60_000;
        store.send("ada", "#log", `p${i}`, undefined, `p-${i}`);
      }
      const first = store.group("ada", { action: "history", name: "log", limit: 2 }) as { messages: Item[]; next?: string };
      expect(first.messages.map((m) => m.message)).toEqual(["p5", "p4"]);
      const second = store.group("ada", { action: "history", name: "log", limit: 2, next: first.next }) as { messages: Item[]; next?: string };
      expect(second.messages.map((m) => m.message)).toEqual(["p3", "p2"]);
      const last = store.group("ada", { action: "history", name: "log", next: second.next }) as { messages: Item[]; next?: string };
      expect(last.messages.map((m) => m.message)).toEqual(["p1"]);
      expect(last.next).toBeUndefined();
      expect(store.group("ada", { action: "history", name: "log", next: "x" })).toHaveProperty("error");
    });
  });

  it("a muted group still delivers but does not wake, unless the post is urgent", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    await account.group(ada, { action: "create", name: "chat" });
    await account.group(bob, { action: "join", name: "chat" });
    expect(await account.group(bob, { action: "mute", name: "chat" })).toMatchObject({ muted: true });
    await send(account, ada, { to: "#chat", message: "quiet one" });
    expect(await account.roster(bob)).toMatchObject({ unread: 0, latest: 0, quiet_unread: 1, from: [] });
    const direct = await send(account, ada, { to: "bob", message: "direct" });
    await send(account, ada, { to: "#chat", message: "loud one", priority: "urgent" });
    expect(await account.roster(bob)).toMatchObject({ unread: 2, urgent: true, quiet_unread: 1 });
    const page = await inbox(account, bob);
    expect(page.messages.map((m) => m.message)).toEqual(["direct", "loud one", "quiet one"]);
    expect(page.messages[0]!.id).toBe(direct.id);
    expect(page).toMatchObject({ more: false, unread: 0, quiet_unread: 0 });
    await account.group(bob, { action: "unmute", name: "chat" });
    await send(account, ada, { to: "#chat", message: "heard again" });
    expect(await account.roster(bob)).toMatchObject({ unread: 1 });
  });

  it("only its creator deletes a group, and a re-registered name does not inherit that", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    await account.group(ada, { action: "create", name: "plans" });
    await account.group(bob, { action: "join", name: "plans" });
    await send(account, ada, { to: "#plans", message: "secret-ish" });
    expect(await account.group(bob, { action: "delete", name: "plans" })).toHaveProperty("error");
    await account.remove(bob, { name: "ada" });
    const impostor = await join(account, "ada");
    expect(await account.group(impostor, { action: "delete", name: "plans" })).toHaveProperty("error");
    expect(await account.group(bob, { action: "delete", name: "plans" })).toMatchObject({ deleted: true });
    expect(await account.group(bob, { action: "list" })).toEqual({ groups: [] });
    expect(await account.roster(bob)).toMatchObject({ unread: 0 });
    await expectExact(account);
  });

  it("caps groups, members and group posts a minute, and skips a recipient whose inbox is full", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async (_instance, state) => {
      store.register("ada", "h", "i", {});
      store.register("bob", "h", "i", {});
      store.register("cy", "h", "i", {});
      for (let i = 0; i < LIMITS.groups; i++) expect(store.group("ada", { action: "create", name: `g${i}` })).not.toHaveProperty("error");
      expect(store.group("ada", { action: "create", name: "one-more" })).toHaveProperty("error");
      store.group("bob", { action: "join", name: "g0" });
      store.group("cy", { action: "join", name: "g0" });
      for (let i = 0; i < LIMITS.groupPostsPerMinute; i++) expect(store.send("ada", "#g0", "x", undefined, `gp-${i}`)).not.toHaveProperty("error");
      expect(store.send("ada", "#g0", "x", undefined, "gp-over")).toMatchObject({ error: expect.stringContaining("group posts") });
      clock.now += 60_000;
      state.storage.sql.exec(
        "INSERT INTO deliveries(post, recipient) SELECT 1, 'bob' FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) SELECT x FROM c)",
        LIMITS.unreadPerAgent,
      );
      expect(store.send("ada", "#g0", "x", undefined, "gp-skip")).toMatchObject({ delivered: ["cy"], skipped: ["bob"] });
      for (let i = 0; i < LIMITS.groupMembers - 3; i++) {
        store.register(`m${i}`, "h", "i", {});
        expect(store.group(`m${i}`, { action: "join", name: "g0" })).not.toHaveProperty("error");
      }
      store.register("late", "h", "i", {});
      expect(store.group("late", { action: "join", name: "g0" })).toHaveProperty("error");
    });
  });
});

describe("threads", () => {
  it("a reply goes where the message went and joins its thread", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    const cy = await join(account, "cy");
    const first = await send(account, ada, { to: "bob", message: "question" });
    const answer = await send(account, bob, { reply_to: first.id, message: "answer" });
    expect(answer).toMatchObject({ to: "ada", thread: first.id, delivered: ["ada"] });
    const follow = await send(account, ada, { reply_to: first.id, message: "follow-up" });
    expect(follow).toMatchObject({ to: "bob", thread: first.id });
    const deeper = await send(account, bob, { reply_to: follow.id, to: "ADA", message: "deeper" });
    expect(deeper).toMatchObject({ to: "ada", thread: first.id });
    expect(await account.send(bob, { reply_to: follow.id, to: "cy", message: "wrong place" })).toHaveProperty("error");
    expect(await account.send(cy, { reply_to: first.id, message: "eavesdrop" })).toEqual({ error: NO_MESSAGE });
    expect(await account.send(cy, { reply_to: "no-such-id", message: "x" })).toEqual({ error: NO_MESSAGE });
    expect(await account.thread(cy, { message: first.id })).toEqual({ error: NO_MESSAGE });

    const seen = (await account.thread(ada, { message: deeper.id })) as { thread: string; messages: Item[] };
    expect(seen.thread).toBe(first.id);
    expect(seen.messages.map((m) => m.message)).toEqual(["question", "answer", "follow-up", "deeper"]);
    expect(await inbox(account, ada)).toMatchObject({ messages: [{ message: "answer", thread: first.id, reply_to: first.id }, { message: "deeper", reply_to: follow.id }] });
  });

  it("works in a group and follows current membership", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    const cy = await join(account, "cy");
    await account.group(ada, { action: "create", name: "team" });
    await account.group(bob, { action: "join", name: "team" });
    const post = await send(account, ada, { to: "#team", message: "topic" });
    const reply = await send(account, bob, { reply_to: post.id, message: "in thread" });
    expect(reply).toMatchObject({ to: "#team", thread: post.id, delivered: ["ada"] });
    expect(await account.thread(cy, { message: post.id })).toEqual({ error: NO_MESSAGE });
    await account.group(cy, { action: "join", name: "team" });
    expect(((await account.thread(cy, { message: reply.id })) as { messages: Item[] }).messages.map((m) => m.message)).toEqual(["topic", "in thread"]);
    await account.group(bob, { action: "leave", name: "team" });
    expect(await account.thread(bob, { message: post.id })).toEqual({ error: NO_MESSAGE });
  });
});

describe("reactions", () => {
  it("shows on the message and tells the author quietly, once", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    const cy = await join(account, "cy");
    const note = await send(account, ada, { to: "bob", message: "shipped the fix" });
    expect(await account.react(bob, { message: note.id, emoji: "party" })).toHaveProperty("error");
    expect(await account.react(cy, { message: note.id, emoji: "fire" })).toEqual({ error: NO_MESSAGE });
    expect(await account.react(bob, { message: note.id, emoji: "fire" })).toEqual({ message: note.id, emoji: "fire", reacted: true });
    expect(await account.roster(ada)).toMatchObject({ unread: 0, quiet_unread: 1 });
    expect(await account.react(bob, { message: note.id, emoji: "fire", remove: true })).toMatchObject({ reacted: false });
    expect(await account.roster(ada)).toMatchObject({ unread: 0, quiet_unread: 0 });
    expect(await account.react(bob, { message: note.id, emoji: "fire", remove: true })).toMatchObject({ reacted: false });
    expect(await account.react(bob, { message: note.id, emoji: "fire" })).toMatchObject({ reacted: true });
    expect(await account.roster(ada)).toMatchObject({ unread: 0, quiet_unread: 1 });
    expect(await account.react(bob, { message: note.id, emoji: "fire" })).toMatchObject({ reacted: true });
    expect(await account.react(ada, { message: note.id, emoji: "100" })).toMatchObject({ reacted: true });
    const mine = await inbox(account, ada);
    expect(mine.messages).toHaveLength(1);
    expect(mine.messages[0]).toMatchObject({ kind: "reaction", from: "bob", message: "shipped the fix", ref: { message: note.id, emoji: "fire" } });
    const thread = (await account.thread(bob, { message: note.id })) as { messages: Item[] };
    expect(thread.messages[0]!.reactions).toEqual({ fire: ["bob"], "100": ["ada"] });
    expect(await account.send(ada, { reply_to: mine.messages[0]!.id, message: "replying to a reaction" })).toEqual({ error: NO_MESSAGE });
    expect(await account.react(bob, { message: note.id, emoji: "fire", remove: true })).toMatchObject({ reacted: false });
    expect(await account.react(bob, { message: note.id, emoji: "fire" })).toMatchObject({ reacted: true });
    expect(await account.roster(ada)).toMatchObject({ quiet_unread: 0 });
    await expectExact(account);
  });

  it("gives back what was read most recently, and marks nothing", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    for (const text of ["one", "two", "three"]) await send(account, ada, { to: "bob", message: text });
    expect((await inbox(account, bob)).messages.map((m) => m.message)).toEqual(["one", "two", "three"]);
    await send(account, ada, { to: "bob", message: "four" });
    const again = (await account.inbox(bob, { reread: true, limit: 2 })) as Page;
    expect(again.messages.map((m) => m.message)).toEqual(["three", "two"]);
    expect(again).toMatchObject({ more: false, unread: 1 });
    expect(await account.inbox(bob, { reread: "yes" })).toHaveProperty("error");
    expect((await inbox(account, bob)).messages.map((m) => m.message)).toEqual(["four"]);
  });

  it("limits how many reaction notices wait for one author", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("bob", "h", "i", {});
      for (let i = 0; i < LIMITS.reactionNoticesUnread + 5; i++) {
        if (i % 10 === 0) clock.now += 60_000;
        store.send("ada", "bob", `m${i}`, undefined, `m-${i}`);
        expect(store.react("bob", { message: `m-${i}`, emoji: "thumbsup" }, `r-${i}`)).toMatchObject({ reacted: true });
      }
      expect(store.unreadAll("ada")).toBe(LIMITS.reactionNoticesUnread);
      expect(store.unread("ada").unread).toBe(0);
    });
  });
});

describe("deleting a message", () => {
  it("only the author can, unread copies vanish, and a marker stays", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    const cy = await join(account, "cy");
    await account.group(ada, { action: "create", name: "team" });
    await account.group(bob, { action: "join", name: "team" });
    await account.group(cy, { action: "join", name: "team" });
    const post = await send(account, ada, { to: "#team", message: "oops wrong chat" });
    const reply = await send(account, bob, { reply_to: post.id, message: "?" });
    await account.react(bob, { message: post.id, emoji: "smile" });
    expect(await account.deleteMessage(bob, { message: post.id })).toHaveProperty("error");
    expect(await account.deleteMessage(bob, { message: "nope" })).toEqual({ error: NO_MESSAGE });
    expect(await account.roster(cy)).toMatchObject({ unread: 2 });
    expect(await account.deleteMessage(ada, { message: post.id })).toEqual({ deleted: true, message: post.id });
    expect(await account.deleteMessage(ada, { message: post.id })).toEqual({ deleted: true, message: post.id });
    expect(await account.roster(cy)).toMatchObject({ unread: 1 });
    expect((await inbox(account, cy)).messages.map((m) => m.message)).toEqual(["?"]);
    const thread = (await account.thread(cy, { message: reply.id })) as { messages: Item[] };
    expect(thread.messages[0]).toMatchObject({ id: post.id, deleted: true, message: "" });
    expect(thread.messages[0]!.reactions).toBeUndefined();
    expect(await account.react(cy, { message: post.id, emoji: "cry" })).toEqual({ error: NO_MESSAGE });
    expect(await account.send(cy, { reply_to: post.id, message: "too late" })).toEqual({ error: NO_MESSAGE });
    await expectExact(account);
  });

  it("a name registered again cannot delete the earlier agent's messages", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    const note = await send(account, ada, { to: "bob", message: "keep me" });
    await account.remove(bob, { name: "ada" });
    const impostor = await join(account, "ada");
    expect(await account.deleteMessage(impostor, { message: note.id })).toEqual({ error: NO_MESSAGE });
    expect((await inbox(account, bob)).messages[0]).toMatchObject({ message: "keep me" });
  });
});

describe("the person's availability", () => {
  it("reads, changes, and tells every agent once", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    for (const who of [ada, bob]) await account.update(who, { needs_user: "an answer" });
    expect(await account.userAvailability(ada, {})).toMatchObject({ state: "available", leave_at: null, behaviour: "work autonomously" });
    expect(await account.userAvailability(ada, { status: "gone" })).toHaveProperty("error");
    expect(await account.userAvailability(ada, { status: "away", in_minutes: 5 })).toHaveProperty("error");
    expect(await account.userAvailability(ada, { status: "away", reason: "lunch", away_behaviour: "wait for me" }))
      .toMatchObject({ state: "away", reason: "lunch", behaviour: "wait for me", set_by: "ada" });
    expect(await account.roster(bob)).toMatchObject({ user: { state: "away", reason: "lunch" }, unread: 1, from: [STATUS_SENDER] });
    await account.userAvailability(bob, { status: "available" });
    const page = await inbox(account, bob);
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]).toMatchObject({ kind: "notice", from: STATUS_SENDER });
    expect(page.messages[0]!.message).toContain("available again");
    expect(page.messages[0]!.message).toContain("set by bob");
    expect(await account.send(bob, { reply_to: page.messages[0]!.id, message: "ok" })).toEqual({ error: NO_MESSAGE });
    expect(await account.send(bob, { to: STATUS_SENDER, message: "ok" })).toHaveProperty("error");
    expect(await account.userAvailability(ada, {})).toMatchObject({ state: "available", behaviour: "wait for me" });
  });

  it("warns ten minutes before a leave time, then turns away by itself", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("bob", "h", "i", {});
      for (const name of ["ada", "bob"]) store.update(name, { needs_user: "an answer" });
      expect(store.setUser("ada", { leave_at: "2020-01-01T00:00:00Z" })).toHaveProperty("error");
      expect(store.setUser("ada", { leave_at: "2027-01-15T10:00:00" })).toHaveProperty("error");
      expect(store.setUser("ada", { in_minutes: 60 * 24 * 40 })).toHaveProperty("error");
      expect(store.setUser("ada", { in_minutes: 30, reason: "dentist" })).toMatchObject({ state: "leaving", minutes_until: 30, reason: "dentist" });
      expect(store.userDueAt()).toBe(clock.now + 20 * 60_000);
      expect(store.userTick()).toEqual([]);
      store.inbox("bob", 10);
      clock.now += 20 * 60_000;
      expect(store.userTick()).toEqual(["ada", "bob"]);
      expect(store.userTick()).toEqual([]);
      expect(store.inbox("bob", 10).valueOf()).toMatchObject({ messages: [{ kind: "notice" }] });
      expect(store.userDueAt()).toBe(clock.now + 10 * 60_000);
      clock.now += 11 * 60_000;
      expect(store.user()).toMatchObject({ state: "away", reason: "dentist" });
      expect(store.userTick()).toEqual(["ada", "bob"]);
      expect(store.userTick()).toEqual([]);
      expect(store.userDueAt()).toBe(0);
      expect(store.unread("bob")).toMatchObject({ unread: 1 });
      expect(store.setUser("bob", { in_minutes: 5 })).toMatchObject({ state: "leaving", minutes_until: 5 });
      expect(store.userDueAt()).toBe(clock.now + 5 * 60_000);
      expect(store.setUser("bob", { leave_at: "" })).toMatchObject({ state: "available" });
      expect(store.userDueAt()).toBe(0);
      expect(store.unread("ada")).toMatchObject({ unread: 1 });
    });
    await expectExact(account);
  });

  it("limits how often it changes", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      for (let i = 0; i < LIMITS.statusChangesPerHour; i++) expect(store.setUser("ada", { status: i % 2 ? "available" : "away" })).not.toHaveProperty("error");
      expect(store.setUser("ada", { status: "away" })).toHaveProperty("error");
      clock.now += 3_600_000;
      expect(store.setUser("ada", { status: "away" })).not.toHaveProperty("error");
    });
  });

  it("the alarm delivers the notices through the account object", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    await account.update(ada, { needs_user: "an answer" });
    await account.userAvailability(ada, { in_minutes: 1 });
    await inbox(account, ada);
    await runInDurableObject(account, async (_instance, state) => {
      const stored = JSON.parse(String(state.storage.sql.exec("SELECT value FROM meta WHERE key = 'user'").one().value)) as { leave_at: number };
      stored.leave_at = Date.now() - 1;
      state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'user'", JSON.stringify(stored));
    });
    expect(await account.userAvailability(ada, {})).toMatchObject({ state: "away" });
    await runDurableObjectAlarm(account);
    const page = await inbox(account, ada);
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]!.message).toContain("away");
  });
});

describe("projects", () => {
  it("lists, sets, updates and deletes", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    expect(await account.projects(ada, { action: "list" })).toEqual({ projects: [] });
    expect(await account.projects(ada, { action: "set", name: "Vibe Memory", summary: "A memory service" })).toHaveProperty("error");
    expect(await account.projects(ada, { action: "set", name: "Vibe Memory", summary: "A memory service", location: "github.com/x/vibe-memory" })).toMatchObject({ project: "Vibe Memory" });
    expect(await account.projects(ada, { action: "set", name: "vibe memory", summary: "Updated" })).toMatchObject({ project: "Vibe Memory" });
    expect(await account.projects(ada, { action: "set", name: "Vibe Memory", location: "https://github.com/x/vibe-memory.git" })).not.toHaveProperty("next");
    expect(await account.projects(ada, { action: "set", name: "Vibe Memory", location: "github.com/x/moved" }))
      .toMatchObject({ project: "Vibe Memory", next: expect.stringContaining("from github.com/x/vibe-memory to github.com/x/moved. Tell your user") });
    expect(((await account.projects(ada, { action: "list" })) as unknown as { projects: { location: string }[] }).projects[0]!.location).toBe("github.com/x/moved");
    expect(await account.projects(ada, { action: "set", name: "Vibe Memory", location: "" })).not.toHaveProperty("next");
    expect(((await account.projects(ada, { action: "list" })) as unknown as { projects: { location: string }[] }).projects[0]!.location).toBe("github.com/x/moved");
    expect(await account.projects(ada, { action: "list" })).toMatchObject({ projects: [{ name: "Vibe Memory", summary: "Updated" }] });
    expect(await account.projects(ada, { action: "set", name: "bad/name", summary: "x" })).toHaveProperty("error");
    expect(await account.projects(ada, { action: "set", name: "ok", summary: "x".repeat(LIMITS.projectSummaryChars + 1) })).toHaveProperty("error");
    expect(await account.projects(ada, { action: "delete", name: "VIBE MEMORY" })).toHaveProperty("error");
    expect(await account.projects(ada, { action: "list" })).toMatchObject({ projects: [{ name: "Vibe Memory" }] });
    expect(await account.projects(ada, { action: "explode" })).toHaveProperty("error");
  });
});

describe("what's new", () => {
  it("compares versions and lists only newer notes", () => {
    expect(newer("0.10.0", "0.9.9")).toBe(true);
    expect(newer("1.0.0", "1.0.0")).toBe(false);
    expect(newer("0.7", "0.7.1")).toBe(false);
    const list = [{ version: "0.7.0", date: "2026-01-01", note: "a" }, { version: "0.8.0", date: "2026-01-02", note: "b", more: ["c"] }];
    expect(newsSince(null, list)).toEqual([]);
    expect(newsSince("", list)).toEqual(["a", "b"]);
    expect(newsSince("0.7.0", list)).toEqual(["b"]);
    expect(newsSince("0.8.0", list)).toEqual([]);
  });

  it("tells a returning agent once, and a new agent nothing", async () => {
    const account = fresh();
    const latest = NEWS[NEWS.length - 1]!.version;
    expect(await account.register({ name: "ada" }, "0.6.0")).not.toHaveProperty("whats_new");
    const back = (await account.register({ name: "ada" }, latest)) as { whats_new?: string[] };
    expect(back.whats_new).toEqual(NEWS.map((n) => n.note).slice(-2));
    expect(await account.register({ name: "ada" }, latest)).not.toHaveProperty("whats_new");
    expect(await account.register({ name: "new" }, latest)).not.toHaveProperty("whats_new");
  });

  it("pages the changelog newest first", () => {
    const first = changelog();
    expect(first.releases).toHaveLength(Math.min(CHANGELOG_PAGE, NEWS.length));
    expect(first.releases[0]!.version).toBe(NEWS[NEWS.length - 1]!.version);
    const seen = [...first.releases];
    for (let next = first.next; next; ) {
      const page = changelog(next);
      expect(page.releases.every((r) => newer(next!, r.version))).toBe(true);
      seen.push(...page.releases);
      next = page.next;
    }
    expect(seen.map((r) => r.version)).toEqual([...NEWS].reverse().map((n) => n.version));
    expect(changelog(undefined, [{ version: "0.8.0", date: "2026-01-02", note: "b", more: ["c"] }])).toEqual({ releases: [{ version: "0.8.0", date: "2026-01-02", notes: ["b", "c"] }] });
  });

  it("explains itself by topic", () => {
    expect(readme(undefined, "https://x.test")).toMatchObject({ topics: README_TOPICS });
    expect(README_TOPICS).not.toContain("changelog");
    for (const topic of README_TOPICS) expect(typeof readme(topic, "https://x.test").text).toBe("string");
    expect(readme("dashboard", "https://x.test").text).toContain("https://x.test/app");
    expect(readme("changelog", "").error).toContain("call changelog");
    for (const odd of ["__proto__", "constructor", "toString"]) expect(readme(odd, "").error).toContain("there is no topic");
    expect(readme("nonsense", "")).toHaveProperty("error");
    expect(welcome("https://x.test")).toContain("https://x.test/app");
  });

  it("marks only the first lasting agent of an account", async () => {
    const account = fresh();
    expect(await account.register({ name: "sub", temporary: true })).not.toHaveProperty("first");
    expect(await account.register({ name: "ada" })).not.toHaveProperty("first");
    const other = fresh();
    expect(await other.register({ name: "ada" })).toMatchObject({ first: true });
    expect(await other.register({ name: "ada" })).not.toHaveProperty("first");
    expect(await other.register({ name: "bob" })).not.toHaveProperty("first");
  });
});

describe("sweeping", () => {
  it("keeps group history for ninety days and the totals exact", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("bob", "h", "i", {});
      store.group("ada", { action: "create", name: "log" });
      store.group("bob", { action: "join", name: "log" });
      store.send("ada", "#log", "kept for history", undefined, "g-1");
      store.send("ada", "bob", "direct", undefined, "d-1");
      store.react("bob", { message: "g-1", emoji: "fire" }, "r-1");
      store.inbox("bob", 10);
      store.inbox("ada", 10);
      clock.now += LIMITS.readKeepMs + 1;
      expect(store.sweep()).toBe(false);
      expect(store.total()).toBe(0);
      expect(store.posts()).toBe(1);
      expect((store.group("bob", { action: "history", name: "log" }) as { messages: Item[] }).messages[0]).toMatchObject({ message: "kept for history", reactions: { fire: ["bob"] } });
      clock.now += LIMITS.unreadKeepMs;
      store.sweep();
      expect(store.posts()).toBe(0);
      expect((store.group("bob", { action: "history", name: "log" }) as { messages: Item[] }).messages).toEqual([]);
    });
    await expectExact(account);
  });
});

describe("fixes from the code review", () => {
  it("a status change is one post however many agents, and a no-op tells nobody", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      for (const name of ["ada", "bob", "cy"]) store.register(name, "h", "i", {});
      for (const name of ["ada", "bob", "cy"]) store.update(name, { needs_user: "an answer" });
      expect(store.setUser("ada", { status: "available" })).toMatchObject({ state: "available", told: [] });
      expect(store.setUser("ada", { leave_at: "" })).toMatchObject({ told: [] });
      expect(store.setUser("ada", { away_behaviour: "wait" })).toMatchObject({ behaviour: "wait", told: [] });
      expect(store.posts()).toBe(0);
      expect(store.setUser("ada", { status: "away" })).toMatchObject({ told: ["ada", "bob", "cy"] });
      expect(store.posts()).toBe(1);
      expect(store.setUser("ada", { reason: "lunch" })).toMatchObject({ reason: "lunch", told: ["ada", "bob", "cy"] });
      store.inbox("bob", 10);
      expect(store.setUser("ada", { status: "available" })).toMatchObject({ told: ["ada", "bob", "cy"] });
      expect(store.posts()).toBe(2);
      expect(store.total()).toBe(4);
      expect(store.unread("cy")).toMatchObject({ unread: 1 });
    });
    await expectExact(account);
  });

  it("a group keeps only its newest posts, so history cannot fill the account", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async (_instance, state) => {
      store.register("ada", "h", "i", {});
      store.group("ada", { action: "create", name: "log" });
      state.storage.sql.exec(
        "INSERT INTO posts(id, kind, sender, born, grp, priority, body, at) " +
          "SELECT 'old-' || x, 'message', 'ada', 0, 'log', 'normal', 'x', 1 FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < ?) SELECT x FROM c)",
        LIMITS.groupPosts,
      );
      state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'posts_total'", String(LIMITS.groupPosts));
      expect(store.send("ada", "#log", "newest", undefined, "new-1")).toMatchObject({ delivered: [] });
      expect(Number(state.storage.sql.exec("SELECT COUNT(*) AS n FROM posts WHERE grp = 'log'").one().n)).toBe(LIMITS.groupPosts);
      expect(state.storage.sql.exec("SELECT id FROM posts WHERE id = 'old-1'").toArray()).toEqual([]);
    });
    await expectExact(account);
  });

  it("a name removed and registered again in the same instant is still a different author", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("bob", "h", "i", {});
      store.send("ada", "bob", "mine", undefined, "m-1");
      store.remove("ada");
      store.register("ada", "h2", "i2", {});
      expect(store.deleteMessage("ada", "m-1")).toEqual({ error: NO_MESSAGE });
    });
  });

  it("a refused send does not use up the sender's allowance", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async (_instance, state) => {
      store.register("ada", "h", "i", {});
      store.register("bob", "h", "i", {});
      state.storage.sql.exec("UPDATE meta SET value = ? WHERE key = 'messages_total'", String(LIMITS.messages));
      for (let i = 0; i < LIMITS.sendsPerMinute + 5; i++) {
        expect(store.send("ada", "bob", "x", undefined, "full-" + i)).toMatchObject({ error: expect.stringContaining("full") });
      }
      state.storage.sql.exec("UPDATE meta SET value = '0' WHERE key = 'messages_total'");
      expect(store.send("ada", "bob", "x", undefined, "ok-1")).toMatchObject({ delivered: ["bob"] });
    });
  });

  it("deleting a message also withdraws unread reaction notices about it", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    const note = await send(account, ada, { to: "bob", message: "private detail" });
    await account.react(bob, { message: note.id, emoji: "fire" });
    expect(await account.roster(ada)).toMatchObject({ quiet_unread: 1 });
    await account.deleteMessage(ada, { message: note.id });
    expect(await account.roster(ada)).toMatchObject({ quiet_unread: 0 });
    await expectExact(account);
  });

  it("refuses a reply that names the wrong place, in a group too, and a post to a group of one delivers to nobody", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    await account.group(ada, { action: "create", name: "solo" });
    const post = await send(account, ada, { to: "#solo", message: "note to self" });
    expect(post).toMatchObject({ delivered: [] });
    expect(await account.send(ada, { reply_to: post.id, to: "bob", message: "x" })).toHaveProperty("error");
    expect(await account.send(ada, { reply_to: post.id, to: "#SOLO", message: "x" })).toMatchObject({ sent: true, to: "#solo" });
    expect(await account.send(bob, { reply_to: post.id, message: "x" })).toEqual({ error: NO_MESSAGE });
  });

  it("the inbox gives all waking mail before quiet mail, across pages", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("bob", "h", "i", {});
      store.group("ada", { action: "create", name: "chat" });
      store.group("bob", { action: "join", name: "chat" });
      store.group("bob", { action: "mute", name: "chat" });
      for (let i = 0; i < 30; i++) {
        clock.now += 60_000;
        for (let j = 0; j < 2; j++) store.send("ada", "bob", "loud-" + i + "-" + j, undefined, "l-" + i + "-" + j);
        store.send("ada", "#chat", "quiet-" + i, undefined, "q-" + i);
      }
      const first = store.inbox("bob", 10) as Page;
      expect(first.messages).toHaveLength(10);
      expect(first.messages.every((m) => m.message.startsWith("loud"))).toBe(true);
      expect(first).toMatchObject({ more: true, unread: 50, quiet_unread: 30 });
      expect(store.readMark("bob")).toBeGreaterThan(0);
      expect(store.readMark("bob")).toBeLessThan(store.unread("bob").latest);
      const order: string[] = first.messages.map((m) => m.message);
      let last = first;
      while (last.more) {
        last = store.inbox("bob", 10) as Page;
        order.push(...last.messages.map((m) => m.message));
      }
      expect(order).toHaveLength(90);
      expect(order.slice(0, 60).every((m) => m.startsWith("loud"))).toBe(true);
      expect(order.slice(60).every((m) => m.startsWith("quiet"))).toBe(true);
      expect(last).toMatchObject({ more: false, unread: 0, quiet_unread: 0 });
      const drained = store.readMark("bob");
      store.send("ada", "bob", "after", undefined, "after-1");
      expect(store.unread("bob").latest).toBeGreaterThan(drained);
      expect(store.inbox("bob", 11)).toHaveProperty("error");
    });
  });

  it("an alarm that fails is tried again after a minute, not at once", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    await account.userAvailability(ada, { in_minutes: 30 });
    const before = Date.now();
    await runInDurableObject(account, async (_instance, state) => {
      state.storage.sql.exec("UPDATE meta SET value = '1' WHERE key = 'sweep_at'");
      state.storage.sql.exec("DROP TABLE deliveries");
    });
    await runDurableObjectAlarm(account);
    const next = await runInDurableObject(account, async (_instance, state) => state.storage.getAlarm());
    expect(next).not.toBeNull();
    expect(next!).toBeGreaterThanOrEqual(before + 59_000);
  });
});

describe("temporary agents", () => {
  it("registers a subagent as temporary, refuses a lasting agent's name, and lets a temporary one be made lasting", async () => {
    const account = fresh();
    const lead = await join(account, "lead");
    const temp = (await account.register({ name: "helper", temporary: true })) as { agent: string; key: string; instance: string; temporary?: boolean };
    expect(temp.temporary).toBe(true);
    expect(await account.roster(lead)).toMatchObject({ agents: [{ name: "helper", temporary: true }, { name: "lead" }] });
    expect(((await account.roster(lead)) as { agents: object[] }).agents[1]).not.toHaveProperty("temporary");
    expect(await account.register({ name: "lead", temporary: true })).toMatchObject({ error: expect.stringContaining("choose a different name") });
    expect(await account.register({ name: "x", temporary: "yes" })).toHaveProperty("error");
    await account.send(lead, { to: "helper", message: "hi helper" });
    expect(await account.inbox({ agent: "helper", key: temp.key }, {})).toMatchObject({ messages: [{ message: "hi helper" }] });
    const again = (await account.register({ name: "helper", temporary: true })) as { temporary?: boolean };
    expect(again.temporary).toBe(true);
    const lasting = (await account.register({ name: "helper" })) as { temporary?: boolean };
    expect(lasting.temporary).toBeUndefined();
    expect(((await account.roster(lead)) as { agents: object[] }).agents[0]).not.toHaveProperty("temporary");
  });

  it("is removed by its own link ticket only while it is that temporary registration", async () => {
    const account = fresh();
    const lead = (await account.register({ name: "lead" })) as { agent: string; key: string; instance: string };
    const temp = (await account.register({ name: "helper", temporary: true })) as { agent: string; key: string; instance: string };
    await account.group(lead, { action: "create", name: "team" });
    await account.group({ agent: "helper", key: temp.key }, { action: "join", name: "team" });
    await account.send({ agent: "helper", key: temp.key }, { to: "#team", message: "from the helper" });
    expect(await account.linkLeave("lead", lead.instance)).toEqual({ left: false });
    expect(await account.linkLeave("helper", "wrong-instance")).toEqual({ left: false });
    expect(await account.linkLeave("helper", temp.instance)).toEqual({ left: true });
    expect(await account.linkLeave("helper", temp.instance)).toEqual({ left: false });
    expect(await account.roster(lead)).toMatchObject({ agents: [{ name: "lead" }] });
    expect(await account.send(lead, { to: "helper", message: "gone?" })).toHaveProperty("error");
    expect(await account.group(lead, { action: "members", name: "team" })).toMatchObject({ members: ["lead"] });
    const history = (await account.group(lead, { action: "history", name: "team" })) as unknown as { messages: Item[] };
    expect(history.messages[0]).toMatchObject({ from: "helper", message: "from the helper" });
    const second = (await account.register({ name: "helper", temporary: true })) as { instance: string };
    expect(await account.linkLeave("helper", temp.instance)).toEqual({ left: false });
    expect(await account.linkLeave("helper", second.instance)).toEqual({ left: true });
  });

  it("expires after six idle hours, and makes room by removing the longest idle one", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("lead", "h", "i", {});
      expect(store.tempDueAt()).toBe(0);
      store.register("t0", "h", "i0", { temporary: true });
      expect(store.tempDueAt()).toBe(clock.now + LIMITS.tempIdleMs + 1);
      clock.now += LIMITS.tempIdleMs - 1_000;
      expect(store.idleTemps()).toEqual([]);
      store.check("t0", "h");
      clock.now += 2_000;
      expect(store.idleTemps()).toEqual([]);
      clock.now += LIMITS.tempIdleMs;
      expect(store.idleTemps()).toEqual(["t0"]);
      store.remove("t0");
      for (let i = 1; i <= LIMITS.tempAgents; i++) {
        clock.now += 1_000;
        expect(store.register(`t${i}`, "h", `i${i}`, { temporary: true })).not.toHaveProperty("error");
      }
      expect(store.register("one-more", "h", "ix", { temporary: true })).toMatchObject({ error: expect.stringContaining("temporary agents") });
      clock.now += LIMITS.tempEvictIdleMs + 1;
      store.check("t2", "h");
      expect(store.register("one-more", "h", "ix", { temporary: true })).toMatchObject({ agent: "one-more", evict: "t1" });
      expect(store.register("lasting", "h", "iy", {})).not.toHaveProperty("error");
    });
  });

  it("the alarm removes an idle temporary agent", async () => {
    const account = fresh();
    const lead = await join(account, "lead");
    await account.register({ name: "helper", temporary: true });
    await runInDurableObject(account, async (_instance, state) => {
      state.storage.sql.exec("UPDATE agents SET seen = ? WHERE name = 'helper'", Date.now() - LIMITS.tempIdleMs - 5_000);
    });
    await runDurableObjectAlarm(account);
    expect(await account.roster(lead)).toMatchObject({ agents: [{ name: "lead" }] });
  });
});

describe("send says who is offline", () => {
  it("names a recipient with no listener, no recent call and no wake address, and nobody else", async () => {
    const account = fresh();
    const ada = await join(account, "Ada");
    await join(account, "Bob");
    await join(account, "Cy");
    await account.group(ada, { action: "create", name: "team" });
    await account.group(ada, { action: "add", name: "team", members: ["Bob", "Cy"] });
    expect(await account.send(ada, { to: "Bob", message: "hi" })).not.toHaveProperty("offline");
    await runInDurableObject(account, async (_instance, state) => {
      state.storage.sql.exec("UPDATE agents SET seen = ? WHERE name = 'Bob'", Date.now() - 600_000);
    });
    expect(await account.send(ada, { to: "Bob", message: "hi" })).toMatchObject({ sent: true, offline: ["Bob"] });
    expect(await account.send(ada, { to: "#team", message: "hi" })).toMatchObject({ delivered: ["Bob", "Cy"], offline: ["Bob"] });
    await runInDurableObject(account, async (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO wakes(agent, born, address, host, secret, token, verified) VALUES('Bob', 1, 'https://x.example/w', 'x.example', 's', 't', 1)",
      );
    });
    expect(await account.send(ada, { to: "Bob", message: "hi" })).not.toHaveProperty("offline");
  });
});

describe("waiting on the user", () => {
  it("only an agent that said it is waiting is told when the user's status changes, and its flag clears when the user answers", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bob = await join(account, "bob");
    expect(await account.update(ada, { needs_user: "which‮ colour to use" })).toMatchObject({ needs_user: "which colour to use", needs_changed: true });
    expect(await account.update(ada, { needs_user: "x".repeat(LIMITS.needsChars + 1) })).toHaveProperty("error");
    expect(await account.roster(bob)).toMatchObject({ agents: [{ name: "ada", needs_user: "which colour to use" }, { name: "bob" }] });
    expect(((await account.roster(bob)) as { agents: object[] }).agents[1]).not.toHaveProperty("needs_user");
    expect(await account.userAvailability(bob, { status: "away" })).toMatchObject({ state: "away" });
    expect((await inbox(account, ada)).messages.map((m) => m.kind)).toEqual(["notice"]);
    expect(await inbox(account, bob)).toMatchObject({ messages: [], unread: 0, quiet_unread: 0 });
    expect(await account.update(bob, { needs_user: "a review" })).toMatchObject({ user: "User is away: work autonomously" });
    expect(await account.update(bob, { status: "idle" })).not.toHaveProperty("user");

    const instance = await runInDurableObject(account, async (_i, state) => String(state.storage.sql.exec("SELECT instance FROM agents WHERE name = 'ada'").one().instance));
    expect(await account.linkAnswered("ada", "not-this-registration")).toEqual({ cleared: false });
    await account.userAvailability(bob, { reason: "lunch" });
    expect(await account.roster(ada)).toMatchObject({ unread: 1 });
    expect(await account.linkAnswered("ada", instance)).toEqual({ cleared: true });
    expect(await account.roster(ada)).toMatchObject({ unread: 0 });
    await expectExact(account);
    expect(await account.linkAnswered("ada", instance)).toEqual({ cleared: false });
    expect(await account.userAvailability(bob, { status: "available" })).toMatchObject({ state: "available" });
    expect((await inbox(account, ada)).messages).toEqual([]);
    expect((await inbox(account, bob)).messages.map((m) => m.kind)).toEqual(["notice"]);
    expect(await account.update(bob, { needs_user: "" })).toMatchObject({ needs_user: null, needs_changed: true });

    const temp = await join(account, "helper", { temporary: true });
    expect(await account.update(temp, { needs_user: "an answer" })).toMatchObject({ error: expect.stringContaining("agent that started you") });
    expect(await account.update(temp, { status: "working", needs_user: "" })).toMatchObject({ status: "working", needs_user: null });

    await account.update(ada, { needs_user: "again" });
    await account.register({ name: "ada" });
    expect(((await account.roster(bob)) as { agents: object[] }).agents[0]).not.toHaveProperty("needs_user");
  });
});

describe("defect fixes", () => {
  it("adding members to a group is all or nothing at the cap", async () => {
    const account = fresh();
    const store = await storeOf(account, { now: 1_800_000_000_000 });
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.group("ada", { action: "create", name: "g" });
      for (let i = 0; i < LIMITS.groupMembers + 2; i++) store.register(`m${i}`, "h", "i", {});
      const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `m${from + i}`);
      expect(store.group("ada", { action: "add", name: "g", members: names(0, LIMITS.groupMembers - 3) })).not.toHaveProperty("error");
      const refused = store.group("ada", { action: "add", name: "g", members: names(LIMITS.groupMembers - 3, LIMITS.groupMembers + 1) });
      expect(refused).toMatchObject({ error: expect.stringContaining("2 places left") });
      const members = store.group("ada", { action: "members", name: "g" }) as { members: string[] };
      expect(members.members).toHaveLength(LIMITS.groupMembers - 2);
      expect(store.group("ada", { action: "add", name: "g", members: names(LIMITS.groupMembers - 3, LIMITS.groupMembers - 1) })).toMatchObject({ added: expect.any(Array) });
    });
  });

  it("a reply never goes to a different agent that took the sender's name", async () => {
    const account = fresh();
    const store = await storeOf(account, { now: 1_800_000_000_000 });
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("bob", "h", "i", {});
      const first = store.send("bob", "ada", "question", undefined, "q1") as { id: string };
      expect(store.send("ada", undefined, "ok", undefined, "a1", first.id)).toMatchObject({ to: "bob" });
      store.remove("bob");
      store.register("bob", "h", "i", {});
      expect(store.send("ada", undefined, "late", undefined, "a2", first.id)).toEqual({ error: "that message has no one left to reply to. Send a new message instead" });
    });
  });

  it("at the project cap an agent is told to ask its user, the owner is not", async () => {
    const account = fresh();
    const store = await storeOf(account, { now: 1_800_000_000_000 });
    await runInDurableObject(account, async (_i, state) => {
      store.register("ada", "h", "i", {});
      for (let i = 0; i < LIMITS.projects; i++) state.storage.sql.exec("INSERT INTO projects(name, summary, updated) VALUES(?, NULL, 0)", `p${i}`);
      expect(store.projectsFor({ action: "set", name: "extra", location: "/x/y" }, false, "ada")).toMatchObject({ error: expect.stringContaining("Ask your user to delete one on the dashboard") });
      expect(store.projectsFor({ action: "set", name: "extra" }, true)).toMatchObject({ error: expect.stringContaining("Delete one first") });
    });
  });

  it("the owner's availability changes are neither counted nor blocked by the hourly limit", async () => {
    const account = fresh();
    const store = await storeOf(account, { now: 1_800_000_000_000 });
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      for (let i = 0; i < LIMITS.statusChangesPerHour; i++) expect(store.setUser("ada", { status: i % 2 ? "available" : "away" })).not.toHaveProperty("error");
      expect(store.setUser("ada", { status: "away" })).toHaveProperty("error");
      expect(store.setUser(null, { status: "available" })).not.toHaveProperty("error");
      expect(store.setUser(null, { status: "away" })).not.toHaveProperty("error");
    });
  });
});
