import { LOCATION_CHARS, lastPart, normalLocation, tidyName } from "./location";
import { APPROVALS, APPROVAL_SENDER, CONFIRM, WAKE_SENDER, describeApproval, type CloudWakePayload, type ConfirmPayload } from "./approvals";
import { MAIL_KINDS, MAIL_PREFS, PREF_OF, type MailKind, type MailPref } from "./mails";
import { NEWS, newer } from "./news";
import { WEBHOOK, checkAddress, checkKey, type WakeBody } from "./webhook";

export const LIMITS = {
  agents: 200,
  tempAgents: 50,
  needsChars: 120,
  signIns: 100,
  signInKeepMs: 90 * 86_400_000,
  revokedSignInKeepMs: 400 * 86_400_000,
  signInMailsPerHour: 4,
  noticesQueued: 20,
  noticeKeepMs: 3 * 86_400_000,
  senderNoticesPerHour: 1,
  optionalNoticesPerDay: 12,
  noticeTries: 3,
  noticeRetryMs: 3_600_000,
  senderNoticeHoldMs: 90 * 86_400_000,
  troubleNoticeHoldMs: 86_400_000,
  scriptsPerHour: 600,
  operatorMailPerHour: 30,
  tempIdleMs: 6 * 3_600_000,
  tempEvictIdleMs: 30 * 60_000,
  messages: 20_000,
  posts: 20_000,
  unreadPerAgent: 1_000,
  bodyBytes: 32_768,
  sendsPerMinute: 60,
  groupPostsPerMinute: 10,
  reactionsPerMinute: 20,
  reactionNoticesUnread: 20,
  inboxPage: 10,
  historyPage: 50,
  fieldChars: 200,
  topicChars: 200,
  groups: 50,
  groupMembers: 50,
  groupPosts: 2_000,
  projects: 100,
  projectNameChars: 64,
  projectSummaryChars: 500,
  reasonChars: 60,
  behaviourChars: 500,
  statusChangesPerHour: 12,
  leaveAheadMs: 30 * 86_400_000,
  headsUpMs: 10 * 60_000,
  readKeepMs: 7 * 86_400_000,
  unreadKeepMs: 90 * 86_400_000,
  sweepBatch: 500,
  wakeSenders: 3,
} as const;

export const STATUS_SENDER = "comms-status";
export const SIGNIN_SENDER = "comms-signin";
export const RESERVED = [STATUS_SENDER, APPROVAL_SENDER, WAKE_SENDER, SIGNIN_SENDER, "comms-email", "compact-broker", "system", "user"];
export const FOREIGN =
  "this agent belongs to a different sign-in than the one this session uses. Call the comms register tool with your own name again; your user may have to approve it";
export const REMOVED_SIGNIN = "your user removed this sign-in on the dashboard. Tell them; they must connect this app again before you can use comms";
export const SIGNIN_ID = /^[0-9a-f]{32}$/;

export interface SignIn {
  id: string;
  kind: string;
  label: string | null;
  place: string | null;
  first_seen: number;
  last_seen: number;
  revoked: boolean;
  agents: string[];
}

const clip = (value: unknown, max = 80): string | null => {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[^\x20-\x7e\u00a0-\uffff]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
  return clean || null;
};
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
export const KINDS = ["local", "cloud"] as const;
export const PRIORITIES = ["normal", "urgent"] as const;
export const EMOJI = ["thumbsup", "rofl", "smile", "cry", "100", "fire"] as const;
export const DEFAULT_BEHAVIOUR = "work autonomously";
export type Kind = (typeof KINDS)[number];
export type Priority = (typeof PRIORITIES)[number];

export const BAD_KEY =
  "that agent name and key do not match. If you restarted or lost your key, call the comms register tool with your own name again. If you did not, another session may have taken this name: tell your user instead of registering again. A temporary registration, such as a named teammate's, ends after 6 hours without a call: register again with the same name and temporary set to true";
export const NO_RECIPIENT = "there is no agent by that name in this account. Call roster to see who is registered";
export const NO_MESSAGE = "there is no message with that id that you can see. Use an id from inbox, thread or group history";
export const NO_GROUP = "there is no group by that name. Call group with action list to see the groups";
const GROUP_ACTIONS = ["list", "create", "join", "leave", "add", "members", "history", "mute", "unmute", "delete"];
export const NOT_MEMBER = "you are not a member of that group. Call group with action join first";

type Row = Record<string, string | number | null>;
type Bind = string | number | null;

export interface Sql {
  exec(query: string, ...bindings: Bind[]): { toArray(): Row[] };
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

export interface Item {
  id: string;
  seq?: number;
  kind: string;
  from: string;
  group?: string;
  thread?: string;
  reply_to?: string;
  priority: Priority;
  message: string;
  user?: "confirmed" | "vouched";
  at: number;
  deleted?: true;
  reactions?: Record<string, string[]>;
  ref?: { message: string; emoji?: string };
}

export interface UserState {
  state: "available" | "away" | "leaving";
  leave_at: number | null;
  minutes_until: number | null;
  reason: string | null;
  behaviour: string;
  set_by: string | null;
  now: number;
}

interface StoredUser {
  away: boolean;
  leave_at: number | null;
  reason: string | null;
  behaviour: string;
  set_by: string | null;
  heads_up_sent: boolean;
  left_sent: boolean;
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
  [
    `CREATE TABLE posts(
      n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, sender TEXT NOT NULL,
      born INTEGER NOT NULL DEFAULT 0, grp TEXT COLLATE NOCASE, thread TEXT, reply_to TEXT, ref TEXT, emoji TEXT,
      priority TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE deliveries(
      seq INTEGER PRIMARY KEY AUTOINCREMENT, post INTEGER NOT NULL, recipient TEXT NOT NULL COLLATE NOCASE,
      quiet INTEGER NOT NULL DEFAULT 0, urgent INTEGER NOT NULL DEFAULT 0, read_at INTEGER)`,
    `INSERT INTO posts(n, id, kind, sender, priority, body, at) SELECT seq, id, 'message', sender, priority, body, at FROM messages`,
    `INSERT INTO deliveries(seq, post, recipient, urgent, read_at) SELECT seq, seq, recipient, priority = 'urgent', read_at FROM messages`,
    `INSERT INTO posts(id, kind, sender, priority, body, at) SELECT 'migration-mark', 'mark', 'system', 'normal', '', 0
      WHERE (SELECT COALESCE(MAX(seq), 0) FROM sqlite_sequence WHERE name = 'messages') > 0`,
    `UPDATE posts SET n = (SELECT seq FROM sqlite_sequence WHERE name = 'messages') + 1 WHERE id = 'migration-mark'`,
    `INSERT INTO deliveries(seq, post, recipient, read_at)
      SELECT n, n, 'system', 0 FROM posts WHERE id = 'migration-mark'`,
    `DELETE FROM deliveries WHERE post IN (SELECT n FROM posts WHERE id = 'migration-mark')`,
    `DELETE FROM posts WHERE id = 'migration-mark'`,
    `DROP TABLE messages`,
    `CREATE INDEX deliveries_wake ON deliveries(recipient, seq) WHERE read_at IS NULL AND quiet = 0`,
    `CREATE INDEX deliveries_unread ON deliveries(recipient, seq) WHERE read_at IS NULL`,
    `CREATE INDEX deliveries_read ON deliveries(read_at) WHERE read_at IS NOT NULL`,
    `CREATE INDEX deliveries_post ON deliveries(post)`,
    `CREATE INDEX posts_at ON posts(at)`,
    `CREATE INDEX posts_group ON posts(grp, n) WHERE grp IS NOT NULL`,
    `CREATE INDEX posts_thread ON posts(thread, n) WHERE thread IS NOT NULL`,
    `CREATE INDEX posts_other ON posts(kind, n) WHERE kind != 'message'`,
    `CREATE INDEX posts_ref ON posts(ref) WHERE ref IS NOT NULL`,
    `CREATE TABLE groups(
      name TEXT PRIMARY KEY COLLATE NOCASE, creator TEXT, born INTEGER NOT NULL DEFAULT 0, topic TEXT, created INTEGER NOT NULL)`,
    `CREATE TABLE members(
      grp TEXT NOT NULL COLLATE NOCASE, agent TEXT NOT NULL COLLATE NOCASE, muted INTEGER NOT NULL DEFAULT 0,
      joined INTEGER NOT NULL, PRIMARY KEY(grp, agent))`,
    `CREATE INDEX members_agent ON members(agent)`,
    `CREATE TABLE reactions(
      post INTEGER NOT NULL, agent TEXT NOT NULL COLLATE NOCASE, emoji TEXT NOT NULL, at INTEGER NOT NULL,
      active INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(post, agent, emoji))`,
    `CREATE TABLE projects(name TEXT PRIMARY KEY COLLATE NOCASE, summary TEXT, updated INTEGER NOT NULL)`,
    `ALTER TABLE agents ADD COLUMN news TEXT`,
    `INSERT INTO meta(key, value) SELECT 'messages_total', COUNT(*) FROM deliveries WHERE 1 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    `INSERT INTO meta(key, value) SELECT 'posts_total', COUNT(*) FROM posts WHERE 1 ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ],
  [
    `CREATE TABLE approvals(
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL, requested_by TEXT NOT NULL,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, state TEXT NOT NULL, decided INTEGER)`,
    `CREATE TABLE wakes(
      agent TEXT PRIMARY KEY COLLATE NOCASE, born INTEGER NOT NULL, address TEXT NOT NULL, host TEXT NOT NULL,
      secret TEXT NOT NULL, token TEXT NOT NULL, verified INTEGER NOT NULL DEFAULT 0, off INTEGER NOT NULL DEFAULT 0,
      last_at INTEGER, last_ok INTEGER, sent_latest INTEGER NOT NULL DEFAULT 0, fails INTEGER NOT NULL DEFAULT 0,
      due_at INTEGER NOT NULL DEFAULT 0, event TEXT, tries INTEGER NOT NULL DEFAULT 0,
      day INTEGER NOT NULL DEFAULT 0, day_count INTEGER NOT NULL DEFAULT 0)`,
  ],
  [
    `CREATE TABLE addresses(
      address TEXT PRIMARY KEY, agent TEXT NOT NULL COLLATE NOCASE, born INTEGER NOT NULL, settings TEXT NOT NULL,
      counts TEXT NOT NULL DEFAULT '{}', created INTEGER NOT NULL)`,
    `CREATE TABLE emails(
      id TEXT PRIMARY KEY, address TEXT NOT NULL, post INTEGER NOT NULL, listed INTEGER NOT NULL, trusted INTEGER NOT NULL,
      meta TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, fetch_ok INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL)`,
    `CREATE INDEX emails_address ON emails(address, at)`,
    `CREATE INDEX emails_post ON emails(post)`,
    `CREATE TABLE blobs(owner TEXT NOT NULL, n INTEGER NOT NULL, piece INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(owner, n, piece))`,
    `CREATE TABLE email_hits(address TEXT NOT NULL, listed INTEGER NOT NULL, who TEXT NOT NULL, at INTEGER NOT NULL)`,
    `CREATE INDEX email_hits_at ON email_hits(address, at)`,
    `CREATE TABLE email_seen(hash TEXT PRIMARY KEY, at INTEGER NOT NULL)`,
    `CREATE TABLE uploads(
      id TEXT PRIMARY KEY, ticket TEXT UNIQUE NOT NULL, address TEXT NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL,
      sha256 TEXT NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL)`,
    `CREATE TABLE downloads(ticket TEXT PRIMARY KEY, email TEXT NOT NULL, n INTEGER NOT NULL, expires INTEGER NOT NULL)`,
    `CREATE TABLE sends(address TEXT NOT NULL, at INTEGER NOT NULL)`,
    `CREATE INDEX sends_at ON sends(address, at)`,
    `CREATE TABLE send_requests(key TEXT PRIMARY KEY, print TEXT NOT NULL, result TEXT, at INTEGER NOT NULL)`,
  ],
  [`ALTER TABLE agents ADD COLUMN temp INTEGER NOT NULL DEFAULT 0`],
  [`ALTER TABLE agents ADD COLUMN needs TEXT`],
  [
    `CREATE TABLE signins(id TEXT PRIMARY KEY, kind TEXT NOT NULL, client TEXT, label TEXT, place TEXT,
      first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)`,
    `ALTER TABLE agents ADD COLUMN signin TEXT`,
  ],
  [`ALTER TABLE sends ADD COLUMN inside INTEGER NOT NULL DEFAULT 0`],
  [`ALTER TABLE wakes ADD COLUMN bearer INTEGER NOT NULL DEFAULT 0`],
  [
    `CREATE TABLE notices(id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0)`,
    `CREATE TABLE notice_holds(key TEXT PRIMARY KEY, until INTEGER NOT NULL)`,
  ],
  [
    `ALTER TABLE projects ADD COLUMN location TEXT`,
    `CREATE UNIQUE INDEX projects_location ON projects(location COLLATE NOCASE) WHERE location IS NOT NULL`,
    `ALTER TABLE agents ADD COLUMN placed INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE projects ADD COLUMN auto INTEGER NOT NULL DEFAULT 0`,
    `INSERT OR IGNORE INTO projects(name, summary, updated, auto) SELECT DISTINCT substr(project, 1, 64), NULL, 0, 1 FROM agents WHERE project IS NOT NULL`,
    `UPDATE agents SET project = (SELECT name FROM projects WHERE name = substr(agents.project, 1, 64)) WHERE project IS NOT NULL`,
  ],
  [`ALTER TABLE agents ADD COLUMN read_seq INTEGER NOT NULL DEFAULT 0`],
  [
    `ALTER TABLE posts ADD COLUMN user INTEGER NOT NULL DEFAULT 0`,
    `CREATE TABLE vouches(sender TEXT NOT NULL COLLATE NOCASE, sender_born INTEGER NOT NULL, sender_signin TEXT,
      recipient TEXT NOT NULL COLLATE NOCASE, recipient_born INTEGER NOT NULL, recipient_signin TEXT,
      until INTEGER NOT NULL, PRIMARY KEY(sender, recipient))`,
  ],
];

function sameText(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % (b.length || 1));
  return diff === 0;
}

// Control, format, bidirectional and zero-width characters become spaces, so text cannot mislead when shown.
const clean = (value: string) => value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu, " ").replace(/ {2,}/g, " ").trim();

// undefined keeps what is stored, an empty string clears it.
function field(value: unknown, max: number = LIMITS.fieldChars, what = "project and status"): string | null | undefined | Refusal {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (typeof value !== "string" || value.length > max) {
    return { error: `${what} must be text of at most ${max} characters` };
  }
  return clean(value) || null;
}

const text = (value: Row[string] | undefined): string | null => (value === null || value === undefined ? null : String(value));
// Without the characters that reorder or hide text on screen.
const plain = (value: string): string => value.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, "");

export class AccountStore {
  // When true, an agent may be used, taken over or removed only from the sign-in it belongs to.
  strict = false;

  constructor(
    private sql: Sql,
    private transaction: <T>(run: () => T) => T,
    private now: () => number,
  ) {}

  private rows(query: string, ...bindings: Bind[]): Row[] {
    return this.sql.exec(query, ...bindings).toArray();
  }

  private count(query: string, ...bindings: Bind[]): number {
    return Number(this.rows(query, ...bindings)[0]?.n ?? 0);
  }

  private meta(key: string): number {
    return Number(this.rows("SELECT value FROM meta WHERE key = ?", key)[0]?.value ?? 0);
  }

