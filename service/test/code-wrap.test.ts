import { describe, expect, it } from "vitest";
import { wrapScript } from "../src/script-wrap";

type Fns = Record<string, (input: unknown) => Promise<unknown>>;

function run(code: string, fns: Fns): Promise<unknown> {
  return (new Function("codemode", `return (${wrapScript(code)})()`) as (c: Fns) => Promise<unknown>)(fns);
}

const later = <T>(value: T, ms = 20) => new Promise<T>((done) => setTimeout(() => done(value), ms));

describe("the wrapper around an agent's script", () => {
  it("finishes calls the script started and did not wait for", async () => {
    const sent: unknown[] = [];
    const fns: Fns = { send: async (input) => { await later(null); sent.push(input); return { ok: true }; } };
    expect(await run("async () => { codemode.send({ to: 'Bob' }); return 1; }", fns)).toBe(1);
    expect(sent).toEqual([{ to: "Bob" }]);
  });

  it("runs a script whose last line ends in a comment", async () => {
    expect(await run("async () => {\n  return 2;\n} // done", {})).toBe(2);
  });

  it("fails, naming the call, when a call the script did not wait for is refused", async () => {
    const fns: Fns = { send: async () => { await later(null); throw new Error("no such agent"); } };
    await expect(run("async () => { codemode.send({}); return 'ok'; }", fns))
      .rejects.toThrow("send was started without await and did not succeed: no such agent");
    expect(await run("async () => { codemode.send({}).catch(() => 0); return 'ok'; }", fns)).toBe("ok");
    expect(await run("async () => { const all = await Promise.allSettled([codemode.send({})]); return all[0].status; }", fns)).toBe("rejected");
  });

  it("finishes started calls before reporting a script's own error", async () => {
    const sent: unknown[] = [];
    const fns: Fns = { send: async (input) => { await later(null); sent.push(input); return { ok: true }; } };
    await expect(run("async () => { codemode.send({ n: 1 }); throw new Error('mine'); }", fns)).rejects.toThrow("mine");
    expect(sent).toEqual([{ n: 1 }]);
  });

  it("explains that a script has no network access", async () => {
    await expect(run("async () => fetch('https://example.com')", {})).rejects.toThrow("a script has no network access");
    await expect(run("async () => new WebSocket('wss://example.com')", {})).rejects.toThrow("a script has no network access");
  });

  it("lets a script return, destructure and await codemode itself", async () => {
    const fns: Fns = { roster: async () => ({ agents: [] }) };
    expect(await run("async () => { const { roster } = codemode; return roster({}); }", fns)).toEqual({ agents: [] });
    expect(await run("async () => { await codemode; return 1; }", fns)).toBe(1);
  });

  it("gives a thrown value a message, and refuses what cannot be sent back", async () => {
    await expect(run("async () => { throw 'bare'; }", {})).rejects.toThrow("bare");
    await expect(run("async () => { throw undefined; }", {})).rejects.toThrow("threw without a message");
    await expect(run("async () => ({ big: 10n })", {})).rejects.toThrow("cannot be sent back");
    await expect(run("async () => { const a = {}; a.self = a; return a; }", {})).rejects.toThrow("cannot be sent back");
    expect(await run("async () => undefined", {})).toBeNull();
  });

  it("passes a caught refusal to the script and awaited results through", async () => {
    const fns: Fns = { roster: async () => ({ agents: [1, 2] }), send: async () => { throw new Error("no such agent"); } };
    expect(await run("async () => { const r = await codemode.roster({}); try { await codemode.send({}); } catch (e) { return [r.agents.length, e.message]; } }", fns))
      .toEqual([2, "no such agent"]);
  });
});
