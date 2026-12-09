import { describe, expect, it } from "vitest";
import {
  clearCookie, mintSession, mintState, pkce, readCookie, readSession, readState, safeNext, setCookie, shouldReissue,
  SESSION_COOKIE, SESSION_SECONDS, SIGN_IN_SECONDS, STATE_SECONDS,
} from "../src/session";
import { sameText, sha256Base64Url, sign, usable, verify } from "../src/signed";

const KEY = "k".repeat(48);
const OTHER = "o".repeat(48);
const NOW = 1_800_000_000;

describe("signed values", () => {
  it("round-trips, and refuses a wrong key, prefix or edit", async () => {
    const value = (await sign("abc1", KEY, { x: 1 }))!;
    expect(await verify("abc1", [KEY], value)).toEqual({ x: 1 });
    expect(await verify("abc1", [OTHER, KEY], value)).toEqual({ x: 1 });
    expect(await verify("abc1", [OTHER], value)).toBeNull();
    expect(await verify("abc2", [KEY], value)).toBeNull();
    expect(await verify("abc1", [KEY], value.replace("abc1", "abc2"))).toBeNull();
    expect(await verify("abc1", [KEY], `${value}x`)).toBeNull();
    expect(await verify("abc1", [KEY], 7)).toBeNull();
    expect(await sign("abc1", "short", { x: 1 })).toBeNull();
    expect(await usable(KEY)).toBe(true);
    expect(await usable(undefined)).toBe(false);
    expect(sameText("abc", "abc")).toBe(true);
    expect(sameText("abc", "abd")).toBe(false);
    expect(sameText("abc", "abcd")).toBe(false);
  });
});

describe("session cookie", () => {
  it("is bound to its stage and expires", async () => {
    const value = (await mintSession(KEY, "staging", "acct", NOW, NOW))!;
    expect(await readSession([KEY], "staging", value, NOW + 10)).toEqual({ account: "acct", issuedAt: NOW, signedInAt: NOW, signIn: null, provider: null });
    const ended = (await mintSession(KEY, "staging", "acct", NOW, NOW, null, "session_01XYZ"))!;
    expect(await readSession([KEY], "staging", ended, NOW + 10)).toMatchObject({ provider: "session_01XYZ" });
    const tied = (await mintSession(KEY, "staging", "acct", NOW, NOW, "d".repeat(32)))!;
    expect(await readSession([KEY], "staging", tied, NOW + 10)).toMatchObject({ signIn: "d".repeat(32) });
    expect(await readSession([KEY], "production", value, NOW + 10)).toBeNull();
    expect(await readSession([OTHER], "staging", value, NOW + 10)).toBeNull();
    expect(await readSession([KEY], "staging", value, NOW + SESSION_SECONDS + 1)).toBeNull();
    expect(await readSession([KEY], "staging", null, NOW)).toBeNull();
    expect(await mintSession(undefined, "staging", "acct", NOW, NOW)).toBeNull();
  });

  it("is renewed after an hour but never past seven days from sign-in", async () => {
    const first = (await readSession([KEY], "staging", await mintSession(KEY, "staging", "acct", NOW, NOW), NOW + 10))!;
    expect(shouldReissue(first, NOW + 10)).toBe(false);
    expect(shouldReissue(first, NOW + 3_700)).toBe(true);
    const late = NOW + SIGN_IN_SECONDS - 100;
    const renewed = (await mintSession(KEY, "staging", "acct", NOW, late))!;
    expect(await readSession([KEY], "staging", renewed, late + 50)).toMatchObject({ signedInAt: NOW });
    expect(await readSession([KEY], "staging", renewed, late + 200)).toBeNull();
  });

  it("is not accepted as a sign-in state, nor the other way round", async () => {
    const session = (await mintSession(KEY, "staging", "acct", NOW, NOW))!;
    const state = (await mintState(KEY, "staging", { state: "s", verifier: "v", next: "/app" }, NOW))!;
    expect(await readState([KEY], "staging", session, NOW)).toBeNull();
    expect(await readSession([KEY], "staging", state, NOW)).toBeNull();
  });
});

describe("sign-in state", () => {
  it("carries state, verifier and a safe return path for ten minutes", async () => {
    const value = (await mintState(KEY, "staging", { state: "s1", verifier: "v1", next: "/approve/" + "a".repeat(32) }, NOW))!;
    expect(await readState([KEY], "staging", value, NOW + 5)).toEqual({ state: "s1", verifier: "v1", next: "/approve/" + "a".repeat(32) });
    expect(await readState([KEY], "staging", value, NOW + STATE_SECONDS + 1)).toBeNull();
    expect(await readState([KEY], "production", value, NOW + 5)).toBeNull();
  });

  it.each([
    ["/app", "/app"], ["/approve/" + "0f".repeat(16), "/approve/" + "0f".repeat(16)],
    ["//evil.example", "/app"], ["/\\evil.example", "/app"], ["https://evil.example", "/app"], ["/approve/../app", "/app"],
    ["/approve/" + "A".repeat(32), "/app"], ["/app?x=1", "/app"], [undefined, "/app"], [7, "/app"],
  ])("return path %j becomes %j", (given, expected) => {
    expect(safeNext(given)).toBe(expected);
  });

  it("makes a verifier, its challenge and a state", async () => {
    const a = await pkce();
    const b = await pkce();
    expect(a.challenge).toBe(await sha256Base64Url(a.verifier));
    expect(a.verifier).not.toBe(b.verifier);
    expect(a.state).not.toBe(b.state);
    expect(a.verifier.length).toBeGreaterThanOrEqual(43);
  });
});

describe("cookies", () => {
  it("are host-bound, hidden from scripts and same-site", () => {
    const header = setCookie(SESSION_COOKIE, "value", 60);
    expect(SESSION_COOKIE.startsWith("__Host-")).toBe(true);
    for (const part of ["Path=/", "HttpOnly", "Secure", "SameSite=Lax", "Max-Age=60"]) expect(header).toContain(part);
    expect(header).not.toContain("Domain");
    expect(clearCookie(SESSION_COOKIE)).toContain("Max-Age=0");
  });

  it("are read by exact name", () => {
    const header = `other=1; ${SESSION_COOKIE}=abc.def.ghi; x${SESSION_COOKIE}=nope`;
    expect(readCookie(header, SESSION_COOKIE)).toBe("abc.def.ghi");
    expect(readCookie(header, "missing")).toBeNull();
    expect(readCookie(null, SESSION_COOKIE)).toBeNull();
  });
});
