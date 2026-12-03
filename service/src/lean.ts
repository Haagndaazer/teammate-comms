// Every tool reply passes through here, so an agent never pays tokens for a field that says nothing.

const DEFAULTS: Record<string, readonly unknown[]> = {
  priority: ["normal"],
  kind: ["message", "local"],
  urgent: [false],
  more: [false],
  replaced: [false],
  deleted: [false],
  temporary: [false],
  quiet_unread: [0],
  unread: [0],
};

const EMPTY_LISTS = new Set(["from", "muted", "skipped", "told"]);
const INTERNAL = new Set(["seq", "now", "latest", "at", "reply_to", "updated"]);
const KEEP_NULL = new Set(["link_ticket"]);

export interface LeanOptions {
  keep?: readonly string[];
  // Top-level fields this reply is made of; every other top-level field is left out.
  only?: readonly string[];
  now?: number;
}

function plain(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function user(value: Record<string, unknown>): Record<string, unknown> {
  return value.state === "available" && (value.leave_at === null || value.leave_at === undefined) ? { state: "available" } : value;
}

export function lean(value: unknown, options: LeanOptions = {}): unknown {
  const keep = new Set(options.keep ?? []);
  const now = options.now ?? Date.now();
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (!plain(node)) return node;
    const out: Record<string, unknown> = {};
    for (const [key, raw] of Object.entries(node)) {
      if (keep.has(key)) {
        out[key] = raw;
        continue;
      }
      if (INTERNAL.has(key) || (key === "ref" && node.kind === "email")) continue;
      if (raw === undefined || (raw === null && !KEEP_NULL.has(key))) continue;
      if (DEFAULTS[key]?.includes(raw)) continue;
      if (EMPTY_LISTS.has(key) && Array.isArray(raw) && raw.length === 0) continue;
      if (key === "last_seen" && typeof raw === "number") {
        out.idle_min = Math.max(0, Math.round((now - raw) / 60_000));
        continue;
      }
      if (key === "reactions" && plain(raw) && Object.keys(raw).length === 0) continue;
      out[key] = key === "user" && plain(raw) ? walk(user(raw)) : walk(raw);
    }
    return out;
  };
  const made = walk(value);
  if (!options.only || !plain(made)) return made;
  return Object.fromEntries(options.only.filter((key) => key in made).map((key) => [key, made[key]]));
}
