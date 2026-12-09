import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { Account } from "../../src/account";
import { APPROVALS, APPROVAL_SENDER, WAKE_SENDER } from "../../src/approvals";
import { AccountStore, type Item } from "../../src/account-store";
import { hmacHex } from "../../src/signed";
import { proofOf, WEBHOOK } from "../../src/webhook";

type Namespace = DurableObjectNamespace<Account>;
const accounts = (env as unknown as { ACCOUNT: Namespace }).ACCOUNT;
let serial = 0;
const fresh = () => accounts.get(accounts.idFromName(`dashboard-${++serial}`));

async function join(account: DurableObjectStub<Account>, name: string, more: object = {}) {
  const done = (await account.register({ name, ...more })) as { agent: string; key: string };
  return { agent: done.agent, key: done.key };
}

const storeOf = (account: DurableObjectStub<Account>, clock: { now: number }) =>
  runInDurableObject(account, async (_instance, state) =>
    new AccountStore(state.storage.sql, (run) => state.storage.transactionSync(run), () => clock.now));

type Seen = { url: string; headers: Record<string, string>; body: Record<string, unknown>; raw: string };

// A receiver that proves it holds the signing secret (read from storage, as its owner would have pasted it in)
// and answers wake requests with the given status.
async function receiver(account: DurableObjectStub<Account>, options: { prove?: boolean; status?: () => number } = {}) {
  const seen: Seen[] = [];
  await runInDurableObject(account, async (instance, state) => {
    instance.fetcher = async (url, init) => {
      const raw = String(init.body);
      const body = JSON.parse(raw) as Record<string, unknown>;
      seen.push({ url, headers: init.headers as Record<string, string>, body, raw });
      if (body.type === "verify") {
        const row = state.storage.sql.exec("SELECT secret FROM wakes WHERE address = ?", url).toArray()[0];
        const proof = row && options.prove !== false ? await proofOf(String(row.secret), String(body.token)) : "no";
        return new Response(JSON.stringify({ proof, echoed: body.token }));
      }
      return new Response("", { status: options.status ? options.status() : 200 });
    };
  });
  return seen;
}

const dash = (account: DurableObjectStub<Account>, action: string, input: Record<string, unknown> = {}) =>
  account.dashboard(action, input) as Promise<Record<string, unknown>>;
const inbox = async (account: DurableObjectStub<Account>, who: object) => ((await account.inbox(who, {})) as { messages: Item[] }).messages;
const ADDRESS = "https://hooks.example.com/wake";

