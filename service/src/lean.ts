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
};

const EMPTY_LISTS = new Set(["from", "muted", "skipped", "told"]);
const INTERNAL = new Set(["seq", "now", "latest"]);
const KEEP_NULL = new Set(["link_ticket"]);

export interface LeanOptions {
  keep?: readonly string[];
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
      if (INTERNAL.has(key)) continue;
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
  return walk(value);
}

// A direct message's reply need not repeat who it went to; a reply or a group post still says where it landed.
export function leanSend(value: unknown, input: { to?: unknown }): unknown {
  if (!plain(value) || value.sent !== true) return value;
  const out = { ...value };
  const direct = typeof out.to === "string" && !out.to.startsWith("#");
  if (direct && Array.isArray(out.delivered) && out.delivered.length === 1 && out.delivered[0] === out.to) delete out.delivered;
  if (typeof input.to === "string" && input.to !== "") delete out.to;
  return out;
}
