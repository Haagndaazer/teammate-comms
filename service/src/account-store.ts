export const LIMITS = {
  agents: 200,
  messages: 20_000,
  unreadPerAgent: 1_000,
  bodyBytes: 32_768,
  sendsPerMinute: 60,
  inboxPage: 50,
  fieldChars: 200,
  readKeepMs: 7 * 86_400_000,
  unreadKeepMs: 90 * 86_400_000,
  sweepBatch: 500,
  wakeSenders: 3,
} as const;

export const RESERVED = ["comms-status", "comms-email", "compact-broker", "system", "user"];
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const KINDS = ["local", "cloud"] as const;
export const PRIORITIES = ["normal", "urgent"] as const;
export type Kind = (typeof KINDS)[number];
export type Priority = (typeof PRIORITIES)[number];

export const BAD_KEY =
  "that agent name and key do not match. If you restarted or lost your key, call the comms register tool with your own name again. If you did not, another session may have taken this name: tell your user instead of registering again";
export const NO_RECIPIENT = "there is no agent by that name in this account. Call roster to see who is registered";

type Row = Record<string, string | number | null>;

export interface Sql {
  exec(query: string, ...bindings: (string | number | null)[]): { toArray(): Row[] };
}

export type Refusal = { error: string };
export const refused = (value: unknown): value is Refusal =>
  typeof value === "object" && value !== null && typeof (value as Refusal).error === "string";

export interface Unread {
  unread: number;
  latest: number;
  urgent: boolean;
  from: string[];
}

export interface Message {
  id: string;
  seq: number;
  from: string;
  priority: Priority;
  message: string;
  at: number;
}

const MIGRATIONS: string[][] = [
  [
    `CREATE TABLE agents(
      name TEXT PRIMARY KEY COLLATE NOCASE, key_hash TEXT NOT NULL, instance TEXT NOT NULL,
      kind TEXT NOT NULL, project TEXT, status TEXT, created INTEGER NOT NULL, seen INTEGER NOT NULL)`,
    `CREATE TABLE messages(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, sender TEXT NOT NULL,
      recipient TEXT NOT NULL COLLATE NOCASE, priority TEXT NOT NULL, body TEXT NOT NULL,
      at INTEGER NOT NULL, read_at INTEGER)`,
    `CREATE INDEX messages_unread ON messages(recipient, seq) WHERE read_at IS NULL`,
    `CREATE INDEX messages_read ON messages(read_at) WHERE read_at IS NOT NULL`,
    `CREATE INDEX messages_at ON messages(at)`,
    `CREATE TABLE rates(agent TEXT NOT NULL COLLATE NOCASE, minute INTEGER NOT NULL, count INTEGER NOT NULL,
      PRIMARY KEY(agent, minute))`,
  ],
  [`ALTER TABLE agents ADD COLUMN linked INTEGER NOT NULL DEFAULT 0`],
];

function sameText(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return diff === 0;
}

// undefined keeps what is stored, an empty string clears it.
function field(value: unknown): string | null | undefined | Refusal {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > LIMITS.fieldChars) {
    return { error: `project and status must be text of at most ${LIMITS.fieldChars} characters` };
  }
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").trim() || null;
}

export class AccountStore {
  constructor(
    private sql: Sql,
    private transaction: <T>(run: () => T) => T,
    private now: () => number,
  ) {}

  private rows(query: string, ...bindings: (string | number | null)[]): Row[] {
    return this.sql.exec(query, ...bindings).toArray();
  }

  private count(query: string, ...bindings: (string | number | null)[]): number {
    return Number(this.rows(query, ...bindings)[0]?.n ?? 0);
  }

  private meta(key: string): number {
    return Number(this.rows("SELECT value FROM meta WHERE key = ?", key)[0]?.value ?? 0);
  }