  private setMeta(key: string, value: number | string): void {
    this.sql.exec("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, String(value));
  }

  // Set once the person no longer exists at the sign-in provider: the account stays empty for good.
  markGone(): void {
    this.setMeta("gone", this.now());
  }

  gone(): boolean {
    return this.meta("gone") > 0;
  }

  private bump(key: string, by: number): void {
    if (by) this.setMeta(key, Math.max(0, this.meta(key) + by));
  }

  total(): number {
    return this.meta("messages_total");
  }

  posts(): number {
    return this.meta("posts_total");
  }

  sweepAt(): number {
    return this.meta("sweep_at");
  }

  setSweepAt(when: number): void {
    this.setMeta("sweep_at", when);
  }

  private metaText(key: string): string | null {
    return text(this.rows("SELECT value FROM meta WHERE key = ?", key)[0]?.value);
  }

  // Which optional emails the person gets. All are on until turned off.
  mailPrefs(): Record<MailPref, boolean> {
    let saved: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(this.metaText("mail_prefs") ?? "{}") as unknown;
      if (parsed && typeof parsed === "object") saved = parsed as Record<string, unknown>;
    } catch {
      saved = {};
    }
    return Object.fromEntries(MAIL_PREFS.map((pref) => [pref, saved[pref] !== false])) as Record<MailPref, boolean>;
  }

  setMailPref(pref: unknown, on: unknown): Record<MailPref, boolean> | Refusal {
    const key = MAIL_PREFS.find((p) => p === pref);
    if (!key || typeof on !== "boolean") return { error: `key must be one of ${MAIL_PREFS.join(", ")}, and on must be true or false` };
    const next = { ...this.mailPrefs(), [key]: on };
    this.setMeta("mail_prefs", JSON.stringify(next));
    if (!on) for (const kind of MAIL_KINDS) if (PREF_OF[kind] === key) this.sql.exec("DELETE FROM notices WHERE kind = ?", kind);
    return next;
  }

  // Queues an email to the person. hold: no second one under the same key until it runs out.
  mailNotice(kind: MailKind, data: Record<string, unknown>, hold?: { key: string; ms: number; perHour?: number }): boolean {
    const pref = PREF_OF[kind];
    if (pref && !this.mailPrefs()[pref]) return false;
    const now = this.now();
    if (this.count("SELECT COUNT(*) AS n FROM notices") >= LIMITS.noticesQueued) return false;
    if (hold) {
      if (this.count("SELECT COUNT(*) AS n FROM notice_holds WHERE key = ? AND until > ?", hold.key, now)) return false;
      if (hold.perHour && !this.rate(`u|notice-${kind}`, Math.floor(now / 3_600_000), hold.perHour)) return false;
    }
    if (pref) {
      const day = Math.floor(now / 86_400_000);
      const [countedDay, counted] = (this.metaText("notice_day") ?? "").split(":").map(Number);
      const used = countedDay === day ? Number(counted) || 0 : 0;
      if (used >= LIMITS.optionalNoticesPerDay) return false;
      this.setMeta("notice_day", `${day}:${used + 1}`);
    }
    if (hold) {
      this.sql.exec("INSERT INTO notice_holds(key, until) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET until = excluded.until", hold.key, now + hold.ms);
    }
    this.sql.exec("INSERT INTO notices(kind, data, at) VALUES(?, ?, ?)", kind, JSON.stringify(data), now);
    return true;
  }

  pendingNotices(): { id: number; kind: MailKind; data: Record<string, unknown> }[] {
    this.sql.exec("DELETE FROM notices WHERE at < ?", this.now() - LIMITS.noticeKeepMs);
    return this.rows("SELECT id, kind, data FROM notices ORDER BY id").flatMap((row) => {
      const kind = MAIL_KINDS.find((k) => k === row.kind);
      try {
        return kind ? [{ id: Number(row.id), kind, data: JSON.parse(String(row.data)) as Record<string, unknown> }] : [];
      } catch {
        return [];
      }
    });
  }

  dropNotice(id: number): void {
    this.sql.exec("DELETE FROM notices WHERE id = ?", id);
  }

  dropNotices(): void {
    this.sql.exec("DELETE FROM notices");
  }

  // Counts a failed attempt. A notice that keeps failing is given up, so it cannot hold the others back.
  failNotice(id: number): void {
    this.sql.exec("UPDATE notices SET tries = tries + 1 WHERE id = ?", id);
    this.sql.exec("DELETE FROM notices WHERE id = ? AND tries >= ?", id, LIMITS.noticeTries);
  }

  // When the alarm should try the queued emails again, or 0.
  noticeDueAt(): number {
    return this.count("SELECT COUNT(*) AS n FROM notices") ? this.meta("notice_retry_at") : 0;
  }

  setNoticeRetry(on: boolean): void {
    this.setMeta("notice_retry_at", on ? this.now() + LIMITS.noticeRetryMs : 0);
  }

  // Queues one release email when versions came out since the last one. An account starts at the version current when first asked.
  releaseDue(): void {
    const latest = NEWS[NEWS.length - 1]?.version;
    if (!latest) return;
    const mailed = this.metaText("release_mailed");
    if (mailed !== null && !newer(latest, mailed)) return;
    this.setMeta("release_mailed", latest);
    if (mailed !== null) this.mailNotice("release", { after: mailed });
  }

