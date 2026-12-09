// The agent's function is run inside this one, so whatever it throws becomes an error with a message,
// whatever it returns is plain data of a bounded size, and every call it started is finished before it ends.
export function wrapScript(code: string): string {
  return `async () => {
  let value;
  const pending = new Set();
  const notes = [];
  const say = (e) => {
    const said = e && typeof e === "object" && "message" in e ? e.message : e;
    return String(said === undefined || said === null || said === "" ? "the script threw without a message" : said).slice(0, 2000);
  };
  const tracked = new Proxy(codemode, {
    get: (target, name) => {
      if (typeof name !== "string" || name === "then") return undefined;
      return (...args) => {
        const call = Promise.resolve().then(() => target[name](...args));
        const note = { name, waited: false, failed: false, why: undefined };
        notes.push(note);
        pending.add(call);
        call.then(() => pending.delete(call), (e) => { pending.delete(call); note.failed = true; note.why = e; });
        const seen = (next) => { note.waited = true; return next; };
        return {
          then: (done, failed) => seen(call.then(done, failed)),
          catch: (failed) => seen(call.catch(failed)),
          finally: (after) => seen(call.finally(after)),
        };
      };
    },
  });
  const offline = function () { throw new Error("a script has no network access. Use the codemode functions, and do anything else outside the script"); };
  const settle = async () => { while (pending.size) await Promise.allSettled([...pending]); };
  try {
    value = await ((codemode, fetch, WebSocket, EventSource) => (${code}
))(tracked, offline, offline, offline)();
  } catch (e) {
    await settle();
    throw new Error(say(e));
  }
  await settle();
  const lost = notes.find((note) => note.failed && !note.waited);
  if (lost) throw new Error(lost.name + " was started without await and did not succeed: " + say(lost.why).slice(0, 500) + ". The rest of the script ran to the end. Put await before every codemode call");
  let text;
  try {
    text = JSON.stringify(value === undefined ? null : value);
  } catch {
    throw new Error("the script returned something that cannot be sent back, such as a value that refers to itself or a BigInt");
  }
  if (text === undefined) return null;
  if (text.length > 400000) throw new Error("the script returned too much. Return only what you need");
  return JSON.parse(text);
}`;
}