describe("dashboard state and actions", () => {
  it("shows the person, agents, groups and projects, and changes them", async () => {
    const account = fresh();
    const ada = await join(account, "ada", { location: "github.com/x/demo", status: "busy" });
    const bob = await join(account, "bob");
    await account.group(ada, { action: "create", name: "team", topic: "old topic" });
    await account.group(bob, { action: "join", name: "team" });
    await account.send(ada, { to: "bob", message: "hi" });
    expect(await dash(account, "projects/set", { name: "Demo", summary: "A demo" })).toMatchObject({ project: "demo" });
    const state = await dash(account, "state");
    expect(state).toMatchObject({
      user: { state: "available" },
      agents: [{ name: "ada", project: "demo", status: "busy", unread: 0, linked: false }, { name: "bob", unread: 1 }],
      groups: [{ name: "team", topic: "old topic", creator: "ada", members: ["ada", "bob"], muted: [] }],
      projects: [{ name: "demo", summary: "A demo" }],
      approvals: [],
    });
    expect(JSON.stringify(state)).not.toContain("key_hash");
    expect(JSON.stringify(state)).not.toContain(ada.key);

    await account.update(ada, { needs_user: "an answer" });
    expect(((await dash(account, "state")).agents as object[])[0]).toMatchObject({ name: "ada", needs_user: "an answer" });
    expect(await dash(account, "user", { status: "away", reason: "lunch" })).toMatchObject({ state: "away", set_by: "you, on the dashboard" });
    expect((await inbox(account, ada))[0]!.message).toContain("set by you, on the dashboard");
    expect(await dash(account, "groups/topic", { name: "team", topic: "new topic" })).toMatchObject({ topic: "new topic" });
    expect(await dash(account, "groups/remove-member", { name: "team", agent: "BOB" })).toMatchObject({ removed: "bob" });
    expect(await dash(account, "groups/remove-member", { name: "team", agent: "bob" })).toHaveProperty("error");
    expect(await dash(account, "groups/delete", { name: "team" })).toMatchObject({ deleted: true });
    expect(await dash(account, "projects/delete", { name: "demo" })).toMatchObject({ deleted: "demo" });
    expect(await dash(account, "agents/remove", { name: "bob" })).toEqual({ removed: "bob" });
    expect(await account.roster(bob)).toHaveProperty("error");
    expect(await dash(account, "nonsense")).toHaveProperty("error");
    expect(await dash(account, "state")).toMatchObject({ agents: [{ name: "ada" }], groups: [], projects: [] });
  });

  it("groups agents into projects by where they work, and lets the person move them", async () => {
    const account = fresh();
    const ada = await join(account, "ada", { location: "https://me:secret@GitHub.com/Team/Site.git" });
    await join(account, "bob", { project: "Other name", location: "git@github.com:team/site.git" });
    await join(account, "cat", { location: "C:\\work\\notes\\" });
    await join(account, "dan", { project: "Site" });
    await join(account, "eve", { project: "site", location: "github.com/else/site" });
    const state = await dash(account, "state");
    expect(JSON.stringify(state)).not.toContain("secret");
    expect(state).toMatchObject({
      agents: [{ name: "ada", project: "Site" }, { name: "bob", project: "Site" }, { name: "cat", project: "notes" }, { name: "dan", project: "Site" }, { name: "eve", project: "site 2" }],
      projects: [{ name: "notes", location: "C:/work/notes" }, { name: "Site", location: "github.com/Team/Site" }, { name: "site 2", location: "github.com/else/site" }],
    });

    expect(await dash(account, "agents/move", { name: "ada", project: "nope" })).toHaveProperty("error");
    expect(await dash(account, "agents/move", { name: "nobody", project: "notes" })).toHaveProperty("error");
    expect(await dash(account, "agents/move", { name: "ada", project: "NOTES" })).toEqual({ agent: "ada", project: "notes" });
    await join(account, "ada", { project: "Site", location: "github.com/team/site" });
    expect(await account.update(await join(account, "ada"), { project: "Site" })).toMatchObject({ project: "notes" });
    expect(await dash(account, "agents/move", { name: "ada", project: null })).toEqual({ agent: "ada", project: null });
    await join(account, "ada", { location: "github.com/team/site" });
    expect(((await dash(account, "state")).agents as { project: string | null }[])[0]!.project).toBeNull();

    expect(await dash(account, "projects/set", { name: "notes", rename: "Site" })).toHaveProperty("error");
    expect(await dash(account, "projects/set", { name: "notes", location: "git@github.com:team/site" })).toHaveProperty("error");
    expect(await dash(account, "projects/set", { name: "notes", rename: "Field notes", location: "svn://host/repo", summary: "Notes" })).toMatchObject({ project: "Field notes" });
    const after = await dash(account, "state");
    expect(after).toMatchObject({ projects: [{ name: "Field notes", location: "host/repo", summary: "Notes" }, { name: "Site" }, { name: "site 2" }] });
    expect((after.agents as { name: string; project: string }[]).find((a) => a.name === "cat")!.project).toBe("Field notes");
    expect(await dash(account, "projects/set", { name: "Field notes", location: "" })).toMatchObject({ project: "Field notes" });
    expect(((await dash(account, "state")).projects as { location?: string }[])[0]!.location).toBeUndefined();
    expect(await dash(account, "projects/set", { name: "Brand new", location: "D:/x", summary: "s" })).toMatchObject({ project: "Brand new" });
    await join(account, "fay", { location: "d:\\X" });
    expect(await dash(account, "projects/delete", { name: "brand new" })).toMatchObject({ deleted: "Brand new" });
    expect(((await dash(account, "state")).agents as { name: string; project: string | null }[]).find((a) => a.name === "fay")!.project).toBeNull();
  });

  it("drops a project made for an agent once no agent is in it, but keeps one the person made or described", async () => {
    const account = fresh();
    await join(account, "ada", { location: "github.com/x/one" });
    const names = async () => ((await dash(account, "state")).projects as { name: string }[]).map((p) => p.name);
    expect(await names()).toEqual(["one"]);
    const ada = await join(account, "ada", { location: "github.com/x/two" });
    expect(await names()).toEqual(["two"]);
    await account.projects(ada, { action: "set", name: "two", summary: "kept" });
    await dash(account, "projects/set", { name: "mine" });
    await dash(account, "agents/move", { name: "ada", project: "mine" });
    await dash(account, "agents/move", { name: "ada", project: null });
    expect(await names()).toEqual(["mine", "two"]);
    await join(account, "bob", { location: "github.com/x/three" });
    await dash(account, "agents/remove", { name: "bob" });
    expect(await names()).toEqual(["mine", "two"]);
  });

  it("tells an agent to set up its project after registering, and what it may change", async () => {
    const account = fresh();
    const said = (await account.register({ name: "ada" })) as { agent: string; key: string; project_setup?: string; next?: string };
    expect(said.next).toBe("Set a one-line status now with status. status and projects are functions of a code script when they are not listed as tools.");
    expect(await account.register({ name: "sub", temporary: true, status: "" })).not.toHaveProperty("next");
    expect(said.project_setup).toContain("you are in no project");
    expect(said.project_setup).toContain("action list");
    const ada = { agent: said.agent, key: said.key };
    expect(await account.update(ada, { project: "nope" })).toMatchObject({ project: null, project_setup: expect.stringContaining("no project named nope") });
    expect(await account.update(ada, { status: "busy" })).not.toHaveProperty("project_setup");
    expect(await account.projects(ada, { action: "set", name: "Site", summary: "s" })).toMatchObject({ error: expect.stringContaining("location") });
    expect(await account.projects(ada, { action: "set", name: "Site", summary: "The site", location: "git@github.com:t/site.git" })).toMatchObject({ project: "Site" });
    await account.send(ada, { to: "ada", message: "note to self" });
    const again = (await account.register({ name: "ada", status: "busy" })) as { agent: string; key: string; next?: string };
    expect(again).not.toHaveProperty("project_setup");
    expect(again.next).toBe("You have unread mail: call inbox now.");
    await account.userAvailability(again, { in_minutes: 20 });
    expect(await account.update(again, { needs_user: "a review" })).toMatchObject({ user: "User leaves in 20 min: ask now for what you need. After that: work autonomously" });
    await account.userAvailability(again, { status: "available" });

    const bob = (await account.register({ name: "bob", location: "https://github.com/t/site" })) as { agent: string; key: string };
    expect(bob).not.toHaveProperty("project_setup");
    expect(await account.projects(bob, { action: "set", name: "Other", location: "github.com/t/site" })).toMatchObject({ error: expect.stringContaining("status with project set to Site") });
    expect((await account.register({ name: "cat", location: "github.com/t/new" }) as { project_setup?: string }).project_setup).toContain("new has no summary");
    expect(await account.register({ name: "sub", temporary: true })).not.toHaveProperty("project_setup");
    const dan = (await account.register({ name: "dan" })) as { agent: string; key: string };
    expect(await account.update(dan, { project: "site" })).toMatchObject({ project: "Site" });

    expect(await account.projects(again, { action: "set", name: "Site", summary: "x", rename: "two", location: "github.com/a/b" } as object)).toMatchObject({ project: "Site" });
    expect(await dash(account, "state")).toMatchObject({
      agents: [{ name: "ada", project: "Site" }, { name: "bob", project: "Site" }, { name: "cat", project: "new" }, { name: "dan", project: "Site" }, { name: "sub", project: null }],
      projects: [{ name: "new", location: "github.com/t/new" }, { name: "Site", location: "github.com/a/b", summary: "x" }],
    });
    expect(await dash(account, "projects/set", { name: "Loose" })).toMatchObject({ project: "Loose" });
    expect(await account.projects(again, { action: "set", name: "loose", location: "D:/loose" })).toMatchObject({ project: "Loose" });
    expect(((await dash(account, "state")).projects as { name: string; location?: string }[])[0]).toMatchObject({ name: "Loose", location: "D:/loose" });
    expect(await dash(account, "agents/move", { name: "dan", project: null })).toMatchObject({ project: null });
    expect(await account.register({ name: "dan" })).not.toHaveProperty("project_setup");
  });

  it("places a registration by the location its plugin reports", async () => {
    const account = fresh();
    const ada = (await account.register({ name: "ada" })) as { agent: string; instance: string };
    expect(await account.linkProject("ada", "wrong-instance", "github.com/t/site")).toBeNull();
    expect(await account.linkProject("ada", ada.instance, "https://u:p@github.com/t/site.git")).toMatchObject({ project: "site", project_setup: expect.stringContaining("no summary") });
    const bob = (await account.register({ name: "bob" })) as { agent: string; key: string; instance: string };
    await dash(account, "projects/set", { name: "Loose", summary: "s" });
    await account.update(bob, { project: "Loose" });
    expect(await account.linkProject("bob", bob.instance, "D:/loose")).toEqual({ project: "Loose" });
    expect(await account.linkProject("bob", bob.instance, "github.com/t/site")).toMatchObject({ project: "site" });
    await dash(account, "agents/move", { name: "bob", project: "Loose" });
    expect(await account.linkProject("bob", bob.instance, "github.com/t/site")).toEqual({ project: "Loose" });
    expect(await dash(account, "state")).toMatchObject({ projects: [{ name: "Loose", location: "D:/loose" }, { name: "site", location: "github.com/t/site" }] });
  });

  it("signing out everywhere moves the account's cut-off time forward", async () => {
    const account = fresh();
    expect(await account.sessionsValidAfter()).toBe(0);
    const done = (await dash(account, "sessions/revoke")) as { valid_after: number };
    expect(done.valid_after).toBeGreaterThan(1_700_000_000);
    expect(await account.sessionsValidAfter()).toBe(done.valid_after);
  });
});

