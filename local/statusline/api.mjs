// Functions a status line script can import from the Teammate Comms plugin.
// Load it through the pointer the plugin keeps in its data folder; see the plugin README.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const API_VERSION = 3;

const SESSION = /^[A-Za-z0-9_-]{1,64}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const SENDER = /^#?[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const USER_STATES = ["available", "leaving", "away"];
const RESET = "\x1b[0m";
const CODES = {
  bold: 1, dim: 2, italic: 3, underline: 4,
  black: 30, red: 31, green: 32, yellow: 33, blue: 34, magenta: 35, cyan: 36, gray: 90, grey: 90, white: 97,
  orange: "38;5;208",
};

export const DEFAULT_COLORS = { name: "bold cyan", message: "white", available: "green", leaving: "bold orange", away: "red" };

// "bold cyan", "#ff8800", "orange", a raw escape sequence, or "" / "none" for no colour.
export function paint(color, text) {
  if (!text) return "";
  if (typeof color !== "string" || !color.trim() || color.trim() === "none") return text;
  if (color.includes("\x1b")) return `${color}${text}${RESET}`;
  const codes = [];
  for (const word of color.trim().toLowerCase().split(/\s+/)) {
    const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(word);
    if (hex) codes.push(`38;2;${parseInt(hex[1], 16)};${parseInt(hex[2], 16)};${parseInt(hex[3], 16)}`);
    else if (Object.hasOwn(CODES, word)) codes.push(CODES[word]);
  }
  return codes.length ? `\x1b[${codes.join(";")}m${text}${RESET}` : text;
}

function palette(options) {
  if (options?.colors === false) return { name: "", message: "", available: "", leaving: "", away: "" };
  return { ...DEFAULT_COLORS, ...(options?.colors && typeof options.colors === "object" ? options.colors : {}) };
}

export function connect(dataFolder) {
  // { agent, unread, urgent, needs, from, user } for a session that has joined comms, else null. needs: what the agent is waiting on its user for.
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
      needs: typeof raw.needs === "string" && raw.needs.trim() ? raw.needs.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 120) : null,
      from: Array.isArray(raw.from) ? raw.from.filter((n) => typeof n === "string" && SENDER.test(n)).slice(0, 3) : [],
      user: raw.user && typeof raw.user === "object" && USER_STATES.includes(raw.user.state)
        ? {
            state: raw.user.state,
            leave_at: Number.isFinite(raw.user.leave_at) ? raw.user.leave_at : null,
            reason: typeof raw.user.reason === "string" ? raw.user.reason.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, 60) : null,
          }
        : null,
    };
  }

  // The agent's name, or "" when the session has not joined. options.colors: { name } or false.
  function name(sessionId, options) {
    const s = status(sessionId);
    return s ? paint(palette(options).name, s.agent ?? "comms") : "";
  }

  // "(2 unread from Ada, Bob, urgent)", or "" when nothing is unread. options.colors: { message } or false.
  function unread(sessionId, options) {
    const s = status(sessionId);
    if (!s || !s.unread) return "";
    const who = s.from.length ? ` from ${s.from.join(", ")}` : "";
    return paint(palette(options).message, `(${s.unread} unread${who}${s.urgent ? ", urgent" : ""})`);
  }

  // Name and unread together: "Sylvie (2 unread from Ada, Bob)". options.colors: { name, message } or false.
  function text(sessionId, options) {
    return [name(sessionId, options), unread(sessionId, options)].filter(Boolean).join(" ");
  }

  // The person's status as last heard by this session: "available", "away · lunch" or "leave in 20m · dentist",
  // or "" when unknown. options.colors: { available, leaving, away } or false. options.now: the time in ms.
  function availability(sessionId, options) {
    const user = status(sessionId)?.user;
    if (!user) return "";
    const now = Number.isFinite(options?.now) ? options.now : Date.now();
    const colors = palette(options);
    const why = user.reason ? ` \u00b7 ${user.reason}` : "";
    if (user.state === "leaving" && user.leave_at !== null && user.leave_at > now) {
      const minutes = Math.ceil((user.leave_at - now) / 60000);
      const span = minutes >= 1440 ? `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`
        : minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
      return paint(colors.leaving, `leave in ${span}${why}`);
    }
    if (user.state === "available") return paint(colors.available, "available");
    return paint(colors.away, `away${why}`);
  }

  return { version: API_VERSION, status, name, unread, text, availability };
}
