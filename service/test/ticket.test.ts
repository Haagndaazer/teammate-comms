import { describe, expect, it } from "vitest";
import { canIssue, mintTicket, readTicket, TICKET_SECONDS } from "../src/ticket";

const KEY = "a".repeat(43);
const claims = { stage: "staging", account: "acct-1", agent: "Ada", instance: "inst-1" };
const NOW = 1_800_000_000;

const forge = async (payload: object, key = KEY) => {
  const body = btoa(JSON.stringify(payload)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const signing = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", signing, new TextEncoder().encode(`tcl1.${body}`)));
  return `tcl1.${body}.${btoa(String.fromCharCode(...mac)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "")}`;
};

describe("connection tickets", () => {
  it("round-trips the claims and nothing else", async () => {
    const ticket = (await mintTicket(KEY, claims, NOW))!;
    expect(ticket.startsWith("tcl1.")).toBe(true);
    expect(await readTicket([KEY], "staging", ticket, NOW + 10)).toEqual(claims);
    expect(await readTicket([undefined, KEY], "staging", ticket, NOW + 10)).toEqual(claims);
  });

  it("issues nothing without a long enough key", async () => {
    for (const key of [undefined, "", "short", 7, "a".repeat(42)]) {
      expect(await mintTicket(key, claims, NOW)).toBeNull();
      expect(await canIssue(key)).toBe(false);
    }
    expect(await canIssue(KEY)).toBe(true);
  });

  it("refuses another key, another stage, expiry and tampering", async () => {
    const ticket = (await mintTicket(KEY, claims, NOW))!;
    expect(await readTicket(["b".repeat(43)], "staging", ticket, NOW)).toBeNull();
    expect(await readTicket([], "staging", ticket, NOW)).toBeNull();
    expect(await readTicket([KEY], "production", ticket, NOW)).toBeNull();
    expect(await readTicket([KEY], "staging", ticket, NOW + TICKET_SECONDS)).toBeNull();
    expect(await readTicket([KEY], "staging", ticket, NOW + TICKET_SECONDS - 1)).toEqual(claims);
    const [prefix, payload, signature] = ticket.split(".");
    const other = (await mintTicket(KEY, { ...claims, agent: "Bob" }, NOW))!.split(".")[1];
    expect(await readTicket([KEY], "staging", `${prefix}.${other}.${signature}`, NOW)).toBeNull();
    expect(await readTicket([KEY], "staging", `${prefix}.${payload}.${signature}x`, NOW)).toBeNull();
    expect(await readTicket([KEY], "staging", `tcl2.${payload}.${signature}`, NOW)).toBeNull();
    expect(await readTicket([KEY], "staging", `${ticket}.extra`, NOW)).toBeNull();
    expect(await readTicket([KEY], "staging", `${prefix}.${payload}=.${signature}`, NOW)).toBeNull();
  });

  it("refuses correctly signed tickets with bad contents", async () => {
    const good = { v: 1, s: "staging", a: "acct-1", n: "Ada", i: "inst-1", e: NOW + 60 };
    expect(await readTicket([KEY], "staging", await forge(good), NOW)).toEqual(claims);
    for (const bad of [
      { ...good, v: 2 }, { ...good, a: "" }, { ...good, n: 7 }, { ...good, i: undefined },
      { ...good, e: "soon" }, { ...good, e: NOW + TICKET_SECONDS + 3_600 }, { ...good, e: NOW },
    ]) {
      expect(await readTicket([KEY], "staging", await forge(bad), NOW)).toBeNull();
    }
  });

  it("refuses anything that is not a ticket", async () => {
    for (const junk of [undefined, null, 7, "", "tcl1", "tcl1..", "a.b.c", "x".repeat(2_000)]) {
      expect(await readTicket([KEY], "staging", junk, NOW)).toBeNull();
    }
  });
});