describe("signing out one browser", () => {
  it("cuts off that browser's sessions only, and signing out with no sign-in id ends every session", async () => {
    const account = fresh();
    const mine = "a".repeat(32);
    const other = "b".repeat(32);
    expect(await account.sessionsValidAfter(mine)).toBe(0);
    const at = await account.signOut(mine);
    expect(at).toBeGreaterThan(1_700_000_000);
    expect(await account.sessionsValidAfter(mine)).toBe(at);
    expect(await account.sessionsValidAfter(other)).toBe(0);
    expect(await account.sessionsValidAfter()).toBe(0);
    const everyone = await account.signOut(null);
    expect(await account.sessionsValidAfter(other)).toBe(everyone);
    expect(await account.sessionsValidAfter()).toBe(everyone);
  });
});

describe("approval links", () => {
  it("an agent asks, the person approves once, exactly what was shown is applied, and the agent is told", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    await join(account, "canary", { kind: "cloud" });
    const seen = await receiver(account);
    expect(await account.requestApproval(ada, { kind: "other" })).toHaveProperty("error");
    expect(await account.requestApproval(ada, { kind: "cloud_wake", address: ADDRESS })).toHaveProperty("error");
    expect(await account.requestApproval(ada, { kind: "cloud_wake", target: "canary", address: "http://hooks.example.com/" })).toHaveProperty("error");
    expect(await account.requestApproval(ada, { kind: "cloud_wake", target: "nobody", address: ADDRESS })).toHaveProperty("error");
    const asked = (await account.requestApproval(ada, { kind: "cloud_wake", target: "canary", address: ADDRESS })) as { approval: string; expires_in_minutes: number };
    expect(asked).toMatchObject({ expires_in_minutes: APPROVALS.minutes });
    expect(asked.approval).toMatch(/^[0-9a-f]{32}$/);
    expect(await account.requestApproval(ada, { kind: "cloud_wake", target: "CANARY", address: ADDRESS })).toMatchObject({ approval: asked.approval, duplicate: true });

    const view = await dash(account, "approval", { id: asked.approval });
    expect(view).toMatchObject({ id: asked.approval, requested_by: "ada", sentence: "Send wake requests for the hosted agent canary to hooks.example.com" });
    expect(JSON.stringify(view)).toContain(ADDRESS);
    expect(await dash(account, "approval", { id: "f".repeat(32) })).toHaveProperty("error");
    expect((await dash(account, "state")).approvals).toHaveLength(1);

    const done = await dash(account, "approvals/decide", { id: asked.approval, approve: true });
    expect(done).toMatchObject({ decided: "approved", agent: "canary", verified: false });
    expect(String(done.secret).length).toBeGreaterThanOrEqual(40);
    expect(seen).toEqual([]);
    expect(await dash(account, "wake/test", { agent: "canary" })).toEqual({ agent: "canary", verified: true });
    expect(seen.map((s) => s.body.type)).toEqual(["verify"]);
    expect(seen[0]!.url).toBe(ADDRESS);
    expect(await dash(account, "approvals/decide", { id: asked.approval, approve: true })).toHaveProperty("error");
    expect(await dash(account, "approval", { id: asked.approval })).toHaveProperty("error");
    const state = await dash(account, "state");
    expect(state).toMatchObject({ approvals: [], agents: [{ name: "ada" }, { name: "canary", wake: { address: ADDRESS, host: "hooks.example.com", verified: true, off: false } }] });
    expect(JSON.stringify(state)).not.toContain(String(done.secret));
    const told = await inbox(account, ada);
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ kind: "notice-approval", from: APPROVAL_SENDER });
    expect(told[0]!.message).toContain("approved");
  });

  it("denies, expires, and refuses when the agent or its address changed after the request", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("canary", "h", "i", { kind: "cloud" });
      const make = () => ({ secret: "s".repeat(43), token: "t".repeat(32) });
      const id = (n: number) => n.toString(16).padStart(32, "0");
      expect(store.requestApproval("ada", { kind: "cloud_wake", target: "canary", address: ADDRESS }, id(1))).toMatchObject({ approval: id(1) });
      expect(store.decide(id(1), false, make)).toMatchObject({ decided: "denied", told: ["ada"] });
      expect(store.wakeTarget("canary")).toBeNull();
      expect(store.decide(id(1), true, make)).toHaveProperty("error");

      store.requestApproval("ada", { kind: "cloud_wake", target: "canary", address: ADDRESS }, id(2));
      clock.now += APPROVALS.minutes * 60_000 + 1;
      expect(store.approval(id(2))).toBeNull();
      expect(store.decide(id(2), true, make)).toHaveProperty("error");
      expect(store.wakeTarget("canary")).toBeNull();

      store.requestApproval("ada", { kind: "cloud_wake", target: "canary", address: ADDRESS }, id(3));
      store.remove("canary");
      store.register("canary", "h2", "i2", { kind: "cloud" });
      expect(store.decide(id(3), true, make)).toMatchObject({ error: expect.stringContaining("changed") });
      expect(store.wakeTarget("canary")).toBeNull();

      store.requestApproval("ada", { kind: "cloud_wake", target: "canary", address: ADDRESS }, id(4));
      store.setWake("canary", "https://other.example.org/x", "s".repeat(43), "t".repeat(32));
      expect(store.decide(id(4), true, make)).toMatchObject({ error: expect.stringContaining("changed") });
      expect(store.wakeTarget("canary")!.address).toBe("https://other.example.org/x");

      clock.now += 3_600_000;
      store.requestApproval("ada", { kind: "cloud_wake", target: "canary", address: "https://a.example.org/1" }, id(5));
      store.requestApproval("ada", { kind: "cloud_wake", target: "canary", address: "https://a.example.org/2" }, id(6));
      expect(store.denyAll()).toMatchObject({ denied: 2, told: ["ada"] });
      expect(store.pendingApprovals()).toEqual([]);
      expect(store.decide("not-an-id", true, make)).toHaveProperty("error");
    });
  });

  it("limits requests per agent and pending per account", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("canary", "h", "i", { kind: "cloud" });
      const id = (n: number) => n.toString(16).padStart(32, "0");
      for (let i = 0; i < APPROVALS.perAgentPerHour; i++) {
        expect(store.requestApproval("canary", { kind: "cloud_wake", address: `https://a.example.org/${i}` }, id(i))).not.toHaveProperty("error");
        store.denyAll();
      }
      expect(store.requestApproval("canary", { kind: "cloud_wake", address: "https://a.example.org/over" }, id(99))).toMatchObject({ error: expect.stringContaining("an hour") });
    });
  });
});