  empty(): boolean {
    return this.total() === 0 && this.posts() === 0 && this.count("SELECT COUNT(*) AS n FROM agents") === 0;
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

  // A number no other registration in this account has had, so a name registered again is a different author.
  private nextBorn(): number {
    const born = Math.max(this.now(), this.meta("last_born") + 1);
    this.setMeta("last_born", born);
    return born;
  }

  who(name: unknown): { name: string; born: number; kind: string } | null {
    return this.agent(name);
  }

  postCap(): number {
    return LIMITS.posts;
  }

  storageFull(): boolean {
    return this.total() >= LIMITS.messages || this.posts() >= LIMITS.posts;
  }

  // One post from a service sender delivered to one agent; its number, or null when storage is full.
  systemPost(kind: string, sender: string, body: string, recipient: string, quiet: boolean, ref: string | null): number | null {
    if (this.storageFull()) return null;
    const n = this.insertPost({ id: crypto.randomUUID(), kind, sender, born: 0, ref, priority: "normal", body });
    this.deliver(n, recipient, quiet);
    return n;
  }

  dropSystemPosts(ns: number[]): void {
    for (let i = 0; i < ns.length; i += 50) this.dropPosts(ns.slice(i, i + 50));
  }

  private agent(name: unknown): { name: string; born: number; kind: string } | null {
    if (typeof name !== "string" || name.length > 32) return null;
    const row = this.rows("SELECT name, created, kind FROM agents WHERE name = ?", name)[0];
    return row ? { name: String(row.name), born: Number(row.created), kind: String(row.kind) } : null;
  }

  private rate(key: string, bucket: number, limit: number): boolean {
    if (this.count("SELECT count AS n FROM rates WHERE agent = ? AND minute = ?", key, bucket) >= limit) return false;
    this.sql.exec("INSERT INTO rates(agent, minute, count) VALUES(?, ?, 1) ON CONFLICT(agent, minute) DO UPDATE SET count = count + 1", key, bucket);
    return true;
  }

  register(
    name: unknown,
    keyHash: string,
    instance: string,
    about: { kind?: unknown; project?: unknown; location?: unknown; status?: unknown; temporary?: unknown },
    version = "",
    signin: string | null = null,
  ): { agent: string; replaced: boolean; news_from: string | null; temporary: boolean; evict?: string; first?: boolean } | (Refusal & { takeover?: { agent: string; born: number } }) {
    if (this.gone()) return { error: "this account was deleted" };
    if (typeof name !== "string" || !NAME_RE.test(name)) {
      return { error: "name must be 1 to 32 letters, digits, underscores or dashes, starting with a letter or digit" };
    }
    if (RESERVED.includes(name.toLowerCase())) return { error: `${name} is a reserved name. Choose another` };
    if (about.kind !== undefined && !KINDS.includes(about.kind as Kind)) return { error: "kind must be local or cloud" };
    if (about.temporary !== undefined && about.temporary !== null && typeof about.temporary !== "boolean") return { error: "temporary must be true or false" };
    const temporary = about.temporary === true;
    const kind = (about.kind as string | undefined) ?? null;
    const label = field(about.project);
    if (refused(label)) return label;
    const location = typeof about.location === "string" ? normalLocation(clean(about.location)) : null;
    const status = field(about.status);
    if (refused(status)) return status;
    const now = this.now();
    if (signin && this.signInRevoked(signin)) return { error: REMOVED_SIGNIN };
    return this.transaction(() => {
      const existing = this.rows("SELECT name, news, temp, signin, created, placed FROM agents WHERE name = ?", name)[0];
      if (existing) {
        if (temporary && Number(existing.temp) === 0) {
          return { error: `${String(existing.name)} is the name of a lasting agent. As a temporary agent, choose a different name` };
        }
        if (this.strict && signin && text(existing.signin) !== signin) {
          return {
            error: `${String(existing.name)} is already registered from a different sign-in, so this session may not take the name over.`,
            takeover: { agent: String(existing.name), born: Number(existing.created) },
          };
        }
        const project = Number(existing.placed) === 1 ? undefined : this.projectFor(label, location);
        this.sql.exec(
          `UPDATE agents SET key_hash = ?, instance = ?, linked = 0, needs = NULL, news = ?, temp = ${temporary ? 1 : 0}, kind = COALESCE(?, kind),
            project = CASE WHEN ? THEN ? ELSE project END, status = CASE WHEN ? THEN ? ELSE status END, seen = ?, signin = COALESCE(?, signin) WHERE name = ?`,
          keyHash, instance, version, kind, project === undefined ? 0 : 1, project ?? null, status === undefined ? 0 : 1, status ?? null, now, signin, name,
        );
        this.pruneProjects();
        return { agent: String(existing.name), replaced: true, news_from: text(existing.news) ?? "", temporary };
      }
      let evict: string | undefined;
      if (temporary && this.count("SELECT COUNT(*) AS n FROM agents WHERE temp = 1") >= LIMITS.tempAgents) {
        const idle = this.rows("SELECT name FROM agents WHERE temp = 1 AND seen < ? ORDER BY seen LIMIT 1", now - LIMITS.tempEvictIdleMs)[0];
        if (!idle) return { error: `this account already has ${LIMITS.tempAgents} temporary agents, all recently active. Try again later` };
        evict = String(idle.name);
      }
      if (!evict && this.count("SELECT COUNT(*) AS n FROM agents") >= LIMITS.agents) {
        return { error: `this account already has ${LIMITS.agents} agents. Remove one that is no longer used` };
      }
      const first = !temporary && this.count("SELECT COUNT(*) AS n FROM agents") === 0;
      const project = this.projectFor(label, location);
      this.sql.exec(
        "INSERT INTO agents(name, key_hash, instance, kind, project, status, created, seen, news, temp, signin) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        name, keyHash, instance, kind ?? "local", project ?? null, status ?? null, this.nextBorn(), now, version, temporary ? 1 : 0, signin,
      );
      return { agent: name, replaced: false, news_from: null, temporary, ...(evict ? { evict } : {}), ...(first ? { first } : {}) };
    });
  }

  // The project an agent belongs in, made if it is new. undefined keeps the one it has. A location decides before a name does.
  private projectFor(label: string | null | undefined, location: string | null): string | null | undefined {
    const room = () => this.count("SELECT COUNT(*) AS n FROM projects") < LIMITS.projects;
    const add = (name: string, at: string | null) => this.sql.exec("INSERT INTO projects(name, location, summary, updated, auto) VALUES(?, ?, NULL, ?, 1)", name, at, this.now());
    if (location) {
      const at = this.rows("SELECT name FROM projects WHERE location = ? COLLATE NOCASE", location)[0];
      if (at) return String(at.name);
      const base = (label ? tidyName(label, LIMITS.projectNameChars) : null) ?? tidyName(lastPart(location), LIMITS.projectNameChars) ?? "Project";
      const same = this.rows("SELECT name, location FROM projects WHERE name = ?", base)[0];
      if (same && same.location === null) {
        this.sql.exec("UPDATE projects SET location = ?, updated = ? WHERE name = ?", location, this.now(), String(same.name));
        return String(same.name);
      }
      if (!room()) return undefined;
      let name = base;
      for (let n = 2; this.count("SELECT COUNT(*) AS n FROM projects WHERE name = ?", name) > 0; n++) name = `${base.slice(0, LIMITS.projectNameChars - 4).trim()} ${n}`;
      add(name, location);
      return name;
    }
    if (label === undefined || label === null) return label;
    const existing = this.rows("SELECT name FROM projects WHERE name = ?", label.trim())[0];
    return existing ? String(existing.name) : undefined;
  }

  // Puts this registration in the project at a location, made if it is new, unless the person placed the agent. null when it is not that registration.
  locate(name: string, instance: string, location: string): { project: string | null; project_setup?: string } | null {
    return this.transaction(() => {
      const row = this.rows("SELECT name, project, placed FROM agents WHERE name = ? AND instance = ?", name, instance)[0];
      if (!row) return null;
      const at = normalLocation(clean(location));
      if (at && Number(row.placed) === 0) {
        const found = this.rows("SELECT name FROM projects WHERE location = ? COLLATE NOCASE", at)[0];
        const mine = row.project === null ? undefined : this.rows("SELECT name, location FROM projects WHERE name = ?", String(row.project))[0];
        const shared = mine ? this.count("SELECT COUNT(*) AS n FROM agents WHERE project = ? COLLATE NOCASE AND name != ?", String(mine.name), String(row.name)) > 0 : false;
        if (!found && mine && mine.location === null && !shared) {
          this.sql.exec("UPDATE projects SET location = ?, updated = ? WHERE name = ?", at, this.now(), String(mine.name));
        } else {
          const project = this.projectFor(undefined, at);
          if (project !== undefined) this.sql.exec("UPDATE agents SET project = ? WHERE name = ?", project, String(row.name));
          this.pruneProjects();
        }
      }
      const now = this.rows("SELECT project FROM agents WHERE name = ?", String(row.name))[0];
      return { project: text(now?.project), ...this.projectSetup(String(row.name)) };
    });
  }

  // What an agent should do straight after registering, beyond its project. Nothing when there is nothing.
  registerNext(agent: string): { next?: string } {
    const row = this.rows("SELECT status, temp FROM agents WHERE name = ?", agent)[0];
    if (!row) return {};
    const steps = [
      row.status === null && Number(row.temp) === 0 ? "Set a one-line status now with status. status and projects are functions of a code script when they are not listed as tools." : null,
      this.unread(agent).unread > 0 ? "You have unread mail: call inbox now." : null,
    ].filter(Boolean);
    return steps.length ? { next: steps.join(" ") } : {};
  }

  // What an agent still has to do about its project, said in the reply to register or status. Nothing when it is settled.
  projectSetup(agent: string): { project_setup?: string } {
    const row = this.rows("SELECT project, placed, temp FROM agents WHERE name = ?", agent)[0];
    if (!row || Number(row.temp) === 1) return {};
    if (row.project === null) {
      if (Number(row.placed) === 1) return {};
      if (this.count("SELECT COUNT(*) AS n FROM projects") >= LIMITS.projects) {
        return { project_setup: "You are in no project. Call projects (in a code script when it is not listed as a tool) with action list to see whether yours is set up, and join it with status if it is. This account has no room for another project: if yours is missing, tell your user." };
      }
      return { project_setup: "Do this now, without asking your user: you are in no project. First call projects (in a code script when it is not listed as a tool; so is status) with action list to see whether yours is already set up. If it is, join it: status with project set to its name. If it is not, create it: projects with action set, a name, a one-line summary, and location set to the repository address (or the folder path when the project is not under version control). Creating it puts you in it." };
    }
    const project = this.rows("SELECT name, summary FROM projects WHERE name = ?", String(row.project))[0];
    if (project && project.summary === null) {
      return { project_setup: `Do this now, without asking your user: your project ${String(project.name)} has no summary yet. Give it one: projects (in a code script when it is not listed as a tool) with action set, name ${String(project.name)} and a one-line summary.` };
    }
    return {};
  }

  // Projects made for an agent are dropped once no agent is in them, unless the person gave them a summary or kept them.
  private pruneProjects(): void {
    this.sql.exec("DELETE FROM projects WHERE auto = 1 AND summary IS NULL AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.project = projects.name COLLATE NOCASE)");
  }

  update(
    agent: string, about: { project?: unknown; status?: unknown; needs_user?: unknown },
  ): { agent: string; project: string | null; status: string | null; needs_user: string | null; needs_changed: boolean; user?: string; project_setup?: string } | Refusal {
    const label = field(about.project);
    if (refused(label)) return label;
    const status = field(about.status);
    if (refused(status)) return status;
    const needs = field(about.needs_user, LIMITS.needsChars, "needs_user");
    if (refused(needs)) return needs;
    if (label === undefined && status === undefined && needs === undefined) return { error: "give a status, a project, needs_user, or several" };
    const mine = this.rows("SELECT needs, temp, placed FROM agents WHERE name = ?", agent)[0];
    if (!mine) return { error: BAD_KEY };
    if (needs && Number(mine.temp) === 1) {
      return { error: "a temporary agent cannot mark itself as waiting on the user. Tell the agent that started you what you need, and it can set needs_user" };
    }
    const project = Number(mine.placed) === 1 ? undefined : this.projectFor(label, null);
    const before = text(mine?.needs);
    this.sql.exec(
      `UPDATE agents SET project = CASE WHEN ? THEN ? ELSE project END, status = CASE WHEN ? THEN ? ELSE status END,
        needs = CASE WHEN ? THEN ? ELSE needs END WHERE name = ?`,
      project === undefined ? 0 : 1, project ?? null, status === undefined ? 0 : 1, status ?? null, needs === undefined ? 0 : 1, needs ?? null, agent,
    );
    if (project !== undefined) this.pruneProjects();
    const row = this.rows("SELECT name, project, status, needs FROM agents WHERE name = ?", agent)[0];
    if (!row) return { error: BAD_KEY };
    const now = text(row.needs);
    if (before !== null && now === null) this.dropStatusNotices(String(row.name));
    const user = this.user();
    const state = user.state;
    const away = state === "away" ? `User is away: ${user.behaviour}` : `User leaves in ${user.minutes_until} min: ask now for what you need. After that: ${user.behaviour}`;
    return {
      agent: String(row.name), project: text(row.project), status: text(row.status), needs_user: now, needs_changed: now !== before,
      ...(needs && state !== "available" ? { user: away } : {}),
      ...(label && project === undefined && Number(mine.placed) === 0
        ? { project_setup: `There is no project named ${label}, so your project did not change. Call projects with action list to see the ones that are set up.` }
        : label ? this.projectSetup(String(row.name)) : {}),
    };
  }

  needsOf(name: string): string | null {
    return text(this.rows("SELECT needs FROM agents WHERE name = ?", name)[0]?.needs);
  }

  // The user answered in that session: its plugin clears the flag. True when there was one.
  clearNeeds(name: string, instance: string): boolean {
    return this.transaction(() => {
      const cleared = this.rows("UPDATE agents SET needs = NULL WHERE name = ? AND instance = ? AND needs IS NOT NULL RETURNING name", name, instance).length > 0;
      if (cleared) this.dropStatusNotices(name);
      return cleared;
    });
  }

  // An agent that is no longer waiting has no use for an unread notice about its user.
  private dropStatusNotices(name: string): void {
    const gone = this.rows(
      "DELETE FROM deliveries WHERE recipient = ? AND read_at IS NULL AND post IN (SELECT n FROM posts WHERE kind = 'notice') RETURNING seq", name,
    ).length;
    this.bump("messages_total", -gone);
  }

  // The agent's stored name and instance when the key matches, else null.
  check(name: unknown, keyHash: string, signin: string | null = null): { agent: string; instance: string } | Refusal | null {
    const row = typeof name === "string" && name.length <= 32
      ? this.rows("SELECT name, key_hash, instance, signin, kind FROM agents WHERE name = ?", name)[0]
      : undefined;
    const ok = sameText(keyHash, String(row?.key_hash ?? "0".repeat(64)));
    // A hosted agent starts each run with no memory of its key: its own sign-in is its proof.
    const hosted = Boolean(row) && String(row!.kind) === "cloud" && signin !== null && text(row!.signin) === signin;
    if (!row || (!ok && !hosted)) return null;
    if (signin) {
      if (this.signInRevoked(signin)) return { error: REMOVED_SIGNIN };
      const held = text(row.signin);
      if (held === null) this.sql.exec("UPDATE agents SET signin = ? WHERE name = ?", signin, String(row.name));
      else if (held !== signin && this.strict) return { error: FOREIGN };
    }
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

  // A session's listener connecting or closing counts as a sign of life, like a call.
  touch(name: string, instance: string): void {
    this.sql.exec("UPDATE agents SET seen = ? WHERE name = ? AND instance = ?", this.now(), name, instance);
  }

  activeSince(name: string, ms: number): boolean {
    return Number(this.rows("SELECT seen FROM agents WHERE name = ?", name)[0]?.seen ?? 0) >= this.now() - ms;
  }

  wakeReady(name: string): boolean {
    return this.rows("SELECT agent FROM wakes WHERE agent = ? AND verified = 1 AND off = 0", name).length > 0;
  }

  hasLinked(name: string): boolean {
    return Number(this.rows("SELECT linked FROM agents WHERE name = ?", name)[0]?.linked ?? 0) === 1;
  }

  names(): string[] {
    return this.rows("SELECT name FROM agents ORDER BY name").map((r) => String(r.name));
  }

  roster(): { name: string; kind: string; project: string | null; status: string | null; last_seen: number; temporary?: true; needs_user?: string }[] {
    return this.rows("SELECT name, kind, project, status, seen, temp, needs FROM agents ORDER BY name").map((r) => ({
      ...(r.needs === null ? {} : { needs_user: String(r.needs) }),
      name: String(r.name),
      kind: String(r.kind),
      project: text(r.project),
      status: text(r.status),
      last_seen: Number(r.seen),
      ...(Number(r.temp) === 1 ? { temporary: true as const } : {}),
    }));
  }

  // The temporary agent this link ticket belongs to, when it is still that registration.
  tempFor(name: string, instance: string): string | null {
    const row = this.rows("SELECT name FROM agents WHERE name = ? AND instance = ? AND temp = 1", name, instance)[0];
    return row ? String(row.name) : null;
  }

  // Temporary agents that have made no call for the idle limit.
  idleTemps(): string[] {
    return this.rows("SELECT name FROM agents WHERE temp = 1 AND seen < ?", this.now() - LIMITS.tempIdleMs).map((r) => String(r.name));
  }

  // When the alarm should next look for idle temporary agents, or 0 when there are none.
  tempDueAt(): number {
    const row = this.rows("SELECT MIN(seen) AS seen FROM agents WHERE temp = 1")[0];
    return row && row.seen !== null ? Number(row.seen) + LIMITS.tempIdleMs + 1 : 0;
  }

  // What should wake the agent: unread deliveries that are not quiet.
  unread(agent: string): Unread {
    const row = this.rows(
      `SELECT COUNT(*) AS n, COALESCE(MAX(seq), 0) AS latest, COALESCE(MAX(urgent), 0) AS urgent
        FROM deliveries WHERE recipient = ? AND read_at IS NULL AND quiet = 0`,
      agent,
    )[0]!;
    const from = Number(row.n) === 0 ? [] : this.rows(
      `SELECT CASE WHEN p.grp IS NULL THEN p.sender ELSE '#' || p.grp END AS who
        FROM deliveries d JOIN posts p ON p.n = d.post WHERE d.recipient = ? AND d.read_at IS NULL AND d.quiet = 0
        GROUP BY who ORDER BY MAX(d.seq) DESC LIMIT ?`,
      agent, LIMITS.wakeSenders,
    ).map((r) => String(r.who));
    return { unread: Number(row.n), latest: Number(row.latest), urgent: Number(row.urgent) === 1, from };
  }

  // How far the agent has read its waking mail: the plugin holds back a second wake until the first is answered.
  readMark(agent: string): number {
    return this.count("SELECT COALESCE(MAX(read_seq), 0) AS n FROM agents WHERE name = ?", agent);
  }

  unreadAll(agent: string): number {
    return this.count("SELECT COUNT(*) AS n FROM deliveries WHERE recipient = ? AND read_at IS NULL", agent);
  }

  private post(id: unknown): Row | null {
    if (typeof id !== "string" || id.length > 64) return null;
    return this.rows("SELECT * FROM posts WHERE id = ?", id)[0] ?? null;
  }

  private member(group: string, agent: string): Row | null {
    return this.rows("SELECT grp, muted FROM members WHERE grp = ? AND agent = ?", group, agent)[0] ?? null;
  }

  private sees(who: { name: string; born: number }, post: Row): boolean {
    if (post.grp !== null) return this.member(String(post.grp), who.name) !== null;
    if (String(post.sender).toLowerCase() === who.name.toLowerCase() && Number(post.born) === who.born) return true;
    return this.count("SELECT COUNT(*) AS n FROM deliveries WHERE post = ? AND recipient = ?", Number(post.n), who.name) > 0;
  }

  // A message the agent can see and act on, or null. One answer for unknown, hidden and wrong-kind ids.
  private visible(who: { name: string; born: number }, id: unknown, live = true): Row | null {
    const post = this.post(id);
    if (!post || String(post.kind) !== "message" || !this.sees(who, post)) return null;
    if (live && Number(post.deleted) === 1) return null;
    return post;
  }

  private insertPost(p: {
    id: string; kind: string; sender: string; born: number; group?: string | null; thread?: string | null;
    replyTo?: string | null; ref?: string | null; emoji?: string | null; priority: string; body: string;
  }): number {
    const row = this.rows(
      `INSERT INTO posts(id, kind, sender, born, grp, thread, reply_to, ref, emoji, priority, body, at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING n`,
      p.id, p.kind, p.sender, p.born, p.group ?? null, p.thread ?? null, p.replyTo ?? null, p.ref ?? null, p.emoji ?? null,
      p.priority, p.body, this.now(),
    )[0]!;
    this.bump("posts_total", 1);
    return Number(row.n);
  }

  private deliver(post: number, recipient: string, quiet: boolean, urgent = false): void {
    this.sql.exec("INSERT INTO deliveries(post, recipient, quiet, urgent) VALUES(?, ?, ?, ?)", post, recipient, quiet ? 1 : 0, urgent ? 1 : 0);
    this.bump("messages_total", 1);
  }

  // Removes posts with everything that hangs on them. At most 50 at a time.
  private dropPosts(ns: number[]): void {
    if (!ns.length) return;
    const marks = ns.map(() => "?").join(",");
    const deliveries = this.rows(`DELETE FROM deliveries WHERE post IN (${marks}) RETURNING seq`, ...ns).length;
    this.sql.exec(`DELETE FROM reactions WHERE post IN (${marks})`, ...ns);
    const posts = this.rows(`DELETE FROM posts WHERE n IN (${marks}) RETURNING n`, ...ns).length;
    this.bump("messages_total", -deliveries);
    this.bump("posts_total", -posts);
  }

  // A group keeps its newest posts; the oldest make room.
  private trimGroup(group: string): void {
    const over = this.count("SELECT COUNT(*) AS n FROM posts WHERE grp = ?", group) - LIMITS.groupPosts + 1;
    if (over <= 0) return;
    this.dropPosts(this.rows("SELECT n FROM posts WHERE grp = ? ORDER BY n LIMIT ?", group, Math.min(over, 50)).map((r) => Number(r.n)));
  }

  send(
    sender: string, to: unknown, body: unknown, priority: unknown, id: string, replyTo?: unknown,
  ): { id: string; to: string; thread?: string; delivered: string[]; skipped?: string[] } | Refusal {
    const level = priority === undefined || priority === null ? "normal" : priority;
    if (!PRIORITIES.includes(level as Priority)) return { error: "priority must be normal or urgent" };
    if (typeof body !== "string" || !body.trim()) return { error: "message is required" };
    if (new TextEncoder().encode(body).length > LIMITS.bodyBytes) {
      return { error: `message is too long: at most ${LIMITS.bodyBytes} bytes. Nothing was sent` };
    }
    const minute = Math.floor(this.now() / 60_000);
    return this.transaction(() => {
      const who = this.agent(sender);
      if (!who) return { error: BAD_KEY };
      let group: string | null = null;
      let target: string | null = null;
      let thread: string | null = null;
      let parent: string | null = null;
      if (replyTo !== undefined && replyTo !== null) {
        const root = this.visible(who, replyTo);
        if (!root) return { error: NO_MESSAGE };
        parent = String(root.id);
        thread = text(root.thread) ?? parent;
        if (root.grp !== null) group = String(root.grp);
        else if (String(root.sender).toLowerCase() !== who.name.toLowerCase()) {
          const author = this.agent(String(root.sender));
          if (!author || author.born !== Number(root.born)) return { error: "that message has no one left to reply to. Send a new message instead" };
          target = author.name;
        }
        else {
          const other = this.rows("SELECT recipient FROM deliveries WHERE post = ? LIMIT 1", Number(root.n))[0];
          target = other ? String(other.recipient) : null;
          if (!target) return { error: "that message has no one left to reply to. Send a new message instead" };
        }
        if (to !== undefined && to !== null) {
          const given = typeof to === "string" ? to : "";
          const expected = group ? `#${group}` : target!;
          if (given.toLowerCase() !== expected.toLowerCase()) {
            return { error: `a reply goes where the message it answers went (${expected}). Leave "to" out, or send a new message without reply_to` };
          }
        }
      } else if (typeof to === "string" && to.startsWith("#")) {
        group = to.slice(1);
      } else {
        if (typeof to !== "string" || !to.trim()) return { error: 'give "to" (an agent name from roster, or "#group"), or reply_to with a message id' };
        target = to;
      }

      if (group !== null) {
        const row = group.length <= 32 ? this.rows("SELECT name FROM groups WHERE name = ?", group)[0] : undefined;
        if (!row) return { error: NO_GROUP };
        group = String(row.name);
        if (!this.member(group, who.name)) return { error: NOT_MEMBER };
        const others = this.rows(
          "SELECT m.agent, m.muted FROM members m JOIN agents a ON a.name = m.agent WHERE m.grp = ? AND m.agent != ? ORDER BY m.agent",
          group, who.name,
        );
        this.trimGroup(group);
        if (this.posts() >= LIMITS.posts || this.total() + others.length > LIMITS.messages) {
          return { error: "this account's message storage is full. Nothing was sent; read direct messages clear within a week and group posts after 90 days" };
        }
        if (!this.rate(`g|${who.name}`, minute, LIMITS.groupPostsPerMinute)) {
          return { error: `too many group posts: at most ${LIMITS.groupPostsPerMinute} a minute. Nothing was sent; wait a minute` };
        }
        const n = this.insertPost({ id, kind: "message", sender: who.name, born: who.born, group, thread, replyTo: parent, priority: level as string, body });
        const delivered: string[] = [];
        const skipped: string[] = [];
        for (const m of others) {
          const name = String(m.agent);
          const quiet = Number(m.muted) === 1 && level !== "urgent";
          if ((quiet ? this.unreadAll(name) : this.unread(name).unread) >= LIMITS.unreadPerAgent) skipped.push(name);
          else {
            this.deliver(n, name, quiet, level === "urgent");
            delivered.push(name);
          }
        }
        return { id, to: `#${group}`, ...(thread ? { thread } : {}), delivered, ...(skipped.length ? { skipped } : {}) };
      }

      const recipient = this.agent(target);
      if (!recipient) return { error: NO_RECIPIENT };
      if (this.unread(recipient.name).unread >= LIMITS.unreadPerAgent) {
        return { error: `${recipient.name} has ${LIMITS.unreadPerAgent} unread messages and cannot take more until it reads its inbox. Nothing was sent` };
      }
      if (this.total() >= LIMITS.messages || this.posts() >= LIMITS.posts) {
        return { error: "this account's message storage is full. Nothing was sent; read direct messages clear within a week and group posts after 90 days" };
      }
      if (!this.rate(who.name, minute, LIMITS.sendsPerMinute)) {
        return { error: `too many messages: at most ${LIMITS.sendsPerMinute} a minute. Nothing was sent; wait a minute` };
      }
      const n = this.insertPost({ id, kind: "message", sender: who.name, born: who.born, thread, replyTo: parent, priority: level as string, body });
      this.deliver(n, recipient.name, false, level === "urgent");
      if (this.vouchFor(who.name, recipient.name)) this.sql.exec("UPDATE posts SET user = 2 WHERE n = ?", n);
      return { id, to: recipient.name, ...(thread ? { thread } : {}), delivered: [recipient.name] };
    });
  }

  private reactionsOf(posts: number[]): Map<number, Record<string, string[]>> {
    const out = new Map<number, Record<string, string[]>>();
    if (!posts.length) return out;
    const marks = posts.map(() => "?").join(",");
    for (const r of this.rows(`SELECT post, agent, emoji FROM reactions WHERE active = 1 AND post IN (${marks}) ORDER BY at`, ...posts)) {
      const entry = out.get(Number(r.post)) ?? {};
      (entry[String(r.emoji)] ??= []).push(String(r.agent));
      out.set(Number(r.post), entry);
    }
    return out;
  }

  private items(rows: Row[]): Item[] {
    const reactions = this.reactionsOf(rows.filter((r) => String(r.kind) === "message").map((r) => Number(r.n)));
    return rows.map((r) => {
      const gone = Number(r.deleted) === 1;
      const marks = reactions.get(Number(r.n));
      const item: Item = {
        id: String(r.id),
        ...(r.seq === undefined || r.seq === null ? {} : { seq: Number(r.seq) }),
        kind: String(r.kind),
        from: String(r.sender),
        ...(r.grp === null ? {} : { group: String(r.grp) }),
        ...(r.thread === null ? {} : { thread: String(r.thread) }),
        ...(r.reply_to === null ? {} : { reply_to: String(r.reply_to) }),
        priority: String(r.priority) as Priority,
        message: gone ? "" : String(r.body),
        ...(gone || !Number(r.user) ? {} : { user: Number(r.user) === 1 ? "confirmed" as const : "vouched" as const }),
        at: Number(r.at),
        ...(gone ? { deleted: true as const } : {}),
        ...(marks ? { reactions: marks } : {}),
        ...(r.ref === null ? {} : { ref: { message: String(r.ref), ...(r.emoji === null ? {} : { emoji: String(r.emoji) }) } }),
      };
      return item;
    });
  }

  inbox(agent: string, limit: unknown, reread: unknown = false): { messages: Item[]; more: boolean; unread: number; quiet_unread: number; marked?: { at: number; seqs: number[] } } | Refusal {
    const size = limit === undefined || limit === null ? LIMITS.inboxPage : limit;
    if (!Number.isInteger(size) || (size as number) < 1 || (size as number) > LIMITS.inboxPage) {
      return { error: `limit must be a whole number from 1 to ${LIMITS.inboxPage}` };
    }
    if (reread !== undefined && reread !== null && typeof reread !== "boolean") return { error: "reread must be true or false" };
    const now = this.now();
    return this.transaction(() => {
      if (reread === true) {
        const rows = this.rows(
          `SELECT d.seq, p.* FROM deliveries d JOIN posts p ON p.n = d.post
            WHERE d.recipient = ? AND d.read_at IS NOT NULL ORDER BY d.read_at DESC, d.seq DESC LIMIT ?`,
          agent, size as number,
        );
        const loud = this.unread(agent).unread;
        const all = this.unreadAll(agent);
        return { messages: this.items(rows), more: false, unread: loud, quiet_unread: all - loud };
      }
      const rows = this.rows(
        `SELECT d.seq, d.quiet AS hushed, p.* FROM deliveries d JOIN posts p ON p.n = d.post
          WHERE d.recipient = ? AND d.read_at IS NULL ORDER BY d.quiet, d.seq LIMIT ?`,
        agent, size as number,
      );
      for (const r of rows) this.sql.exec("UPDATE deliveries SET read_at = ? WHERE seq = ?", now, Number(r.seq));
      const loud = this.unread(agent).unread;
      const reached = loud === 0
        ? this.count("SELECT COALESCE(MAX(seq), 0) AS n FROM deliveries")
        : Math.max(0, ...rows.filter((r) => Number(r.hushed) === 0).map((r) => Number(r.seq)));
      if (reached > 0) this.sql.exec("UPDATE agents SET read_seq = MAX(read_seq, ?) WHERE name = ?", reached, agent);
      const all = this.unreadAll(agent);
      return { messages: this.items(rows), more: all > 0, unread: loud, quiet_unread: all - loud, marked: { at: now, seqs: rows.map((r) => Number(r.seq)) } };
    });
  }

  unreadAgain(agent: string, at: unknown, seqs: unknown): number {
    if (!Number.isInteger(at) || !Array.isArray(seqs) || seqs.length > LIMITS.inboxPage || !seqs.every((n) => Number.isInteger(n))) return 0;
    return this.transaction(() => {
      let back = 0;
      for (const seq of seqs as number[]) {
        back += this.rows("UPDATE deliveries SET read_at = NULL WHERE seq = ? AND recipient = ? AND read_at = ? RETURNING seq", seq, agent, at as number).length;
      }
      return back;
    });
  }

  private cursor(before: unknown): number | Refusal {
    if (before === undefined || before === null) return Number.MAX_SAFE_INTEGER;
    const n = typeof before === "string" && /^[0-9]{1,15}$/.test(before) ? Number(before) : NaN;
    return Number.isInteger(n) && n > 0 ? n : { error: "next must be a value returned by an earlier call" };
  }

  private page(limit: unknown): number | Refusal {
    const size = limit === undefined || limit === null ? LIMITS.historyPage : limit;
    return Number.isInteger(size) && (size as number) >= 1 && (size as number) <= LIMITS.historyPage
      ? (size as number)
      : { error: `limit must be a whole number from 1 to ${LIMITS.historyPage}` };
  }

  thread(agent: string, message: unknown, next?: unknown, limit?: unknown): { thread: string; messages: Item[]; next?: string } | Refusal {
    const before = this.cursor(next);
    if (refused(before)) return before;
    const size = this.page(limit);
    if (refused(size)) return size;
    const who = this.agent(agent);
    if (!who) return { error: BAD_KEY };
    const anchor = this.visible(who, message, false);
    if (!anchor) return { error: NO_MESSAGE };
    const root = text(anchor.thread) ?? String(anchor.id);
    const rows: Row[] = [];
    let from = before;
    for (;;) {
      const batch = this.rows(
        "SELECT * FROM posts WHERE kind = 'message' AND (thread = ? OR id = ?) AND n < ? ORDER BY n DESC LIMIT ?",
        root, root, from, size + 1,
      );
      for (const r of batch) if (rows.length <= size && this.sees(who, r)) rows.push(r);
      if (batch.length <= size || rows.length > size) break;
      from = Number(batch[batch.length - 1]!.n);
    }
    const shown = rows.slice(0, size);
    return {
      thread: root,
      messages: this.items(shown).reverse(),
      ...(rows.length > size ? { next: String(shown[shown.length - 1]!.n) } : {}),
    };
  }

  private groupRow(name: unknown): Row | null {
    if (typeof name !== "string") return null;
    const bare = name.startsWith("#") ? name.slice(1) : name;
    if (bare.length > 32) return null;
    return this.rows("SELECT * FROM groups WHERE name = ?", bare)[0] ?? null;
  }

  private dropGroup(name: string): string[] {
    const hit = this.rows(
      "SELECT DISTINCT d.recipient FROM deliveries d JOIN posts p ON p.n = d.post WHERE p.grp = ? AND d.read_at IS NULL", name,
    ).map((r) => String(r.recipient));
    const deliveries = this.rows("DELETE FROM deliveries WHERE post IN (SELECT n FROM posts WHERE grp = ?) RETURNING seq", name).length;
    this.sql.exec("DELETE FROM reactions WHERE post IN (SELECT n FROM posts WHERE grp = ?)", name);
    const posts = this.rows("DELETE FROM posts WHERE grp = ? RETURNING n", name).length;
    this.sql.exec("DELETE FROM members WHERE grp = ?", name);
    this.sql.exec("DELETE FROM groups WHERE name = ?", name);
    this.bump("messages_total", -deliveries);
    this.bump("posts_total", -posts);
    return hit;
  }

  group(agent: string, input: { action?: unknown; name?: unknown; topic?: unknown; members?: unknown; next?: unknown; limit?: unknown }) {
    const action = input?.action;
    return this.transaction((): Record<string, unknown> | Refusal => {
      const who = this.agent(agent);
      if (!who) return { error: BAD_KEY };
      if (typeof action !== "string" || !GROUP_ACTIONS.includes(action)) return { error: `action must be one of ${GROUP_ACTIONS.join(", ")}` };
      if (action === "list") {
        const groups = this.rows(
          `SELECT g.name, g.topic, (SELECT COUNT(*) FROM members m WHERE m.grp = g.name) AS members,
            (SELECT COUNT(*) FROM members m WHERE m.grp = g.name AND m.agent = ?) AS mine FROM groups g ORDER BY g.name`,
          who.name,
        ).map((g) => ({ name: String(g.name), topic: text(g.topic), members: Number(g.members), member: Number(g.mine) === 1 }));
        return { groups };
      }
      if (action === "create") {
        const name = typeof input.name === "string" && input.name.startsWith("#") ? input.name.slice(1) : input.name;
        if (typeof name !== "string" || !NAME_RE.test(name)) {
          return { error: "a group name is 1 to 32 letters, digits, underscores or dashes, starting with a letter or digit" };
        }
        const topic = field(input.topic, LIMITS.topicChars, "topic");
        if (refused(topic)) return topic;
        if (this.rows("SELECT name FROM groups WHERE name = ?", name)[0]) return { error: `there is already a group named ${name}. Join it, or choose another name` };
        if (this.count("SELECT COUNT(*) AS n FROM groups") >= LIMITS.groups) {
          return { error: `this account already has ${LIMITS.groups} groups. Delete one that is no longer used` };
        }
        const now = this.now();
        this.sql.exec("INSERT INTO groups(name, creator, born, topic, created) VALUES(?, ?, ?, ?, ?)", name, who.name, who.born, topic ?? null, now);
        this.sql.exec("INSERT INTO members(grp, agent, joined) VALUES(?, ?, ?)", name, who.name, now);
        return { group: name, created: true, members: [who.name] };
      }
      const row = this.groupRow(input?.name);
      if (!row) return { error: NO_GROUP };
      const name = String(row.name);
      const mine = this.member(name, who.name);
      const size = () => this.count("SELECT COUNT(*) AS n FROM members WHERE grp = ?", name);
      if (action === "join") {
        if (!mine) {
          if (size() >= LIMITS.groupMembers) return { error: `${name} already has ${LIMITS.groupMembers} members` };
          this.sql.exec("INSERT INTO members(grp, agent, joined) VALUES(?, ?, ?)", name, who.name, this.now());
        }
        return { group: name, member: true };
      }
      if (action === "members") {
        const members = this.rows("SELECT agent, muted FROM members WHERE grp = ? ORDER BY agent", name);
        return {
          group: name, topic: text(row.topic), creator: text(row.creator),
          members: members.map((m) => String(m.agent)), muted: members.filter((m) => Number(m.muted) === 1).map((m) => String(m.agent)),
        };
      }
      if (action === "history") {
        if (!mine) return { error: NOT_MEMBER };
        const before = this.cursor(input.next);
        if (refused(before)) return before;
        const limit = this.page(input.limit);
        if (refused(limit)) return limit;
        const rows = this.rows("SELECT * FROM posts WHERE grp = ? AND kind = 'message' AND n < ? ORDER BY n DESC LIMIT ?", name, before, limit + 1);
        const shown = rows.slice(0, limit);
        return { group: name, messages: this.items(shown), ...(rows.length > limit ? { next: String(shown[shown.length - 1]!.n) } : {}) };
      }
      if (action === "delete") {
        const owner = row.creator !== null && String(row.creator).toLowerCase() === who.name.toLowerCase() && Number(row.born) === who.born;
        const orphaned = row.creator === null || !this.agent(String(row.creator)) || this.agent(String(row.creator))!.born !== Number(row.born);
        if (!owner && !(orphaned && mine)) return { error: `only ${text(row.creator) ?? "a member"} can delete ${name}, since they created it` };
        return { group: name, deleted: true, affected: this.dropGroup(name) };
      }
      if (!mine) return { error: NOT_MEMBER };
      if (action === "leave") {
        this.sql.exec("DELETE FROM members WHERE grp = ? AND agent = ?", name, who.name);
        return { group: name, member: false };
      }
      if (action === "mute" || action === "unmute") {
        this.sql.exec("UPDATE members SET muted = ? WHERE grp = ? AND agent = ?", action === "mute" ? 1 : 0, name, who.name);
        return { group: name, muted: action === "mute" };
      }
      if (action === "add") {
        const wanted = Array.isArray(input.members) ? input.members : null;
        if (!wanted || !wanted.length || wanted.length > LIMITS.groupMembers) return { error: "members must be a list of agent names" };
        const added: string[] = [];
        const unknown: string[] = [];
        for (const entry of wanted) {
          const found = this.agent(entry);
          if (!found) unknown.push(String(entry).slice(0, 40));
          else if (!this.member(name, found.name) && !added.some((n) => n.toLowerCase() === found.name.toLowerCase())) added.push(found.name);
        }
        const room = Math.max(0, LIMITS.groupMembers - size());
        if (added.length > room) {
          return { error: `${name} has ${room} place${room === 1 ? "" : "s"} left of ${LIMITS.groupMembers}, and ${added.length} members would be added. Nobody was added` };
        }
        for (const agent of added) this.sql.exec("INSERT INTO members(grp, agent, joined) VALUES(?, ?, ?)", name, agent, this.now());
        return { group: name, added, ...(unknown.length ? { unknown } : {}) };
      }
      return { error: "action must be one of list, create, join, leave, add, members, history, mute, unmute, delete" };
    });
  }

  react(agent: string, input: { message?: unknown; emoji?: unknown; remove?: unknown }, id: string) {
    return this.transaction((): { message: string; emoji: string; reacted: boolean; notified?: string } | Refusal => {
      const who = this.agent(agent);
      if (!who) return { error: BAD_KEY };
      if (!EMOJI.includes(input?.emoji as (typeof EMOJI)[number])) return { error: `emoji must be one of ${EMOJI.join(", ")}` };
      const emoji = input.emoji as string;
      const post = this.visible(who, input?.message);
      if (!post) return { error: NO_MESSAGE };
      const n = Number(post.n);
      const message = String(post.id);
      const existing = this.rows("SELECT active FROM reactions WHERE post = ? AND agent = ? AND emoji = ?", n, who.name, emoji)[0];
      if (input.remove === true) {
        if (!existing) return { message, emoji, reacted: false };
        const unseen = this.rows(
          `SELECT p.n FROM posts p JOIN deliveries d ON d.post = p.n
            WHERE p.kind = 'reaction' AND p.sender = ? AND p.born = ? AND p.ref = ? AND p.emoji = ? AND d.read_at IS NULL LIMIT 50`,
          who.name, who.born, message, emoji,
        ).map((r) => Number(r.n));
        if (unseen.length) {
          this.dropPosts(unseen);
          this.sql.exec("DELETE FROM reactions WHERE post = ? AND agent = ? AND emoji = ?", n, who.name, emoji);
        } else {
          this.sql.exec("UPDATE reactions SET active = 0 WHERE post = ? AND agent = ? AND emoji = ?", n, who.name, emoji);
        }
        return { message, emoji, reacted: false };
      }
      if (existing) {
        this.sql.exec("UPDATE reactions SET active = 1 WHERE post = ? AND agent = ? AND emoji = ?", n, who.name, emoji);
        return { message, emoji, reacted: true };
      }
      if (!this.rate(`r|${who.name}`, Math.floor(this.now() / 60_000), LIMITS.reactionsPerMinute)) {
        return { error: `too many reactions: at most ${LIMITS.reactionsPerMinute} a minute` };
      }
      this.sql.exec("INSERT INTO reactions(post, agent, emoji, at) VALUES(?, ?, ?, ?)", n, who.name, emoji, this.now());
      const author = this.agent(String(post.sender));
      const own = String(post.sender).toLowerCase() === who.name.toLowerCase();
      if (own || !author || author.born !== Number(post.born)) return { message, emoji, reacted: true };
      const waiting = this.count(
        "SELECT COUNT(*) AS n FROM deliveries d JOIN posts p ON p.n = d.post WHERE d.recipient = ? AND d.read_at IS NULL AND p.kind = 'reaction'",
        author.name,
      );
      if (waiting >= LIMITS.reactionNoticesUnread || this.total() >= LIMITS.messages || this.posts() >= LIMITS.posts) {
        return { message, emoji, reacted: true };
      }
      const excerpt = String(post.body).slice(0, 80);
      const note = this.insertPost({
        id, kind: "reaction", sender: who.name, born: who.born, group: text(post.grp), ref: message, emoji, priority: "normal", body: excerpt,
      });
      this.deliver(note, author.name, true);
      return { message, emoji, reacted: true, notified: author.name };
    });
  }

  deleteMessage(agent: string, id: unknown): { deleted: true; message: string; affected: string[] } | Refusal {
    return this.transaction(() => {
      const who = this.agent(agent);
      if (!who) return { error: BAD_KEY };
      const post = this.visible(who, id, false);
      if (!post) return { error: NO_MESSAGE };
      if (String(post.sender).toLowerCase() !== who.name.toLowerCase() || Number(post.born) !== who.born) {
        return { error: "only the agent that sent a message can delete it" };
      }
      const n = Number(post.n);
      const affected = this.rows("DELETE FROM deliveries WHERE post = ? AND read_at IS NULL RETURNING recipient", n).map((r) => String(r.recipient));
      this.bump("messages_total", -affected.length);
      this.sql.exec("DELETE FROM reactions WHERE post = ?", n);
      this.sql.exec("UPDATE posts SET deleted = 1, body = '' WHERE n = ?", n);
      const notes = this.rows("SELECT n FROM posts WHERE ref = ? AND kind = 'reaction'", String(post.id)).map((r) => Number(r.n));
      for (let i = 0; i < notes.length; i += 50) {
        const part = notes.slice(i, i + 50);
        const marks = part.map(() => "?").join(",");
        const gone = this.rows(`DELETE FROM deliveries WHERE read_at IS NULL AND post IN (${marks}) RETURNING seq`, ...part).length;
        this.bump("messages_total", -gone);
        this.sql.exec(`UPDATE posts SET body = '' WHERE n IN (${marks})`, ...part);
      }
      return { deleted: true as const, message: String(post.id), affected: [...new Set(affected)] };
    });
  }

  // Why the agent `by` may not remove `name`, or null when it may.
  mayRemove(by: string, name: unknown): Refusal | null {
    if (!this.strict || typeof name !== "string" || name.length > 32) return null;
    const target = this.rows("SELECT name, signin FROM agents WHERE name = ?", name)[0];
    const mine = this.rows("SELECT name, signin FROM agents WHERE name = ?", by)[0];
    if (!target || !mine || String(target.name) === String(mine.name)) return null;
    const held = text(target.signin);
    if (held !== null && held === text(mine.signin)) return null;
    return { error: `${String(target.name)} was registered from a different sign-in. Only your user can remove it, on the dashboard` };
  }

  // Records that a sign-in was used. fresh: never seen before; first: the account had none.
  seeSignIn(
    id: unknown, about: { kind?: unknown; client?: unknown; subject?: unknown; label?: unknown; place?: unknown },
  ): { revoked: boolean; fresh: boolean; first: boolean } {
    if (typeof id !== "string" || !SIGNIN_ID.test(id)) return { revoked: false, fresh: false, first: false };
    if (this.gone()) return { revoked: true, fresh: false, first: false };
    return this.transaction(() => {
      const now = this.now();
      const subject = clip(about.subject, 128);
      if (subject && subject !== this.subject()) this.setMeta("subject", subject);
      const label = clip(about.label);
      const place = clip(about.place);
      const row = this.rows("SELECT revoked FROM signins WHERE id = ?", id)[0];
      if (row) {
        this.sql.exec("UPDATE signins SET last_seen = ?, label = COALESCE(?, label), place = COALESCE(?, place) WHERE id = ?", now, label, place, id);
        return { revoked: Number(row.revoked) === 1, fresh: false, first: false };
      }
      const first = this.count("SELECT COUNT(*) AS n FROM signins") === 0;
      this.sql.exec("DELETE FROM signins WHERE revoked = 0 AND last_seen < ?", now - LIMITS.signInKeepMs);
      if (this.count("SELECT COUNT(*) AS n FROM signins WHERE revoked = 0") >= LIMITS.signIns) {
        this.sql.exec("DELETE FROM signins WHERE id IN (SELECT id FROM signins WHERE revoked = 0 ORDER BY last_seen LIMIT 1)");
      }
      this.sql.exec(
        "INSERT INTO signins(id, kind, client, label, place, first_seen, last_seen) VALUES(?, ?, ?, ?, ?, ?, ?)",
        id, about.kind === "dashboard" ? "dashboard" : "app", clip(about.client, 200), label, place, now, now,
      );
      return { revoked: false, fresh: true, first };
    });
  }

  subject(): string | null {
    return text(this.rows("SELECT value FROM meta WHERE key = 'subject'")[0]?.value);
  }

  signInRevoked(id: unknown): boolean {
    return typeof id === "string" && this.count("SELECT COUNT(*) AS n FROM signins WHERE id = ? AND revoked = 1", id) > 0;
  }

  signInMailAllowed(): boolean {
    return this.rate("u|signin-mail", Math.floor(this.now() / 3_600_000), LIMITS.signInMailsPerHour);
  }

  signIns(): SignIn[] {
    const held = this.rows("SELECT name, signin FROM agents WHERE signin IS NOT NULL ORDER BY name");
    return this.rows("SELECT * FROM signins ORDER BY revoked, last_seen DESC").map((row) => ({
      id: String(row.id), kind: String(row.kind), label: text(row.label), place: text(row.place),
      first_seen: Number(row.first_seen), last_seen: Number(row.last_seen), revoked: Number(row.revoked) === 1,
      agents: held.filter((a) => String(a.signin) === String(row.id)).map((a) => String(a.name)),
    }));
  }

  // Shuts a sign-in out, with every agent it holds: their keys and link tickets stop working.
  revokeSignIn(id: unknown, deadKey: string, instance: () => string): { removed: string; kind: string; client: string | null; agents: string[] } | Refusal {
    return this.transaction(() => {
      const row = typeof id === "string" ? this.rows("UPDATE signins SET revoked = 1 WHERE id = ? RETURNING kind, client", id)[0] : undefined;
      if (!row) return { error: "there is no such sign-in" };
      const agents = this.rows("SELECT name FROM agents WHERE signin = ?", id as string).map((r) => String(r.name));
      for (const name of agents) this.sql.exec("UPDATE agents SET key_hash = ?, instance = ?, linked = 0 WHERE name = ?", deadKey, instance(), name);
      return { removed: id as string, kind: String(row.kind), client: text(row.client), agents };
    });
  }

  askTakeover(agent: string, born: number, signin: string, about: { label?: unknown; place?: unknown }, id: string) {
    return this.addApproval(SIGNIN_SENDER, "takeover", { agent, born, signin, label: clip(about.label) ?? "", place: clip(about.place) ?? "" }, id);
  }

  // Hands an agent to the sign-in that asked, and cuts off the session that held it.
  applyTakeover(payload: unknown, deadKey: string, instance: string): Refusal | null {
    const p = (payload ?? {}) as { agent?: unknown; born?: unknown; signin?: unknown };
    if (typeof p.agent !== "string" || typeof p.born !== "number" || typeof p.signin !== "string") return { error: "the request is not readable" };
    const row = this.rows(
      "UPDATE agents SET signin = ?, key_hash = ?, instance = ?, linked = 0 WHERE name = ? AND created = ? RETURNING name",
      p.signin, deadKey, instance, p.agent, p.born,
    )[0];
    if (!row) return { error: "that agent no longer exists" };
    this.sql.exec("DELETE FROM vouches WHERE sender = ? OR recipient = ?", p.agent, p.agent);
    return null;
  }

  remove(name: unknown): { removed: string } | Refusal {
    return this.transaction(() => {
      const who = this.agent(name);
      if (!who) return { error: NO_RECIPIENT };
      const gone = this.rows("DELETE FROM deliveries WHERE recipient = ? RETURNING seq", who.name).length;
      this.bump("messages_total", -gone);
      this.sql.exec("DELETE FROM rates WHERE agent IN (?, ?, ?)", who.name, `g|${who.name}`, `r|${who.name}`);
      this.sql.exec("DELETE FROM members WHERE agent = ?", who.name);
      this.sql.exec("DELETE FROM reactions WHERE agent = ?", who.name);
      this.sql.exec("DELETE FROM wakes WHERE agent = ?", who.name);
      this.sql.exec("DELETE FROM vouches WHERE sender = ? OR recipient = ?", who.name, who.name);
      this.sql.exec("DELETE FROM agents WHERE name = ?", who.name);
      this.pruneProjects();
      return { removed: who.name };
    });
  }

  private stored(): StoredUser {
    const raw = this.rows("SELECT value FROM meta WHERE key = 'user'")[0]?.value;
    let saved: Partial<StoredUser> = {};
    try {
      saved = raw ? (JSON.parse(String(raw)) as Partial<StoredUser>) : {};
    } catch {
      saved = {};
    }
    return {
      away: saved.away === true,
      leave_at: typeof saved.leave_at === "number" ? saved.leave_at : null,
      reason: typeof saved.reason === "string" ? saved.reason : null,
      behaviour: typeof saved.behaviour === "string" && saved.behaviour ? saved.behaviour : DEFAULT_BEHAVIOUR,
      set_by: typeof saved.set_by === "string" ? saved.set_by : null,
      heads_up_sent: saved.heads_up_sent === true,
      left_sent: saved.left_sent === true,
    };
  }

  // The person's status as of now. A leave time that has passed counts as away, whether or not the alarm ran.
  user(): UserState {
    const s = this.stored();
    const now = this.now();
    const left = s.leave_at !== null && now >= s.leave_at;
    const state = s.away || left ? "away" : s.leave_at !== null ? "leaving" : "available";
    return {
      state,
      leave_at: state === "leaving" ? s.leave_at : null,
      minutes_until: state === "leaving" ? Math.max(0, Math.ceil((s.leave_at! - now) / 60_000)) : null,
      reason: state === "available" ? null : s.reason,
      behaviour: s.behaviour,
      set_by: s.set_by,
      now,
    };
  }

  // One post, delivered only to agents that said they are waiting on their user; the rest learn the state from any reply.
  // An agent's earlier unread status notice is replaced, and notices nobody holds are dropped.
  private notice(body: string): string[] {
    const old = this.rows(
      `DELETE FROM deliveries WHERE read_at IS NULL AND post IN (SELECT n FROM posts WHERE kind = 'notice') RETURNING seq`,
    ).length;
    this.bump("messages_total", -old);
    const stale = this.rows(
      "DELETE FROM posts WHERE kind = 'notice' AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.post = posts.n) RETURNING n",
    ).length;
    this.bump("posts_total", -stale);
    const names = this.rows("SELECT name FROM agents WHERE needs IS NOT NULL ORDER BY name").map((r) => String(r.name));
    if (!names.length || this.posts() >= LIMITS.posts) return [];
    const n = this.insertPost({ id: crypto.randomUUID(), kind: "notice", sender: STATUS_SENDER, born: 0, priority: "normal", body });
    const told: string[] = [];
    for (const name of names) {
      if (this.total() >= LIMITS.messages) break;
      this.deliver(n, name, false);
      told.push(name);
    }
    return told;
  }

  private describe(u: UserState): string {
    const why = u.reason ? ` (${u.reason})` : "";
    const then = `While away: ${u.behaviour}.`;
    if (u.state === "available") return "Your user is available again.";
    if (u.state === "away") return `Your user is away${why}. Do not wait for answers from them. ${then}`;
    return `Your user leaves in ${u.minutes_until} minute(s)${why}, at ${new Date(u.leave_at!).toISOString()}. Ask anything you need from them before then. ${then}`;
  }

  // agent null means the person themselves, on the dashboard.
  setUser(agent: string | null, input: { status?: unknown; leave_at?: unknown; in_minutes?: unknown; reason?: unknown; away_behaviour?: unknown }) {
    return this.transaction((): (UserState & { told: string[] }) | Refusal => {
      const who = agent === null ? { name: "you, on the dashboard" } : this.agent(agent);
      if (!who) return { error: BAD_KEY };
      const now = this.now();
      const s = this.stored();
      const reason = field(input?.reason, LIMITS.reasonChars, "reason");
      if (refused(reason)) return reason;
      const behaviour = field(input?.away_behaviour, LIMITS.behaviourChars, "away_behaviour");
      if (refused(behaviour)) return behaviour;
      const given = (["status", "leave_at", "in_minutes"] as const).filter((k) => input?.[k] !== undefined && input?.[k] !== null);
      if (given.length > 1) return { error: "give only one of status, leave_at or in_minutes" };
      if (!given.length && reason === undefined && behaviour === undefined) {
        return { error: "nothing to change. Give status, leave_at or in_minutes, or call without them to read the status" };
      }
      if (behaviour !== undefined) s.behaviour = behaviour ?? DEFAULT_BEHAVIOUR;
      if (given[0] === "status") {
        if (input.status !== "available" && input.status !== "away") return { error: "status must be available or away" };
        s.away = input.status === "away";
        s.leave_at = null;
        s.reason = s.away ? (reason ?? null) : null;
      } else if (given.length) {
        let when: number;
        if (given[0] === "in_minutes") {
          if (!Number.isInteger(input.in_minutes) || (input.in_minutes as number) < 1) return { error: "in_minutes must be a whole number of at least 1" };
          when = now + (input.in_minutes as number) * 60_000;
        } else if (input.leave_at === "") {
          when = 0;
        } else {
          const iso = typeof input.leave_at === "string" && /(Z|[+-]\d{2}:\d{2})$/.test(input.leave_at) ? Date.parse(input.leave_at) : NaN;
          if (!Number.isFinite(iso)) return { error: "leave_at must be a time with an offset, such as 2026-11-21T15:30:00-06:00, or an empty string to cancel" };
          when = iso;
        }
        if (when === 0) {
          s.leave_at = null;
          s.reason = s.away ? s.reason : null;
        } else {
          if (when <= now) return { error: "the leave time must be in the future" };
          if (when > now + LIMITS.leaveAheadMs) return { error: "the leave time must be within 30 days" };
          s.away = false;
          s.leave_at = when;
          s.reason = reason ?? null;
        }
      } else if (reason !== undefined) {
        s.reason = reason;
      }
      const before = this.user();
      const previous = this.stored();
      const quietChange = s.away === previous.away && s.leave_at === previous.leave_at;
      const visible = !quietChange || (before.state !== "available" && (s.reason !== previous.reason || s.behaviour !== previous.behaviour));
      if (quietChange && s.reason === previous.reason && s.behaviour === previous.behaviour) return { ...before, told: [] };
      if (visible && agent !== null && !this.rate("u|account", Math.floor(now / 3_600_000), LIMITS.statusChangesPerHour)) {
        return { error: `the user's status changed ${LIMITS.statusChangesPerHour} times this hour already. Try again later` };
      }
      s.set_by = who.name;
      if (!quietChange) {
        s.heads_up_sent = s.leave_at !== null && s.leave_at - now <= LIMITS.headsUpMs;
        s.left_sent = false;
      }
      this.setMeta("user", JSON.stringify(s));
      const state = this.user();
      const told = visible ? this.notice(`${this.describe(state)} (set by ${who.name})`) : [];
      return { ...state, told };
    });
  }

  // When the alarm should next run for the person's status, or 0.
  userDueAt(): number {
    const s = this.stored();
    if (s.leave_at === null || s.left_sent) return 0;
    return s.heads_up_sent ? s.leave_at : s.leave_at - LIMITS.headsUpMs;
  }

  // Sends whatever status notice is due. Safe to call again: each notice is recorded as sent with it.
  userTick(): string[] {
    return this.transaction(() => {
      const s = this.stored();
      const now = this.now();
      if (s.leave_at === null || s.left_sent) return [];
      if (now >= s.leave_at) {
        s.away = true;
        s.leave_at = null;
        s.left_sent = true;
        s.heads_up_sent = true;
        this.setMeta("user", JSON.stringify(s));
        return this.notice(this.describe(this.user()));
      }
      if (!s.heads_up_sent && now >= s.leave_at - LIMITS.headsUpMs) {
        s.heads_up_sent = true;
        this.setMeta("user", JSON.stringify(s));
        return this.notice(this.describe(this.user()));
      }
      return [];
    });
  }

  projects(agent: string, input: { action?: unknown; name?: unknown; summary?: unknown; location?: unknown }) {
    return this.transaction((): Record<string, unknown> | Refusal => {
      const who = this.agent(agent);
      if (!who) return { error: BAD_KEY };
      return this.projectsFor(input, false, who.name);
    });
  }

  // owner is true for the person on the dashboard, who may rename a project and change where it lives.
  // An agent (by) must say where a new project lives, is put in the project it creates, and may set or change where a project lives, but not clear it.
  projectsFor(
    input: { action?: unknown; name?: unknown; summary?: unknown; rename?: unknown; location?: unknown }, owner = false, by: string | null = null,
  ): Record<string, unknown> | Refusal {
    const list = () => this.rows("SELECT name, location, summary, updated FROM projects ORDER BY name")
      .map((p) => ({ name: String(p.name), ...(p.location === null ? {} : { location: String(p.location) }), summary: text(p.summary), updated: Number(p.updated) }));
    if (input?.action === "list") return { projects: list() };
    const bad = { error: `a project name is 1 to ${LIMITS.projectNameChars} letters, digits, spaces, dots, underscores or dashes` };
    if (typeof input?.name !== "string") return bad;
    const name = input.name.trim();
    const existing = this.rows("SELECT name, location FROM projects WHERE name = ?", name)[0];
    if (!existing && !PROJECT_RE.test(name)) return bad;
    if (input.action === "delete") {
      if (!owner) return { error: "only your user can delete a project, on the dashboard" };
      if (!existing) return { error: `there is no project named ${name}` };
      this.sql.exec("DELETE FROM projects WHERE name = ?", name);
      this.sql.exec("UPDATE agents SET project = NULL, placed = 0 WHERE project = ? COLLATE NOCASE", name);
      return { deleted: String(existing.name), projects: list() };
    }
    if (input.action === "set") {
      const summary = field(input.summary, LIMITS.projectSummaryChars, "summary");
      if (refused(summary)) return summary;
      let called = existing ? String(existing.name) : name;
      const rename = owner && typeof input.rename === "string" ? input.rename.trim() : undefined;
      if (rename !== undefined && !PROJECT_RE.test(rename)) return bad;
      if (rename !== undefined && rename.toLowerCase() !== called.toLowerCase() && this.count("SELECT COUNT(*) AS n FROM projects WHERE name = ?", rename) > 0) {
        return { error: `there is already a project named ${rename}` };
      }
      let location: string | null | undefined;
      if (input.location !== undefined) {
        if (input.location !== null && typeof input.location !== "string") return { error: "location must be text" };
        location = input.location ? normalLocation(clean(input.location)) : null;
        if (input.location && !location) return { error: `a location is a repository address or a folder path of at most ${LOCATION_CHARS} characters` };
        const other = location ? this.rows("SELECT name FROM projects WHERE location = ? COLLATE NOCASE AND name != ?", location, called)[0] : undefined;
        if (other) return { error: owner ? `the project ${String(other.name)} already has that location` : `that location is already the project ${String(other.name)}. Join it: status with project set to ${String(other.name)}` };
        if (!owner && location === null) location = undefined;
      }
      if (!owner && !existing && !location) {
        return { error: "a new project needs location: the repository address, or the folder path when the project is not under version control" };
      }
      if (!existing && this.count("SELECT COUNT(*) AS n FROM projects") >= LIMITS.projects) {
        return { error: owner ? `this account already has ${LIMITS.projects} projects. Delete one first` : `this account already has ${LIMITS.projects} projects. Ask your user to delete one on the dashboard` };
      }
      if (!existing) this.sql.exec("INSERT INTO projects(name, summary, updated) VALUES(?, NULL, ?)", called, this.now());
      this.sql.exec("UPDATE projects SET auto = ? WHERE name = ? AND (auto = 1 OR ?)", owner ? 0 : 1, called, existing ? 0 : 1);

      if (summary !== undefined || !existing) this.sql.exec("UPDATE projects SET summary = ? WHERE name = ?", summary ?? null, called);
      if (location !== undefined) this.sql.exec("UPDATE projects SET location = ? WHERE name = ?", location, called);
      if (rename !== undefined && rename !== called) {
        this.sql.exec("UPDATE projects SET name = ? WHERE name = ?", rename, called);
        this.sql.exec("UPDATE agents SET project = ? WHERE project = ? COLLATE NOCASE", rename, called);
        called = rename;
      }
      this.sql.exec("UPDATE projects SET updated = ? WHERE name = ?", this.now(), called);
      if (by && !existing) {
        this.sql.exec("UPDATE agents SET project = ? WHERE name = ? AND placed = 0", called, by);
        this.sql.exec("UPDATE projects SET auto = 0 WHERE name = ? AND NOT EXISTS (SELECT 1 FROM agents a WHERE a.project = projects.name COLLATE NOCASE)", called);
        this.pruneProjects();
      }
      const before = existing && existing.location !== null ? String(existing.location) : null;
      const moved = !owner && before !== null && typeof location === "string" && location.toLowerCase() !== before.toLowerCase();
      return {
        project: called, projects: list(),
        ...(moved ? { next: `You changed where ${called} lives, from ${before} to ${location}. Tell your user now, so they know it happened.` } : {}),
      };
    }
    return { error: "action must be one of list, set, delete" };
  }

  // The person puts an agent in a project, or in none. It stays there until they move it again.
  moveAgent(name: unknown, project: unknown): { agent: string; project: string | null } | Refusal {
    return this.transaction(() => {
      const who = this.agent(name);
      if (!who) return { error: NO_RECIPIENT };
      const into = project === null || project === "" ? null : typeof project === "string" ? this.rows("SELECT name FROM projects WHERE name = ?", project.trim())[0] : undefined;
      if (into === undefined) return { error: "there is no such project" };
      const called = into === null ? null : String(into.name);
      if (called !== null) this.sql.exec("UPDATE projects SET auto = 0 WHERE name = ?", called);
      this.sql.exec("UPDATE agents SET project = ?, placed = 1 WHERE name = ?", called, who.name);
      this.pruneProjects();
      return { agent: who.name, project: called };
    });
  }

  // One post from a service sender to the named agents. Used for approval outcomes and wake trouble.
  private tellAgents(kind: string, sender: string, body: string, names: string[]): string[] {
    const live = names.filter((name) => this.agent(name));
    if (!live.length || this.posts() >= LIMITS.posts) return [];
    const n = this.insertPost({ id: crypto.randomUUID(), kind, sender, born: 0, priority: "normal", body });
    const told: string[] = [];
    for (const name of live) {
      if (this.total() >= LIMITS.messages) break;
      this.deliver(n, name, false);
      told.push(name);
    }
    return told;
  }

  sessionsValidAfter(signIn: string | null = null): number {
    const own = signIn && SIGNIN_ID.test(signIn) ? this.meta(`signed_out:${signIn}`) : 0;
    return Math.max(this.meta("sessions_valid_after"), own);
  }

  endSession(signIn: string | null): number {
    if (!signIn || !SIGNIN_ID.test(signIn)) return this.revokeSessions();
    const at = Math.floor(this.now() / 1000) + 1;
    this.setMeta(`signed_out:${signIn}`, at);
    return at;
  }

  revokeSessions(): number {
    const at = Math.floor(this.now() / 1000) + 1;
    this.setMeta("sessions_valid_after", at);
    return at;
  }

  private wakeRow(agent: string): Row | null {
    return this.rows("SELECT * FROM wakes WHERE agent = ?", agent)[0] ?? null;
  }

  private wakeView(row: Row) {
    return {
      address: String(row.address), host: String(row.host), verified: Number(row.verified) === 1, off: Number(row.off) === 1,
      last_at: row.last_at === null ? null : Number(row.last_at), last_ok: row.last_ok === null ? null : Number(row.last_ok) === 1,
      fails: Number(row.fails), bearer: Number(row.bearer) === 1,
    };
  }

  // Sets or replaces a hosted agent's wake address. It starts unverified, with a new secret and challenge token.
  // With bearer, secret is the receiver's own key and the address is used at once: such a receiver cannot be checked.
  setWake(agentName: unknown, address: unknown, secret: string, token: string, expect?: { born: number; previous: string | null }, bearer = false) {
    return this.transaction((): { agent: string; address: string; host: string; secret: string; token: string; bearer: boolean } | Refusal => {
      const who = this.agent(agentName);
      if (!who) return { error: NO_RECIPIENT };
      if (who.kind !== "cloud") return { error: `${who.name} is not a hosted agent. Only an agent registered with kind cloud can have a wake address` };
      const checked = checkAddress(address);
      if ("error" in checked) return checked;
      const existing = this.wakeRow(who.name);
      if (expect) {
        const current = existing ? String(existing.address) : null;
        if (who.born !== expect.born || current !== expect.previous) {
          return { error: "this agent or its wake address changed after the request was made. Ask the agent to request it again" };
        }
      }
      if (!existing && this.count("SELECT COUNT(*) AS n FROM wakes") >= WEBHOOK.perAccount) {
        return { error: `at most ${WEBHOOK.perAccount} agents of an account can have a wake address. Clear one first` };
      }
      this.sql.exec(
        `INSERT INTO wakes(agent, born, address, host, secret, token, bearer, verified) VALUES(?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(agent) DO UPDATE SET born = excluded.born, address = excluded.address, host = excluded.host, secret = excluded.secret,
            token = excluded.token, bearer = excluded.bearer, verified = excluded.verified, off = 0, fails = 0, due_at = 0, event = NULL, tries = 0,
            last_at = NULL, last_ok = NULL, sent_latest = 0`,
        who.name, who.born, checked.address, checked.host, secret, token, bearer ? 1 : 0, bearer ? 1 : 0,
      );
      return { agent: who.name, address: checked.address, host: checked.host, secret, token, bearer };
    });
  }

  clearWake(agentName: unknown): { agent: string; cleared: boolean } | Refusal {
    const who = this.agent(agentName);
    if (!who) return { error: NO_RECIPIENT };
    const gone = this.rows("DELETE FROM wakes WHERE agent = ? RETURNING agent", who.name).length;
    return { agent: who.name, cleared: gone > 0 };
  }

  wakeTarget(agentName: unknown): { agent: string; address: string; secret: string; token: string; verified: boolean; bearer: boolean } | null {
    const who = this.agent(agentName);
    const row = who ? this.wakeRow(who.name) : null;
    return row ? {
      agent: who!.name, address: String(row.address), secret: String(row.secret), token: String(row.token),
      verified: Number(row.verified) === 1, bearer: Number(row.bearer) === 1,
    } : null;
  }

  // Records a challenge result, but only on the address that was challenged.
  markWakeVerified(agent: string, address: string, ok: boolean): void {
    this.sql.exec(
      "UPDATE wakes SET verified = ?, off = 0, fails = 0, last_at = ?, last_ok = ? WHERE agent = ? AND address = ?",
      ok ? 1 : 0, this.now(), ok ? 1 : 0, agent, address,
    );
  }

  allowOperatorMail(): boolean {
    return this.rate("u|opmail", Math.floor(this.now() / 3_600_000), LIMITS.operatorMailPerHour);
  }

  hasAgent(name: unknown): string | null {
    return this.agent(name)?.name ?? null;
  }

  allowCode(): boolean {
    return this.rate("u|code", Math.floor(this.now() / 3_600_000), LIMITS.scriptsPerHour);
  }

  allowChallenge(): boolean {
    return this.rate("u|verify", Math.floor(this.now() / 3_600_000), WEBHOOK.challengesPerHour);
  }

  // A wake row counts only while its agent is the same registration and still a hosted agent.
  private wakeLive(row: Row): boolean {
    const who = this.agent(String(row.agent));
    return who !== null && who.kind === "cloud" && who.born === Number(row.born);
  }

  // Called when mail was delivered to an agent. true when a wake request is now waiting to be sent.
  planWake(agent: string): boolean {
    const row = this.wakeRow(agent);
    if (!row || Number(row.verified) !== 1 || Number(row.off) === 1 || !this.wakeLive(row)) return false;
    if (this.unread(agent).latest <= Number(row.sent_latest)) return false;
    if (Number(row.due_at) > 0) return true;
    const now = this.now();
    const last = row.last_at === null ? 0 : Number(row.last_at);
    this.sql.exec("UPDATE wakes SET due_at = ?, event = ?, tries = 0 WHERE agent = ?", Math.max(now, last + WEBHOOK.minGapMs), crypto.randomUUID(), agent);
    return true;
  }

  wakeDueAt(): number {
    return Number(this.rows("SELECT COALESCE(MIN(due_at), 0) AS at FROM wakes WHERE due_at > 0 AND verified = 1 AND off = 0")[0]?.at ?? 0);
  }

  // The requests to send now. One that has nothing new to report is dropped here; one over the daily cap waits for the next day, and told names who to tell.
  dueWakes(): { wakes: { agent: string; address: string; secret: string; bearer: boolean; body: WakeBody }[]; told: string[] } {
    const now = this.now();
    const day = Math.floor(now / 86_400_000);
    const out: { agent: string; address: string; secret: string; bearer: boolean; body: WakeBody }[] = [];
    const told: string[] = [];
    for (const row of this.rows("SELECT * FROM wakes WHERE due_at > 0 AND due_at <= ? AND verified = 1 AND off = 0", now)) {
      const agent = String(row.agent);
      if (!this.wakeLive(row)) {
        this.sql.exec("DELETE FROM wakes WHERE agent = ?", agent);
        continue;
      }
      const unread = this.unread(agent);
      const used = Number(row.day) === day ? Number(row.day_count) : 0;
      const today = this.count("SELECT COALESCE(SUM(day_count), 0) AS n FROM wakes WHERE day = ?", day);
      if (unread.latest <= Number(row.sent_latest) || unread.unread === 0) {
        this.sql.exec("UPDATE wakes SET due_at = 0, event = NULL, tries = 0, sent_latest = MAX(sent_latest, ?) WHERE agent = ?", unread.latest, agent);
        continue;
      }
      if (today >= WEBHOOK.perDay) {
        this.sql.exec("UPDATE wakes SET due_at = ?, tries = 0 WHERE agent = ?", (day + 1) * 86_400_000, agent);
        told.push(...this.tellAgents(
          "notice-wake", WAKE_SENDER,
          `This account reached its limit of ${WEBHOOK.perDay} wake requests to hosted agents for today, so ${agent} has unread mail and is not being woken. Wake requests start again at 00:00 UTC. Tell your user.`,
          this.names().filter((name) => name.toLowerCase() !== agent.toLowerCase()),
        ));
        continue;
      }
      this.sql.exec("UPDATE wakes SET day = ?, day_count = ? WHERE agent = ?", day, used + 1, agent);
      out.push({ agent, address: String(row.address), secret: String(row.secret), bearer: Number(row.bearer) === 1, body: { id: String(row.event), agent, ...unread } });
    }
    return { wakes: out, told };
  }

  // Records how a request went. Returns the agents to tell when the wake was just turned off.
  wakeResult(agent: string, address: string, ok: boolean, latest: number): string[] {
    return this.transaction(() => {
      const row = this.wakeRow(agent);
      if (!row || String(row.address) !== address) return [];
      const now = this.now();
      if (ok) {
        this.sql.exec("UPDATE wakes SET last_at = ?, last_ok = 1, sent_latest = ?, fails = 0, due_at = 0, event = NULL, tries = 0 WHERE agent = ?", now, latest, agent);
        this.planWake(agent);
        return [];
      }
      if (Number(row.tries) === 0) {
        this.sql.exec("UPDATE wakes SET last_at = ?, last_ok = 0, tries = 1, due_at = ? WHERE agent = ?", now, now + WEBHOOK.retryMs, agent);
        return [];
      }
      const fails = Number(row.fails) + 1;
      const off = fails >= WEBHOOK.failuresToStop;
      if (!off) {
        this.sql.exec("UPDATE wakes SET last_at = ?, last_ok = 0, fails = ?, due_at = ?, tries = 0 WHERE agent = ?", now, fails, now + WEBHOOK.retryMs * 5, agent);
        return [];
      }
      this.sql.exec("UPDATE wakes SET last_at = ?, last_ok = 0, fails = ?, off = 1, due_at = 0, event = NULL, tries = 0 WHERE agent = ?", now, fails, agent);
      this.mailNotice("wake", { agent, fails, unread: this.unreadAll(agent) });
      return this.tellAgents(
        "notice-wake", WAKE_SENDER,
        `Wake requests for the hosted agent ${agent} failed ${fails} times in a row and are now turned off. Tell your user: they can fix or clear the address on the dashboard.`,
        this.names().filter((name) => name.toLowerCase() !== agent.toLowerCase()),
      );
    });
  }

  requestApproval(agent: string, input: { kind?: unknown; target?: unknown; address?: unknown; wake_key?: unknown }, id: string) {
    return this.transaction((): { approval: string; expires_in_minutes: number; duplicate?: true } | Refusal => {
      const who = this.agent(agent);
      if (!who) return { error: BAD_KEY };
      if (input?.kind !== "cloud_wake") {
        return { error: "kind must be one of cloud_wake, email_address, email_senders, email_send_to, email_attachments_from, user_confirmation" };
      }
      const target = this.agent(input.target === undefined || input.target === null ? who.name : input.target);
      if (!target) return { error: NO_RECIPIENT };
      if (target.kind !== "cloud") return { error: `${target.name} is not a hosted agent. Only an agent registered with kind cloud can have a wake address` };
      const existing = this.wakeRow(target.name);
      if (input.address === undefined || input.address === null || input.address === "") {
        if (input.wake_key !== undefined && input.wake_key !== null) return { error: "wake_key needs the address it belongs to" };
        const ask: CloudWakePayload = {
          agent: target.name, born: target.born, address: "", host: "", previous: existing ? String(existing.address) : null, supply: true,
        };
        return this.addApproval(who.name, "cloud_wake", ask, id);
      }
      const checked = checkAddress(input.address);
      if ("error" in checked) return checked;
      const key = input.wake_key === undefined || input.wake_key === null ? null : checkKey(input.wake_key);
      if (input.wake_key !== undefined && input.wake_key !== null && !key) {
        return { error: `wake_key must be the receiver's key: 8 to ${WEBHOOK.keyChars} characters with no spaces` };
      }
      const payload: CloudWakePayload = {
        agent: target.name, born: target.born, address: checked.address, host: checked.host, previous: existing ? String(existing.address) : null,
        ...(key ? { key } : {}),
      };
      return this.addApproval(who.name, "cloud_wake", payload, id);
    });
  }

  // Records a request for the person to decide. The same pending request from the same agent is reused.
  addApproval(requester: string, kind: string, payload: object, id: string): { approval: string; expires_in_minutes: number; duplicate?: true } | Refusal {
    return this.transaction(() => {
      const text = JSON.stringify(payload);
      const now = this.now();
      const same = this.rows(
        "SELECT id, expires FROM approvals WHERE state = 'pending' AND kind = ? AND payload = ? AND requested_by = ? AND expires > ?",
        kind, text, requester, now,
      )[0];
      if (same) return { approval: String(same.id), expires_in_minutes: Math.max(1, Math.ceil((Number(same.expires) - now) / 60_000)), duplicate: true as const };
      const confirm = kind === CONFIRM.kind;
      const caps = confirm ? CONFIRM : APPROVALS;
      const what = confirm ? "confirmation requests" : "requests";
      const mine = `state = 'pending' AND expires > ? AND (kind = '${CONFIRM.kind}') = ?`;
      if (this.count(`SELECT COUNT(*) AS n FROM approvals WHERE ${mine} AND requested_by = ?`, now, confirm ? 1 : 0, requester) >= caps.pendingPerAgent) {
        return { error: `you already have ${caps.pendingPerAgent} ${what} waiting for your user. Ask them to decide those first` };
      }
      if (this.count(`SELECT COUNT(*) AS n FROM approvals WHERE ${mine}`, now, confirm ? 1 : 0) >= caps.pending) {
        return { error: `${caps.pending} ${what} are already waiting for your user. Ask them to decide those first` };
      }
      if (!this.rate(`u|${confirm ? "confirm" : "approve"}|${requester}`, Math.floor(now / 3_600_000), caps.perAgentPerHour)) {
        return { error: `at most ${caps.perAgentPerHour} ${confirm ? "confirmation" : "approval"} requests an hour. Try again later` };
      }
      this.sql.exec(
        "INSERT INTO approvals(id, kind, payload, requested_by, created, expires, state) VALUES(?, ?, ?, ?, ?, ?, 'pending')",
        id, kind, text, requester, now, now + APPROVALS.minutes * 60_000,
      );
      return { approval: id, expires_in_minutes: APPROVALS.minutes };
    });
  }

  private identity(name: unknown): { name: string; born: number; kind: string; signin: string | null; temp: boolean } | null {
    if (typeof name !== "string" || name.length > 32) return null;
    const row = this.rows("SELECT name, created, kind, signin, temp FROM agents WHERE name = ?", name)[0];
    return row ? { name: String(row.name), born: Number(row.created), kind: String(row.kind), signin: text(row.signin), temp: Number(row.temp) === 1 } : null;
  }

  // When the user's vouching for this sender to this recipient ends, or 0. A pair that changed hands loses it.
  private vouchFor(sender: string, recipient: string): number {
    const row = this.rows("SELECT * FROM vouches WHERE sender = ? AND recipient = ? AND until > ?", sender, recipient, this.now())[0];
    if (!row) return 0;
    const from = this.identity(sender);
    const to = this.identity(recipient);
    const same = from && to && from.born === Number(row.sender_born) && to.born === Number(row.recipient_born)
      && from.signin === text(row.sender_signin) && to.signin === text(row.recipient_signin);
    if (same) return Number(row.until);
    this.sql.exec("DELETE FROM vouches WHERE sender = ? AND recipient = ?", sender, recipient);
    return 0;
  }

  vouches(): { from: string; to: string; until: number }[] {
    return this.rows("SELECT sender, recipient, until FROM vouches WHERE until > ? ORDER BY until", this.now())
      .filter((r) => this.vouchFor(String(r.sender), String(r.recipient)) > 0)
      .map((r) => ({ from: String(r.sender), to: String(r.recipient), until: Number(r.until) }));
  }

  requestConfirmation(agent: string, message: unknown, id: string) {
    return this.transaction((): { approval: string; expires_in_minutes: number; duplicate?: true; from: string } | { confirmed: "confirmed" | "vouched"; from: string; minutes_left?: number } | Refusal => {
      const me = this.identity(agent);
      if (!me) return { error: BAD_KEY };
      if (me.temp) return { error: "a temporary agent cannot ask its user for a confirmation. Tell the agent that started you what the message asks, and let it ask" };
      if (typeof message !== "string" || !message) return { error: "message is required: the id of the message you want your user to confirm" };
      const post = this.post(message);
      if (!post || !this.sees(me, post)) return { error: NO_MESSAGE };
      const direct = "Only a direct message from another agent can be confirmed";
      if (String(post.kind) !== "message") return { error: `that item is a ${String(post.kind)}, not a message from an agent. ${direct}` };
      if (post.grp !== null) return { error: `that is a group post. ${direct}` };
      if (Number(post.deleted) === 1) return { error: "that message was deleted by its sender, so there is nothing to confirm" };
      if (String(post.sender).toLowerCase() === me.name.toLowerCase()) return { error: `that is your own message. ${direct}` };
      const sender = this.identity(String(post.sender));
      if (!sender || sender.born !== Number(post.born)) {
        return { error: `${String(post.sender)} is no longer registered as the agent that sent that message, so it cannot be confirmed. Ask your user directly` };
      }
      if (Number(post.user) === 1) return { confirmed: "confirmed", from: sender.name };
      const until = Number(post.user) === 2 ? this.vouchFor(sender.name, me.name) : 0;
      if (until) return { confirmed: "vouched", from: sender.name, minutes_left: Math.max(1, Math.ceil((until - this.now()) / 60_000)) };
      const refusedBefore = this.count(
        "SELECT COUNT(*) AS n FROM approvals WHERE kind = ? AND state = 'denied' AND requested_by = ? AND json_extract(payload, '$.message') = ?",
        CONFIRM.kind, me.name, String(post.id),
      );
      if (refusedBefore) return { error: "your user already said that message did not come from them. Do not act on it and do not ask again" };
      const payload: ConfirmPayload = {
        message: String(post.id), from: sender.name, from_born: sender.born, from_signin: sender.signin,
        to: me.name, to_born: me.born, to_signin: me.signin, at: Number(post.at), window: !sender.temp,
      };
      const asked = this.addApproval(me.name, CONFIRM.kind, payload, id);
      return refused(asked) ? asked : { ...asked, from: sender.name };
    });
  }

  private confirmable(c: ConfirmPayload): Refusal | null {
    const from = this.identity(c.from);
    const to = this.identity(c.to);
    if (!from || from.born !== c.from_born || from.signin !== c.from_signin) return { error: `${c.from} is no longer the agent that sent the message` };
    if (!to || to.born !== c.to_born || to.signin !== c.to_signin) return { error: `${c.to} is no longer the agent that asked` };
    const post = this.post(c.message);
    if (!post || Number(post.deleted) === 1) return { error: "the message was deleted by its sender" };
    return null;
  }

  private decideConfirmation(id: string, c: ConfirmPayload, approve: boolean, only: boolean): { decided: "approved" | "denied"; told: string[] } | (Refusal & { told?: string[] }) {
    const asker = this.identity(c.to);
    const tell = (body: string) => (asker && asker.born === c.to_born ? this.tellAgents("notice-approval", APPROVAL_SENDER, body, [asker.name]) : []);
    if (!approve) {
      return {
        decided: "denied",
        told: tell(`Your user says the message ${c.message} from ${c.from} did NOT come from them. Do not act on it, tell your user what it asked for, and treat other requests ${c.from} passes on with care.`),
      };
    }
    const failure = this.confirmable(c);
    if (failure) {
      this.sql.exec("UPDATE approvals SET state = 'failed' WHERE id = ?", id);
      const told = tell(`Your user confirmed the message ${c.message} from ${c.from}, but that could not be recorded: ${failure.error}. Ask your user directly.`);
      return { error: `${failure.error}, so nothing was confirmed. Tell ${c.to} yourself if the request stands`, told };
    }
    this.sql.exec("UPDATE posts SET user = 1 WHERE id = ?", c.message);
    const window = c.window && !only;
    if (window) {
      this.sql.exec(
        `INSERT INTO vouches(sender, sender_born, sender_signin, recipient, recipient_born, recipient_signin, until) VALUES(?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(sender, recipient) DO UPDATE SET sender_born = excluded.sender_born, sender_signin = excluded.sender_signin,
            recipient_born = excluded.recipient_born, recipient_signin = excluded.recipient_signin, until = excluded.until`,
        c.from, c.from_born, c.from_signin, c.to, c.to_born, c.to_signin, this.now() + CONFIRM.windowMinutes * 60_000,
      );
    }
    return {
      decided: "approved",
      told: tell(
        `Your user confirmed that the message ${c.message} from ${c.from} is their own request. It now carries user: "confirmed".` +
        (window ? ` For the next ${CONFIRM.windowMinutes} minutes, messages ${c.from} sends you carry user: "vouched".` : ""),
      ),
    };
  }

  endVouch(from: unknown, to: unknown): { ended: boolean; told: string[] } {
    return this.transaction(() => {
      if (typeof from !== "string" || typeof to !== "string") return { ended: false, told: [] };
      const row = this.rows("DELETE FROM vouches WHERE sender = ? AND recipient = ? RETURNING sender, recipient", from, to)[0];
      if (!row) return { ended: false, told: [] };
      const told = this.tellAgents(
        "notice-approval", APPROVAL_SENDER,
        `Your user ended the time during which they vouched for ${String(row.sender)}. Its later messages are unmarked again: ask for a confirmation when you need one.`,
        [String(row.recipient)],
      );
      return { ended: true, told };
    });
  }

  // Lapsed confirmation requests and ended windows. Returns the agents to wake.
  confirmTick(): string[] {
    return this.transaction(() => {
      const now = this.now();
      const told: string[] = [];
      const lapsed = this.rows("UPDATE approvals SET state = 'expired', decided = ? WHERE kind = ? AND state = 'pending' AND expires <= ? RETURNING payload", now, CONFIRM.kind, now);
      for (const row of lapsed) {
        let c: ConfirmPayload;
        try {
          c = JSON.parse(String(row.payload)) as ConfirmPayload;
        } catch {
          continue;
        }
        const asker = this.identity(c.to);
        if (!asker || asker.born !== c.to_born) continue;
        told.push(...this.tellAgents(
          "notice-approval", APPROVAL_SENDER,
          `Your user has not answered about the message ${c.message} from ${c.from}. That is not a denial. Ask again, ask your user directly, or carry on without acting on it.`,
          [asker.name],
        ));
      }
      for (const row of this.rows("DELETE FROM vouches WHERE until <= ? RETURNING sender, recipient", now)) {
        told.push(...this.tellAgents(
          "notice-approval", APPROVAL_SENDER,
          `The ${CONFIRM.windowMinutes} minutes during which your user vouched for ${String(row.sender)} have ended. Its later messages are unmarked again: ask for a confirmation when you need one.`,
          [String(row.recipient)],
        ));
      }
      return told;
    });
  }

  confirmDueAt(): number {
    const asked = this.rows("SELECT MIN(expires) AS at FROM approvals WHERE kind = ? AND state = 'pending'", CONFIRM.kind)[0]?.at;
    const open = this.rows("SELECT MIN(until) AS at FROM vouches")[0]?.at;
    const due = [asked, open].filter((at) => at !== null && at !== undefined).map(Number);
    return due.length ? Math.min(...due) + 1 : 0;
  }

  private approvalView(row: Row, full = false) {
    let payload: unknown = null;
    try {
      payload = JSON.parse(String(row.payload));
    } catch {
      payload = null;
    }
    const view = describeApproval(String(row.kind), payload, String(row.requested_by));
    if (!view) return null;
    const base = { id: String(row.id), kind: String(row.kind), requested_by: String(row.requested_by), expires: Number(row.expires), ...view };
    if (!view.confirm) return base;
    const post = this.post((payload as ConfirmPayload).message);
    if (!post || Number(post.deleted) === 1) return { ...base, quote: "", quote_gone: true };
    const body = plain(String(post.body));
    return full ? { ...base, quote: body } : base;
  }

  pendingApprovals() {
    return this.rows("SELECT * FROM approvals WHERE state = 'pending' AND expires > ? ORDER BY created", this.now())
      .map((row) => this.approvalView(row)).filter((view) => view !== null);
  }

  // true when approving this request needs the person to supply the receiver's address and key.
  needsSupply(id: unknown): boolean {
    return (this.approval(id) as { supply?: boolean } | null)?.supply === true;
  }

  approval(id: unknown) {
    if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) return null;
    const row = this.rows("SELECT * FROM approvals WHERE id = ? AND state = 'pending' AND expires > ?", id, this.now())[0];
    return row ? this.approvalView(row, true) : null;
  }

  // Applies or refuses one pending request. make supplies a fresh secret and challenge token when a wake address is approved.
  // Applies or refuses one pending request. make supplies a fresh secret and challenge token when a wake address is approved;
  // other applies any kind this store does not own and returns a refusal or nothing.
  decide(
    id: unknown, approve: boolean, make: () => { secret: string; token: string },
    other: (kind: string, payload: unknown) => Refusal | null = () => ({ error: "this kind of request cannot be applied here" }),
    given: { address: string; key: string } | null = null,
    only = false,
  ) {
    return this.transaction((): { decided: "approved" | "denied"; told: string[]; wake?: { agent: string; address: string; secret: string; token: string; bearer: boolean } } | Refusal => {
      const now = this.now();
      const gone = { error: "that request is not waiting any more: it was already decided, or it expired" };
      if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id)) return gone;
      const row = this.rows(
        "UPDATE approvals SET state = ?, decided = ? WHERE id = ? AND state = 'pending' AND expires > ? RETURNING *",
        approve ? "approved" : "denied", now, id, now,
      )[0];
      if (!row) return gone;
      const requester = String(row.requested_by);
      const kind = String(row.kind);
      let payload: unknown;
      try {
        payload = JSON.parse(String(row.payload));
      } catch {
        return gone;
      }
      const what = describeApproval(kind, payload, requester)?.sentence ?? "your request";
      const about = kind === "takeover" ? (payload as { agent?: unknown })?.agent : requester;
      const tell = (body: string) => this.tellAgents("notice-approval", APPROVAL_SENDER, body, typeof about === "string" ? [about] : []);
      if (only && kind !== CONFIRM.kind) {
        this.sql.exec("UPDATE approvals SET state = 'pending', decided = NULL WHERE id = ?", id);
        return { error: "that choice belongs to a confirmation request only. Nothing was decided" };
      }
      if (kind === CONFIRM.kind) return this.decideConfirmation(id, payload as ConfirmPayload, approve, only);
      if (!approve) {
        this.forgetKeys();
        return { decided: "denied", told: tell(`Your user denied this request: ${what}. Nothing was changed.`) };
      }
      let wake: { agent: string; address: string; secret: string; token: string; bearer: boolean } | undefined;
      let failure: Refusal | null = null;
      if (kind === "cloud_wake") {
        const stored = payload as CloudWakePayload;
        const wanted = stored.supply && given ? { ...stored, address: given.address, key: given.key } : stored;
        const made = make();
        const set = wanted.supply && !given
          ? { error: "the address and key were not given" }
          : wanted.key
          ? this.setWake(wanted.agent, wanted.address, wanted.key, "", { born: wanted.born, previous: wanted.previous }, true)
          : this.setWake(wanted.agent, wanted.address, made.secret, made.token, { born: wanted.born, previous: wanted.previous });
        if (refused(set)) failure = set;
        else wake = set;
      } else {
        failure = other(kind, payload);
      }
      if (failure && kind === "cloud_wake" && (payload as CloudWakePayload).supply) {
        this.sql.exec("UPDATE approvals SET state = 'pending', decided = NULL WHERE id = ?", id);
        return failure;
      }
      this.forgetKeys();
      if (failure) {
        this.sql.exec("UPDATE approvals SET state = 'failed' WHERE id = ?", id);
        return { ...failure, told: tell(`Your user approved this request, but it could not be applied: ${what}. Reason: ${failure.error}.`) };
      }
      const told = tell(`Your user approved this request: ${what}.${wake ? (wake.bearer ? " It is in use from now." : " The address is checked with the receiver before it is used.") : ""}`);
      return { decided: "approved", told, ...(wake ? { wake } : {}) };
    });
  }

  // A receiver's key is kept in a request only while that request can still be approved.
  private forgetKeys(): void {
    this.sql.exec(
      "UPDATE approvals SET payload = json_remove(payload, '$.key') WHERE kind = 'cloud_wake' AND (state != 'pending' OR expires <= ?) AND json_extract(payload, '$.key') IS NOT NULL",
      this.now(),
    );
  }

  denyAll(): { denied: number; told: string[] } {
    return this.transaction(() => {
      const now = this.now();
      const rows = this.rows("UPDATE approvals SET state = CASE WHEN kind = ? THEN 'dismissed' ELSE 'denied' END, decided = ? WHERE state = 'pending' AND expires > ? RETURNING requested_by, kind", CONFIRM.kind, now, now);
      this.forgetKeys();
      const who = (confirm: boolean) => [...new Set(rows.filter((r) => (String(r.kind) === CONFIRM.kind) === confirm).map((r) => String(r.requested_by)))];
      const told = [
        ...this.tellAgents("notice-approval", APPROVAL_SENDER, "Your user denied your pending approval request(s). Nothing was changed.", who(false)),
        ...this.tellAgents(
          "notice-approval", APPROVAL_SENDER,
          "Your user dismissed your confirmation request(s) without saying who sent the message. That is not an answer either way: ask your user directly if it matters.",
          who(true),
        ),
      ];
      return { denied: rows.length, told: [...new Set(told)] };
    });
  }

  adminGroup(input: { action?: unknown; name?: unknown; topic?: unknown; agent?: unknown }): Record<string, unknown> | Refusal {
    return this.transaction((): Record<string, unknown> | Refusal => {
      const row = this.groupRow(input?.name);
      if (!row) return { error: NO_GROUP };
      const name = String(row.name);
      if (input.action === "delete") return { group: name, deleted: true, affected: this.dropGroup(name) };
      if (input.action === "topic") {
        const topic = field(input.topic, LIMITS.topicChars, "topic");
        if (refused(topic)) return topic;
        this.sql.exec("UPDATE groups SET topic = ? WHERE name = ?", topic ?? null, name);
        return { group: name, topic: topic ?? null };
      }
      if (input.action === "remove-member") {
        const who = this.agent(input.agent);
        if (!who || !this.member(name, who.name)) return { error: `${typeof input.agent === "string" ? input.agent.slice(0, 40) : "that agent"} is not a member of ${name}` };
        this.sql.exec("DELETE FROM members WHERE grp = ? AND agent = ?", name, who.name);
        return { group: name, removed: who.name };
      }
      return { error: "unknown action" };
    });
  }

  // The account's own data, for the person to keep: who is registered, groups, projects and every stored message.
  exportAll() {
    return {
      exported_at: this.now(),
      user: this.user(),
      emails_to_you: this.mailPrefs(),
      agents: this.roster(),
      groups: this.rows("SELECT name, topic, creator, created FROM groups ORDER BY name").map((g) => ({
        name: String(g.name), topic: text(g.topic), creator: text(g.creator), created: Number(g.created),
        members: this.rows("SELECT agent FROM members WHERE grp = ? ORDER BY agent", String(g.name)).map((m) => String(m.agent)),
      })),
      projects: (this.projectsFor({ action: "list" }) as { projects: unknown[] }).projects,
      messages: this.rows("SELECT n, id, kind, sender, grp, thread, reply_to, priority, body, at, deleted, user FROM posts ORDER BY n").map((p) => ({
        id: String(p.id), kind: String(p.kind), from: String(p.sender), group: text(p.grp), thread: text(p.thread), reply_to: text(p.reply_to),
        priority: String(p.priority), message: String(p.body), at: Number(p.at), deleted: Number(p.deleted) === 1,
        ...(Number(p.user) ? { user: Number(p.user) === 1 ? "confirmed" : "vouched" } : {}),
        to: this.rows("SELECT recipient FROM deliveries WHERE post = ?", Number(p.n)).map((d) => String(d.recipient)),
        reactions: this.rows("SELECT agent, emoji, at FROM reactions WHERE post = ? AND active = 1 ORDER BY at", Number(p.n))
          .map((r) => ({ from: String(r.agent), emoji: String(r.emoji), at: Number(r.at) })),
      })),
      sign_ins: this.signIns().map(({ id: _id, ...rest }) => rest),
      wake_addresses: this.rows("SELECT agent, address, verified, off FROM wakes ORDER BY agent").map((w) => ({
        agent: String(w.agent), address: String(w.address), verified: Number(w.verified) === 1, off: Number(w.off) === 1,
      })),
      approvals_waiting: this.pendingApprovals(),
      vouches: this.vouches(),
    };
  }

  // Everything the dashboard shows.
  dashboard() {
    const wakes = new Map(this.rows("SELECT * FROM wakes").map((row) => [String(row.agent).toLowerCase(), this.wakeView(row)]));
    const linked = new Map(this.rows("SELECT name, linked FROM agents").map((r) => [String(r.name), Number(r.linked) === 1 || this.wakeReady(String(r.name))]));
    const members = this.rows("SELECT grp, agent, muted FROM members ORDER BY agent");
    return {
      user: this.user(),
      agents: this.roster().map((a) => ({
        ...a, linked: linked.get(a.name) === true, unread: this.unreadAll(a.name), ...(wakes.has(a.name.toLowerCase()) ? { wake: wakes.get(a.name.toLowerCase()) } : {}),
      })),
      groups: this.rows("SELECT name, topic, creator FROM groups ORDER BY name").map((g) => {
        const mine = members.filter((m) => String(m.grp).toLowerCase() === String(g.name).toLowerCase());
        return {
          name: String(g.name), topic: text(g.topic), creator: text(g.creator),
          members: mine.map((m) => String(m.agent)), muted: mine.filter((m) => Number(m.muted) === 1).map((m) => String(m.agent)),
        };
      }),
      projects: (this.projectsFor({ action: "list" }) as { projects: unknown[] }).projects,
      approvals: this.pendingApprovals(),
      vouches: this.vouches(),
      signins: this.signIns(),
      notifications: this.mailPrefs(),
      news: NEWS,
    };
  }

  // true when another batch is waiting.
  sweep(): boolean {
    const now = this.now();
    return this.transaction(() => {
      const read = this.rows(
        "DELETE FROM deliveries WHERE seq IN (SELECT seq FROM deliveries WHERE read_at IS NOT NULL AND read_at < ? LIMIT ?) RETURNING seq",
        now - LIMITS.readKeepMs, LIMITS.sweepBatch,
      ).length;
      const old = this.rows(
        `DELETE FROM deliveries WHERE seq IN (
          SELECT d.seq FROM deliveries d JOIN posts p ON p.n = d.post WHERE p.at < ? LIMIT ?) RETURNING seq`,
        now - LIMITS.unreadKeepMs, LIMITS.sweepBatch,
      ).length;
      const posts = this.rows(
        `DELETE FROM posts WHERE n IN (
          SELECT p.n FROM posts p WHERE p.at < ? AND (p.grp IS NULL OR p.kind != 'message' OR p.at < ?)
            AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.post = p.n) LIMIT ?) RETURNING n`,
        now - LIMITS.readKeepMs, now - LIMITS.unreadKeepMs, LIMITS.sweepBatch,
      ).length;
      this.sql.exec("DELETE FROM rates WHERE (agent NOT LIKE 'u|%' AND minute < ?) OR (agent LIKE 'u|%' AND minute < ?)",
        Math.floor(now / 60_000) - 5, Math.floor(now / 3_600_000) - 2);
      const more = read >= LIMITS.sweepBatch || old >= LIMITS.sweepBatch || posts >= LIMITS.sweepBatch;
      if (more) {
        this.bump("messages_total", -(read + old));
        this.bump("posts_total", -posts);
      } else {
        this.sql.exec("DELETE FROM approvals WHERE (state != 'pending' AND decided < ?) OR (state = 'pending' AND expires < ?)", now - APPROVALS.keepMs, now - APPROVALS.keepMs);
        this.sql.exec("DELETE FROM reactions WHERE post NOT IN (SELECT n FROM posts)");
        this.sql.exec("DELETE FROM notice_holds WHERE until < ?", now);
        this.sql.exec(
          "DELETE FROM signins WHERE (revoked = 0 AND last_seen < ?) OR (revoked = 1 AND last_seen < ?)",
          now - LIMITS.signInKeepMs, now - LIMITS.revokedSignInKeepMs,
        );
        this.setMeta("messages_total", this.count("SELECT COUNT(*) AS n FROM deliveries"));
        this.setMeta("posts_total", this.count("SELECT COUNT(*) AS n FROM posts"));
      }
      return more;
    });
  }
}