  private setMeta(key: string, value: number): void {
    this.sql.exec("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, String(value));
  }

  total(): number {
    return this.meta("messages_total");
  }

  sweepAt(): number {
    return this.meta("sweep_at");
  }

  setSweepAt(when: number): void {
    this.setMeta("sweep_at", when);
  }

  empty(): boolean {
    return this.total() === 0 && this.count("SELECT COUNT(*) AS n FROM agents") === 0;
  }

  version(): number {
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    return Number(this.rows("SELECT value FROM meta WHERE key = 'schema_version'")[0]?.value ?? 0);
  }

  migrate(): number {
    let at = this.version();
    while (at < MIGRATIONS.length) {
      const next = at + 1;
      this.transaction(() => {
        for (const statement of MIGRATIONS[at]!) this.sql.exec(statement);
        this.sql.exec("INSERT INTO meta(key, value) VALUES('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", String(next));
      });
      at = next;
    }
    return at;
  }

  register(
    name: unknown,
    keyHash: string,
    instance: string,
    about: { kind?: unknown; project?: unknown; status?: unknown },
  ): { agent: string; replaced: boolean } | Refusal {
    if (typeof name !== "string" || !NAME_RE.test(name)) {
      return { error: "name must be 1 to 32 letters, digits, underscores or dashes, starting with a letter or digit" };
    }
    if (RESERVED.includes(name.toLowerCase())) return { error: `${name} is a reserved name. Choose another` };
    if (about.kind !== undefined && !KINDS.includes(about.kind as Kind)) return { error: "kind must be local or cloud" };
    const kind = (about.kind as string | undefined) ?? null;
    const project = field(about.project);
    if (refused(project)) return project;
    const status = field(about.status);
    if (refused(status)) return status;
    const now = this.now();
    return this.transaction(() => {
      const existing = this.rows("SELECT name FROM agents WHERE name = ?", name)[0];
      if (existing) {
        this.sql.exec(
          `UPDATE agents SET key_hash = ?, instance = ?, linked = 0, kind = COALESCE(?, kind),
            project = CASE WHEN ? THEN ? ELSE project END, status = CASE WHEN ? THEN ? ELSE status END, seen = ? WHERE name = ?`,
          keyHash, instance, kind, project === undefined ? 0 : 1, project ?? null, status === undefined ? 0 : 1, status ?? null, now, name,
        );
        return { agent: String(existing.name), replaced: true };
      }
      if (this.count("SELECT COUNT(*) AS n FROM agents") >= LIMITS.agents) {
        return { error: `this account already has ${LIMITS.agents} agents. Remove one that is no longer used` };
      }
      this.sql.exec(
        "INSERT INTO agents(name, key_hash, instance, kind, project, status, created, seen) VALUES(?, ?, ?, ?, ?, ?, ?, ?)",
        name, keyHash, instance, kind ?? "local", project ?? null, status ?? null, now, now,
      );
      return { agent: name, replaced: false };
    });
  }

  update(agent: string, about: { project?: unknown; status?: unknown }): { agent: string; project: string | null; status: string | null } | Refusal {
    const project = field(about.project);
    if (refused(project)) return project;
    const status = field(about.status);
    if (refused(status)) return status;
    if (project === undefined && status === undefined) return { error: "give a status, a project, or both" };
    this.sql.exec(
      "UPDATE agents SET project = CASE WHEN ? THEN ? ELSE project END, status = CASE WHEN ? THEN ? ELSE status END WHERE name = ?",
      project === undefined ? 0 : 1, project ?? null, status === undefined ? 0 : 1, status ?? null, agent,
    );
    const row = this.rows("SELECT name, project, status FROM agents WHERE name = ?", agent)[0]!;
    return {
      agent: String(row.name),
      project: row.project === null ? null : String(row.project),
      status: row.status === null ? null : String(row.status),
    };
  }

  // The agent's stored name and instance when the key matches, else null.
  check(name: unknown, keyHash: string): { agent: string; instance: string } | null {
    const row = typeof name === "string" && name.length <= 32
      ? this.rows("SELECT name, key_hash, instance FROM agents WHERE name = ?", name)[0]
      : undefined;
    const ok = sameText(keyHash, String(row?.key_hash ?? "0".repeat(64)));
    if (!row || !ok) return null;
    this.sql.exec("UPDATE agents SET seen = ? WHERE name = ?", this.now(), String(row.name));
    return { agent: String(row.name), instance: String(row.instance) };
  }

  instanceOf(name: string): string | null {
    const row = this.rows("SELECT instance FROM agents WHERE name = ?", name)[0];
    return row ? String(row.instance) : null;
  }

  markLinked(name: string, instance: string): void {
    this.sql.exec("UPDATE agents SET linked = 1 WHERE name = ? AND instance = ?", name, instance);
  }

  hasLinked(name: string): boolean {
    return Number(this.rows("SELECT linked FROM agents WHERE name = ?", name)[0]?.linked ?? 0) === 1;
  }

  roster(): { name: string; kind: string; project: string | null; status: string | null; last_seen: number }[] {
    return this.rows("SELECT name, kind, project, status, seen FROM agents ORDER BY name").map((r) => ({
      name: String(r.name),
      kind: String(r.kind),
      project: r.project === null ? null : String(r.project),
      status: r.status === null ? null : String(r.status),
      last_seen: Number(r.seen),
    }));
  }

  unread(agent: string): Unread {
    const row = this.rows(
      "SELECT COUNT(*) AS n, COALESCE(MAX(seq), 0) AS latest, COALESCE(MAX(priority = 'urgent'), 0) AS urgent FROM messages WHERE recipient = ? AND read_at IS NULL",
      agent,
    )[0]!;
    const from = Number(row.n) === 0 ? [] : this.rows(
      "SELECT sender FROM messages WHERE recipient = ? AND read_at IS NULL GROUP BY sender ORDER BY MAX(seq) DESC LIMIT ?",
      agent, LIMITS.wakeSenders,
    ).map((r) => String(r.sender));
    return { unread: Number(row.n), latest: Number(row.latest), urgent: Number(row.urgent) === 1, from };
  }

  send(sender: string, to: unknown, body: unknown, priority: unknown, id: string): { id: string; to: string } | Refusal {
    const level = priority === undefined ? "normal" : priority;
    if (!PRIORITIES.includes(level as Priority)) return { error: "priority must be normal or urgent" };
    if (typeof body !== "string" || !body.trim()) return { error: "message is required" };
    if (new TextEncoder().encode(body).length > LIMITS.bodyBytes) {
      return { error: `message is too long: at most ${LIMITS.bodyBytes} bytes. Nothing was sent` };
    }
    const now = this.now();
    const minute = Math.floor(now / 60_000);
    return this.transaction(() => {
      const recipient = typeof to === "string" && to.length <= 32
        ? this.rows("SELECT name FROM agents WHERE name = ?", to)[0]
        : undefined;
      if (!recipient) return { error: NO_RECIPIENT };
      const name = String(recipient.name);
      if (this.count("SELECT count AS n FROM rates WHERE agent = ? AND minute = ?", sender, minute) >= LIMITS.sendsPerMinute) {
        return { error: `too many messages: at most ${LIMITS.sendsPerMinute} a minute. Nothing was sent; wait a minute` };
      }
      if (this.unread(name).unread >= LIMITS.unreadPerAgent) {
        return { error: `${name} has ${LIMITS.unreadPerAgent} unread messages and cannot take more until it reads its inbox. Nothing was sent` };
      }
      if (this.total() >= LIMITS.messages) {
        return { error: "this account's message storage is full. Nothing was sent; old read messages clear within a week" };
      }
      this.sql.exec("INSERT INTO rates(agent, minute, count) VALUES(?, ?, 1) ON CONFLICT(agent, minute) DO UPDATE SET count = count + 1", sender, minute);
      this.sql.exec(
        "INSERT INTO messages(id, sender, recipient, priority, body, at) VALUES(?, ?, ?, ?, ?, ?)",
        id, sender, name, level as string, body, now,
      );
      this.setMeta("messages_total", this.total() + 1);
      return { id, to: name };
    });
  }

  inbox(agent: string, limit: unknown): { messages: Message[]; more: boolean; unread: number } | Refusal {
    const size = limit === undefined ? LIMITS.inboxPage : limit;
    if (!Number.isInteger(size) || (size as number) < 1 || (size as number) > LIMITS.inboxPage) {
      return { error: `limit must be a whole number from 1 to ${LIMITS.inboxPage}` };
    }
    const now = this.now();
    return this.transaction(() => {
      const rows = this.rows(
        "SELECT seq, id, sender, priority, body, at FROM messages WHERE recipient = ? AND read_at IS NULL ORDER BY seq LIMIT ?",
        agent, size as number,
      );
      if (rows.length) {
        this.sql.exec(
          "UPDATE messages SET read_at = ? WHERE recipient = ? AND read_at IS NULL AND seq <= ?",
          now, agent, Number(rows[rows.length - 1]!.seq),
        );
      }
      const left = this.unread(agent).unread;
      return {
        messages: rows.map((r) => ({
          id: String(r.id),
          seq: Number(r.seq),
          from: String(r.sender),
          priority: String(r.priority) as Priority,
          message: String(r.body),
          at: Number(r.at),
        })),
        more: left > 0,
        unread: left,
      };
    });
  }

  remove(name: unknown): { removed: string } | Refusal {
    return this.transaction(() => {
      const row = typeof name === "string" && name.length <= 32
        ? this.rows("SELECT name FROM agents WHERE name = ?", name)[0]
        : undefined;
      if (!row) return { error: NO_RECIPIENT };
      const agent = String(row.name);
      const gone = this.rows("DELETE FROM messages WHERE recipient = ? RETURNING seq", agent).length;
      this.setMeta("messages_total", Math.max(0, this.total() - gone));
      this.sql.exec("DELETE FROM rates WHERE agent = ?", agent);
      this.sql.exec("DELETE FROM agents WHERE name = ?", agent);
      return { removed: agent };
    });
  }

  // true when another batch is waiting.
  sweep(): boolean {
    const now = this.now();
    return this.transaction(() => {
      const read = this.rows(
        "DELETE FROM messages WHERE seq IN (SELECT seq FROM messages WHERE read_at IS NOT NULL AND read_at < ? LIMIT ?) RETURNING seq",
        now - LIMITS.readKeepMs, LIMITS.sweepBatch,
      ).length;
      const old = this.rows(
        "DELETE FROM messages WHERE seq IN (SELECT seq FROM messages WHERE at < ? LIMIT ?) RETURNING seq",
        now - LIMITS.unreadKeepMs, LIMITS.sweepBatch,
      ).length;
      this.setMeta("messages_total", Math.max(0, this.total() - read - old));
      this.sql.exec("DELETE FROM rates WHERE minute < ?", Math.floor(now / 60_000) - 5);
      return read >= LIMITS.sweepBatch || old >= LIMITS.sweepBatch;
    });
  }
}