describe("webhook wake for hosted agents", () => {
  it("is refused for a local agent, a bad address, an unwilling receiver, and beyond five agents", async () => {
    const account = fresh();
    await join(account, "ada");
    await join(account, "canary", { kind: "cloud" });
    await receiver(account, { prove: false });
    expect(await dash(account, "wake/set", { agent: "ada", address: ADDRESS })).toHaveProperty("error");
    expect(await dash(account, "wake/set", { agent: "canary", address: "https://127.0.0.1/" })).toHaveProperty("error");
    expect(await dash(account, "wake/set", { agent: "canary", address: ADDRESS })).toMatchObject({ agent: "canary", verified: false });
    expect(await dash(account, "wake/test", { agent: "canary" })).toEqual({ agent: "canary", verified: false });
    await receiver(account);
    expect(await dash(account, "wake/test", { agent: "canary" })).toEqual({ agent: "canary", verified: true });
    expect(await dash(account, "wake/test", { agent: "ada" })).toHaveProperty("error");
    for (let i = 1; i < WEBHOOK.perAccount; i++) {
      await join(account, `bot${i}`, { kind: "cloud" });
      expect(await dash(account, "wake/set", { agent: `bot${i}`, address: `${ADDRESS}/${i}` })).toMatchObject({ verified: false });
    }
    await join(account, "extra", { kind: "cloud" });
    expect(await dash(account, "wake/set", { agent: "extra", address: ADDRESS })).toHaveProperty("error");
    expect(await dash(account, "wake/clear", { agent: "bot1" })).toEqual({ agent: "bot1", cleared: true });
    expect(await dash(account, "wake/set", { agent: "extra", address: `${ADDRESS}/x` })).toMatchObject({ verified: false });
  });

  it("sends one signed request when mail arrives, with counts and names but no text, and not again for the same mail", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const canary = await join(account, "canary", { kind: "cloud" });
    const seen = await receiver(account);
    const set = await dash(account, "wake/set", { agent: "canary", address: ADDRESS });
    expect(await dash(account, "wake/test", { agent: "canary" })).toMatchObject({ verified: true });
    await runInDurableObject(account, async (_instance, state) => {
      state.storage.sql.exec("UPDATE wakes SET last_at = ? WHERE agent = 'canary'", Date.now() - WEBHOOK.minGapMs - 1);
    });
    await account.send(ada, { to: "canary", message: "the secret text", priority: "urgent" });
    await runDurableObjectAlarm(account);
    const wakes = seen.filter((s) => s.body.type === "wake");
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.body).toMatchObject({ agent: "canary", unread: 1, urgent: true, from: ["ada"] });
    expect(String(wakes[0]!.body.id).length).toBeGreaterThan(10);
    expect(wakes[0]!.raw).not.toContain("secret text");
    const time = wakes[0]!.headers["x-teammate-comms-time"]!;
    expect(wakes[0]!.headers["x-teammate-comms-signature"]).toBe(await hmacHex(String(set.secret), `${time}.${wakes[0]!.raw}`));
    await runDurableObjectAlarm(account);
    await account.roster(canary);
    expect(seen.filter((s) => s.body.type === "wake")).toHaveLength(1);
    expect(await dash(account, "state")).toMatchObject({ agents: [{ name: "ada" }, { name: "canary", wake: { last_ok: true, fails: 0 } }] });
  });

  it("waits a minute between requests, retries a failure once, and turns itself off after five failed events", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("canary", "h", "i", { kind: "cloud" });
      store.setWake("canary", ADDRESS, "s".repeat(43), "t".repeat(32));
      expect(store.planWake("canary")).toBe(false);
      store.markWakeVerified("canary", ADDRESS, true);
      expect(store.planWake("canary")).toBe(false);
      store.send("ada", "canary", "one", undefined, "m-1");
      expect(store.planWake("canary")).toBe(true);
      expect(store.wakeDueAt()).toBe(clock.now + WEBHOOK.minGapMs);
      expect(store.dueWakes().wakes).toEqual([]);
      clock.now += WEBHOOK.minGapMs;
      const due = store.dueWakes().wakes;
      expect(due).toHaveLength(1);
      expect(due[0]!.body).toMatchObject({ agent: "canary", unread: 1, latest: 1 });
      expect(store.wakeResult("canary", ADDRESS, true, due[0]!.body.latest)).toEqual([]);
      expect(store.wakeDueAt()).toBe(0);
      expect(store.planWake("canary")).toBe(false);

      for (let event = 1; event <= WEBHOOK.failuresToStop; event++) {
        clock.now += 120_000;
        store.send("ada", "canary", "more", undefined, `f-${event}`);
        expect(store.planWake("canary")).toBe(true);
        clock.now = store.wakeDueAt();
        const first = store.dueWakes().wakes;
        expect(first).toHaveLength(1);
        expect(store.wakeResult("canary", ADDRESS, false, first[0]!.body.latest)).toEqual([]);
        expect(store.wakeDueAt()).toBe(clock.now + WEBHOOK.retryMs);
        clock.now += WEBHOOK.retryMs;
        const second = store.dueWakes().wakes;
        expect(second[0]!.body.id).toBe(first[0]!.body.id);
        const told = store.wakeResult("canary", ADDRESS, false, second[0]!.body.latest);
        expect(told).toEqual(event === WEBHOOK.failuresToStop ? ["ada"] : []);
      }
      expect(store.dashboard().agents[1]).toMatchObject({ wake: { off: true, fails: WEBHOOK.failuresToStop } });
      store.send("ada", "canary", "after off", undefined, "off-1");
      expect(store.planWake("canary")).toBe(false);
      const note = store.inbox("ada", 10) as { messages: Item[] };
      expect(note.messages[0]).toMatchObject({ kind: "notice-wake", from: WAKE_SENDER });
      store.markWakeVerified("canary", ADDRESS, true);
      expect(store.planWake("canary")).toBe(true);
    });
  });

  it("never leaves waiting mail without a planned wake: mail during a request, a failed event, and the daily cap", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async (_instance, state) => {
      store.register("ada", "h", "i", {});
      store.register("canary", "h", "i", { kind: "cloud" });
      store.setWake("canary", ADDRESS, "s".repeat(43), "t".repeat(32));
      store.markWakeVerified("canary", ADDRESS, true);
      store.send("ada", "canary", "one", undefined, "w-1");
      store.planWake("canary");
      clock.now = store.wakeDueAt();
      const sent = store.dueWakes().wakes;
      store.send("ada", "canary", "while the request is out", undefined, "w-2");
      expect(store.planWake("canary")).toBe(true);
      store.wakeResult("canary", ADDRESS, true, sent[0]!.body.latest);
      expect(store.wakeDueAt()).toBe(clock.now + WEBHOOK.minGapMs);

      clock.now = store.wakeDueAt();
      const first = store.dueWakes().wakes;
      store.wakeResult("canary", ADDRESS, false, first[0]!.body.latest);
      clock.now = store.wakeDueAt();
      store.wakeResult("canary", ADDRESS, false, store.dueWakes().wakes[0]!.body.latest);
      expect(store.wakeDueAt()).toBe(clock.now + WEBHOOK.retryMs * 5);

      clock.now = store.wakeDueAt();
      const day = Math.floor(clock.now / 86_400_000);
      state.storage.sql.exec("UPDATE wakes SET day = ?, day_count = ?", day, WEBHOOK.perDay);
      const capped = store.dueWakes();
      expect(capped.wakes).toEqual([]);
      expect(capped.told).toEqual(["ada"]);
      expect(store.wakeDueAt()).toBe((day + 1) * 86_400_000);
      expect((store.inbox("ada", 10) as { messages: Item[] }).messages.at(-1)).toMatchObject({ kind: "notice-wake" });
      clock.now = store.wakeDueAt();
      expect(store.dueWakes().wakes).toHaveLength(1);
    });
  });

  it("drops a request when the mail was read first, and forgets the address when the agent is removed", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("canary", "h", "i", { kind: "cloud" });
      store.setWake("canary", ADDRESS, "s".repeat(43), "t".repeat(32));
      store.markWakeVerified("canary", ADDRESS, true);
      clock.now += 120_000;
      store.send("ada", "canary", "one", undefined, "m-1");
      expect(store.planWake("canary")).toBe(true);
      store.inbox("canary", 10);
      expect(store.dueWakes().wakes).toEqual([]);
      expect(store.wakeDueAt()).toBe(0);
      store.remove("canary");
      expect(store.wakeTarget("canary")).toBeNull();
      store.register("canary", "h", "i", { kind: "cloud" });
      expect(store.wakeTarget("canary")).toBeNull();
    });
  });
});

