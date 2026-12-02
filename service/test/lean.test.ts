import { describe, expect, it } from "vitest";
import { lean } from "../src/lean";

const NOW = 1_800_000_000_000;

describe("trimming a tool reply", () => {
  it("leaves out fields that are empty, false, at their default, or only for the service", () => {
    const roster = {
      you: "Ada", wake_linked: false, unread: 0, latest: 41, urgent: false, from: [], quiet_unread: 0,
      user: { state: "available", leave_at: null, minutes_until: null, reason: null, behaviour: "work autonomously", set_by: null, now: NOW },
      agents: [
        { name: "Ada", kind: "local", project: null, status: null, last_seen: NOW - 125_000 },
        { name: "Bot", kind: "cloud", project: "site", status: "idle", last_seen: NOW + 5_000, temporary: true },
      ],
    };
    expect(lean(roster, { now: NOW })).toEqual({
      you: "Ada", wake_linked: false, user: { state: "available" },
      agents: [{ name: "Ada", idle_min: 2 }, { name: "Bot", kind: "cloud", project: "site", status: "idle", idle_min: 0, temporary: true }],
    });
  });

  it("keeps what an agent acts on", () => {
    const inbox = {
      messages: [
        { id: "a", seq: 7, kind: "message", from: "Bob", priority: "normal", message: "", at: 5, reactions: {} },
        { id: "b", seq: 8, kind: "notice", from: "comms-status", priority: "urgent", message: "x", at: 6, deleted: true, reactions: { fire: ["Bob"] } },
      ],
      more: true, unread: 3, quiet_unread: 2, wake_linked: true, user: "away",
    };
    expect(lean(inbox)).toEqual({
      messages: [
        { id: "a", from: "Bob", message: "" },
        { id: "b", kind: "notice", from: "comms-status", priority: "urgent", message: "x", deleted: true, reactions: { fire: ["Bob"] } },
      ],
      more: true, unread: 3, quiet_unread: 2, wake_linked: true, user: "away",
    });
    expect(lean({ messages: [], groups: [], addresses: [] })).toEqual({ messages: [], groups: [], addresses: [] });
    expect(lean(inbox, { only: ["messages", "more"] })).toEqual({
      messages: [
        { id: "a", from: "Bob", message: "" },
        { id: "b", kind: "notice", from: "comms-status", priority: "urgent", message: "x", deleted: true, reactions: { fire: ["Bob"] } },
      ],
      more: true,
    });
    expect(lean({ agents: [{ name: "Ada" }], you: "Ada", unread: 2, user: "away" }, { only: ["agents"] })).toEqual({ agents: [{ name: "Ada" }] });
  });

  it("keeps a user who is leaving or away whole, and what the plugin's register hook reads", () => {
    const leaving = { state: "leaving", leave_at: NOW + 60_000, minutes_until: 1, reason: null, behaviour: "wait", set_by: "Ada", now: NOW };
    expect(lean({ user: leaving })).toEqual({ user: { state: "leaving", leave_at: NOW + 60_000, minutes_until: 1, behaviour: "wait", set_by: "Ada" } });
    expect(lean({ agent: "Ada", latest: 9, link_ticket: null, replaced: false }, { keep: ["latest"] })).toEqual({ agent: "Ada", latest: 9, link_ticket: null });
  });
});
