// Functions a status line script can import from the Teammate Comms plugin.
// Load it through the pointer the plugin keeps in its data folder; see the plugin README.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const API_VERSION = 1;

const SESSION = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

export function connect(dataFolder) {
  // { agent, unread, urgent, from } for a session that has joined comms, else null.
  function status(sessionId) {
    if (typeof sessionId !== "string" || !SESSION.test(sessionId)) return null;
    let raw;
    try {
      raw = JSON.parse(readFileSync(join(dataFolder, "sessions", `${sessionId}.status`), "utf8"));
    } catch {
      return null;
    }
    if (!raw || typeof raw !== "object") return null;
    return {
      agent: typeof raw.agent === "string" && NAME.test(raw.agent) ? raw.agent : null,
      unread: Number.isInteger(raw.unread) && raw.unread > 0 ? raw.unread : 0,
      urgent: raw.urgent === true,
      from: Array.isArray(raw.from) ? raw.from.filter((n) => typeof n === "string" && NAME.test(n)).slice(0, 3) : [],
    };
  }

  // One plain line such as "Sylvie: 2 unread from Ada, Bob", or "" when not joined.
  function text(sessionId) {
    const s = status(sessionId);
    if (!s) return "";
    const agent = s.agent ?? "comms";
    if (!s.unread) return `${agent}: no unread`;
    const who = s.from.length ? ` from ${s.from.join(", ")}` : "";
    return `${agent}: ${s.unread} unread${who}${s.urgent ? " (urgent)" : ""}`;
  }

  return { version: API_VERSION, status, text };
}