describe("fixes from the code review of the dashboard", () => {
  it("a challenge result is recorded only on the address that was challenged", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("canary", "h", "i", { kind: "cloud" });
      store.setWake("canary", ADDRESS, "s".repeat(43), "t".repeat(32));
      store.setWake("canary", "https://other.example.org/x", "s".repeat(43), "u".repeat(32));
      store.markWakeVerified("canary", ADDRESS, true);
      expect(store.wakeTarget("canary")).toMatchObject({ address: "https://other.example.org/x", verified: false });
      expect(store.wakeResult("canary", ADDRESS, false, 5)).toEqual([]);
      expect(store.dashboard().agents[0]).toMatchObject({ wake: { fails: 0, last_ok: null } });
    });
  });

  it("an agent that became local, or was registered again, is no longer called", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      store.register("ada", "h", "i", {});
      store.register("canary", "h", "i", { kind: "cloud" });
      store.setWake("canary", ADDRESS, "s".repeat(43), "t".repeat(32));
      store.markWakeVerified("canary", ADDRESS, true);
      clock.now += 120_000;
      store.send("ada", "canary", "one", undefined, "m-1");
      expect(store.planWake("canary")).toBe(true);
      store.register("canary", "h2", "i2", { kind: "local" });
      clock.now += 120_000;
      expect(store.dueWakes().wakes).toEqual([]);
      expect(store.wakeTarget("canary")).toBeNull();
      expect(store.planWake("canary")).toBe(false);
    });
  });

  it("limits test requests an hour, and pending requests per agent", async () => {
    const account = fresh();
    const clock = { now: 1_800_000_000_000 };
    const store = await storeOf(account, clock);
    await runInDurableObject(account, async () => {
      for (let i = 0; i < WEBHOOK.challengesPerHour; i++) expect(store.allowChallenge()).toBe(true);
      expect(store.allowChallenge()).toBe(false);
      store.register("canary", "h", "i", { kind: "cloud" });
      const id = (n: number) => n.toString(16).padStart(32, "0");
      for (let i = 0; i < APPROVALS.pendingPerAgent; i++) {
        expect(store.requestApproval("canary", { kind: "cloud_wake", address: "https://a.example.org/" + i }, id(i))).not.toHaveProperty("error");
      }
      expect(store.requestApproval("canary", { kind: "cloud_wake", address: "https://a.example.org/more" }, id(50))).toMatchObject({ error: expect.stringContaining("waiting") });
    });
  });

  it("removes misleading characters from text an agent supplies", async () => {
    const account = fresh();
    const ada = await join(account, "ada", { status: "safe\u202Egnp.exe\u200B\u2066x\u0085y" });
    const state = (await dash(account, "state")) as { agents: { status: string }[] };
    expect(state.agents[0]!.status).toBe("safe gnp.exe x y");
    expect(await account.roster(ada)).toMatchObject({ agents: [{ status: "safe gnp.exe x y" }] });
  });

  it("signing out everywhere also refuses a session made in that same second", async () => {
    const account = fresh();
    const done = (await dash(account, "sessions/revoke")) as { valid_after: number };
    expect(done.valid_after).toBeGreaterThan(Math.floor(Date.now() / 1000));
  });
});

