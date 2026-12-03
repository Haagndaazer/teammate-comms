import { describe, expect, it } from "vitest";
import { defineTools, type AccountApi } from "../../src/tools";

const answers: Record<string, unknown> = {
  send: { id: "m-1", to: "#team", thread: "t-1", delivered: ["Bob"], skipped: [] },
  update: { agent: "Ada", project: "site", status: "busy" },
  react: { message: "m-1", emoji: "fire", reacted: true },
  deleteMessage: { deleted: true, message: "m-1" },
  remove: { removed: "Bob" },
  emailSend: { sent: true, to: "pat@example.com", remaining_today: 9 },
};

function tools(over: Record<string, unknown> = {}) {
  const account = new Proxy({}, {
    get: (_t, method: string) => async (_caller: unknown, input: { action?: string } = {}) => {
      if (method in over) return over[method];
      if (method === "group") return input.action === "list" ? { groups: [{ name: "team" }] } : { group: "team", added: ["Bob"], unknown: [] };
      if (method === "projects") return { projects: [{ name: "site", summary: "x" }] };
      if (method === "userAvailability") return { state: "away", leave_at: null, behaviour: "wait", told: ["Bob"] };
      return answers[method];
    },
  }) as unknown as AccountApi;
  const defs = defineTools({ accountId: "acct", stage: "staging", version: "0.0.0", account });
  return async (name: string, input: Record<string, unknown> = {}) => {
    const out = await defs.find((d) => d.name === name)!.handler({ agent: "Ada", key: "k", ...input });
    return { said: JSON.parse(out.content[0]!.text) as unknown, failed: out.isError };
  };
}

describe("a call that changes something answers with success and nothing else", () => {
  it("says only ok for every such call", async () => {
    const call = tools();
    const changes: [string, Record<string, unknown>][] = [
      ["send", { to: "#team", message: "hi" }], ["status", { status: "busy" }], ["react", { message: "m-1", emoji: "fire" }],
      ["delete_message", { message: "m-1" }], ["remove_agent", { name: "Bob" }], ["email_send", { from: "a@x", to: "pat@example.com", subject: "s", body: "b" }],
      ["group", { action: "create", name: "team" }], ["group", { action: "add", name: "team", members: ["Bob"] }], ["group", { action: "mute", name: "team" }],
      ["projects", { action: "set", name: "site", summary: "x" }], ["projects", { action: "delete", name: "site" }],
      ["user_availability", { status: "away" }], ["user_availability", { away_behaviour: "wait" }],
    ];
    for (const [name, input] of changes) expect(await call(name, input), `${name} ${JSON.stringify(input)}`).toEqual({ said: name === "send" ? { ok: true, id: "m-1" } : { ok: true }, failed: false });
  });

  it("gives the changelog as its own tool, and the reason attachments were dropped", async () => {
    const log = (await tools()("changelog", {})).said as { releases: { version: string }[]; next?: string };
    expect(log.releases).toHaveLength(5);
    const older = (await tools()("changelog", { before: log.next })).said as { releases: { version: string }[] };
    expect(older.releases[0]!.version).not.toBe(log.releases[0]!.version);
    expect((await tools({ emailSend: { sent: true, attachments_dropped: 1, dropped_why: "too large" } })("email_send", { from: "a@x", to: "p@x", subject: "s", body: "b" })).said)
      .toEqual({ ok: true, attachments_dropped: 1, dropped_why: "too large" });
    expect((await tools({ projects: { project: "site", projects: [], next: "not changed" } })("projects", { action: "set", name: "site", location: "x" })).said)
      .toEqual({ ok: true, next: "not changed" });
  });

  it("still answers a question in full", async () => {
    const call = tools();
    expect((await call("group", { action: "list" })).said).toEqual({ groups: [{ name: "team" }] });
    expect((await call("projects", { action: "list" })).said).toEqual({ projects: [{ name: "site", summary: "x" }] });
    expect((await call("user_availability")).said).toEqual({ state: "away", behaviour: "wait" });
  });

  it("names what could only partly be done, and gives the reason when refused", async () => {
    expect((await tools({ send: { id: "m", to: "#team", delivered: ["Bob"], skipped: ["Cy"] } })("send", { to: "#team", message: "hi" })).said).toEqual({ ok: true, id: "m", skipped: ["Cy"] });
    expect((await tools({ group: { group: "team", added: [], unknown: ["Zed"] } })("group", { action: "add", name: "team", members: ["Zed"] })).said).toEqual({ ok: true, unknown: ["Zed"] });
    expect((await tools({ emailSend: { sent: true, already_sent: true } })("email_send", { from: "a@x", to: "p@x", subject: "s", body: "b" })).said).toEqual({ ok: true, already_sent: true });
    expect((await tools({ emailSend: { sent: true, attachments_dropped: 2 } })("email_send", { from: "a@x", to: "p@x", subject: "s", body: "b" })).said).toEqual({ ok: true, attachments_dropped: 2 });
    expect((await tools({ emailSend: { sent: true, attachments_dropped: 0 } })("email_send", { from: "a@x", to: "p@x", subject: "s", body: "b" })).said).toEqual({ ok: true });
    expect((await tools({ send: { id: "m", to: "Bob", delivered: ["Bob"], offline: ["Bob"] } })("send", { to: "Bob", message: "hi" })).said).toEqual({ ok: true, id: "m", offline: ["Bob"], next: "An offline agent is not running and reads this when it next starts. Do not wait for its reply." });
    expect(await tools({ send: { error: "Bob has 200 unread messages. Nothing was sent" } })("send", { to: "Bob", message: "hi" }))
      .toEqual({ said: { refused: "Bob has 200 unread messages. Nothing was sent" }, failed: true });
  });
});