describe("a hosted agent whose receiver takes its own key", () => {
  it("asks for its wake address itself and is woken only after the person approves", async () => {
    const account = fresh();
    const ada = await join(account, "ada");
    const bot = await join(account, "rak", { kind: "cloud" });
    const seen = await receiver(account);
    const KEY = "rk_live_0123456789abcdef";
    expect(await account.register({ name: "probe", kind: "cloud" })).toMatchObject({ hosted: { woken: false } });
    expect(await account.register({ name: "ada2" })).not.toHaveProperty("hosted");
    expect(await account.requestApproval(bot, { kind: "cloud_wake", address: ADDRESS, wake_key: "short" })).toHaveProperty("error");
    expect(await account.requestApproval(bot, { kind: "cloud_wake", address: ADDRESS, wake_key: "has a space in it" })).toHaveProperty("error");
    const asked = (await account.requestApproval(bot, { kind: "cloud_wake", address: ADDRESS, wake_key: KEY })) as { approval: string };
    const view = await dash(account, "approval", { id: asked.approval });
    expect(JSON.stringify(view)).toContain("ending cdef");
    expect(JSON.stringify(view)).not.toContain(KEY);
    expect(JSON.stringify(await dash(account, "state"))).not.toContain(KEY);

    await account.send(ada, { to: "rak", message: "before approval" });
    await runDurableObjectAlarm(account);
    expect(seen).toEqual([]);
    expect(((await dash(account, "state")).agents as { name: string; wake?: object }[]).find((a) => a.name === "rak")!.wake).toBeUndefined();

    expect(await dash(account, "approvals/decide", { id: asked.approval, approve: true })).toEqual({ decided: "approved", agent: "rak", verified: true });
    const state = await dash(account, "state");
    expect((state.agents as { name: string; wake?: object }[]).find((a) => a.name === "rak")!.wake).toMatchObject({ address: ADDRESS, verified: true, bearer: true });
    expect(JSON.stringify(state)).not.toContain(KEY);
    const exported = await dash(account, "export");
    expect(JSON.stringify(exported)).not.toContain(KEY);
    expect(exported.wake_addresses).toEqual([{ agent: "rak", address: ADDRESS, verified: true, off: false }]);

    await account.send(ada, { to: "rak", message: "the secret text", priority: "urgent" });
    await runDurableObjectAlarm(account);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(seen[0]!.headers["x-teammate-comms-signature"]).toBeUndefined();
    expect(seen[0]!.body).toEqual({ unread: 3, from: ["ada", "comms-approvals"], urgent: true });
    expect(seen[0]!.raw).not.toContain("secret text");

    expect(await dash(account, "wake/set", { agent: "rak", address: ADDRESS, key: "bad key" })).toHaveProperty("error");
    expect(await dash(account, "wake/set", { agent: "rak", address: ADDRESS, key: KEY })).toEqual({ agent: "rak", address: ADDRESS, verified: true });
    expect(await dash(account, "wake/test", { agent: "rak" })).toEqual({ agent: "rak", verified: true });
    expect(seen.at(-1)!.body).toEqual({ unread: 0, from: [] });
    await runInDurableObject(account, async (_instance, state) => {
      expect(JSON.stringify(state.storage.sql.exec("SELECT payload FROM approvals").toArray())).not.toContain(KEY);
    });
    expect(await account.register({ name: "rak" })).toMatchObject({ hosted: { woken: true } });

    const quill = await join(account, "quill", { kind: "cloud" });
    expect(await account.requestApproval(quill, { kind: "cloud_wake", wake_key: KEY })).toHaveProperty("error");
    const blank = (await account.requestApproval(quill, { kind: "cloud_wake" })) as { approval: string };
    expect(await dash(account, "approval", { id: blank.approval })).toMatchObject({ sentence: "Set up waking for the hosted agent quill", supply: true });
    expect(await dash(account, "approvals/decide", { id: blank.approval, approve: true })).toHaveProperty("error");
    expect(await dash(account, "approvals/decide", { id: blank.approval, approve: true, address: "http://x.example/", key: KEY })).toHaveProperty("error");
    expect(await dash(account, "approvals/decide", { id: blank.approval, approve: true, address: "https://app.example.com/hook", key: "short" })).toHaveProperty("error");
    expect((await dash(account, "state")).approvals).toHaveLength(1);
    expect(await dash(account, "approvals/decide", { id: blank.approval, approve: true, address: "https://app.example.com/hook", key: `Authorization: Bearer ${KEY}` }))
      .toEqual({ decided: "approved", agent: "quill", verified: true });
    await account.send(ada, { to: "quill", message: "hello" });
    await runDurableObjectAlarm(account);
    expect(seen.at(-1)).toMatchObject({ url: "https://app.example.com/hook", headers: { authorization: `Bearer ${KEY}` }, body: { from: ["ada", "comms-approvals"] } });
    expect(Object.keys(seen.at(-1)!.body).sort()).toEqual(["from", "unread"]);
    expect(await account.inbox(quill, {})).toMatchObject({ wake_linked: true });
    expect(await account.roster(ada)).toMatchObject({ wake_linked: false });
  });
});
