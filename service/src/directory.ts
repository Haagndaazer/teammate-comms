import { DurableObject } from "cloudflare:workers";
import { validUsername } from "./email-store";

export const DIRECTORY = {
  claimsPerAccountPerDay: 5,
  holdMs: 365 * 86_400_000,
  missMs: 60_000,
} as const;

const RESERVED = new Set([
  "postmaster", "abuse", "admin", "administrator", "root", "hostmaster", "webmaster", "noreply", "mailerdaemon", "security",
  "support", "help", "info", "billing", "sales", "contact", "teammate", "teammatecomms", "comms", "system", "staff", "official",
  "anthropic", "claude", "openai", "codex", "cloudflare", "workos", "test", "null", "undefined", "staging",
]);

export const SENDCAP = { serviceDay: 2_000, accountShare: 0.1 } as const;

// One instance per stage: counts outside email sent today, and refuses when the service or one account has sent its share.
export class SendCap extends DurableObject<Record<string, unknown>> {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS sent(account TEXT NOT NULL, at INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS sent_at ON sent(at)");
  }

  async take(account: string): Promise<boolean> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    sql.exec("DELETE FROM sent WHERE at < ?", now - 86_400_000);
    const all = Number(sql.exec("SELECT COUNT(*) AS n FROM sent").one().n);
    const mine = Number(sql.exec("SELECT COUNT(*) AS n FROM sent WHERE account = ?", account).one().n);
    if (all >= SENDCAP.serviceDay || mine >= SENDCAP.serviceDay * SENDCAP.accountShare) return false;
    sql.exec("INSERT INTO sent(account, at) VALUES(?, ?)", account, now);
    return true;
  }

  // An email that was counted but never left gives its place back.
  async giveBack(account: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM sent WHERE rowid = (SELECT rowid FROM sent WHERE account = ? ORDER BY at DESC LIMIT 1)", account);
  }
}

// One instance per stage: which account holds which username. Nothing else is stored here.
export class Directory extends DurableObject<Record<string, unknown>> {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS usernames(
        username TEXT PRIMARY KEY CHECK(username GLOB '[a-z0-9]*' AND username NOT GLOB '*[^a-z0-9]*'),
        account TEXT NOT NULL, claimed INTEGER NOT NULL, released INTEGER)`,
    );
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS claims(account TEXT NOT NULL, at INTEGER NOT NULL)");
    ctx.storage.sql.exec("CREATE UNIQUE INDEX IF NOT EXISTS usernames_account ON usernames(account) WHERE released IS NULL");
  }

  async lookup(username: string): Promise<string | null> {
    if (!validUsername(username)) return null;
    const row = this.ctx.storage.sql.exec("SELECT account FROM usernames WHERE username = ? AND released IS NULL", username).toArray()[0];
    return row ? String(row.account) : null;
  }

  async usernameOf(account: string): Promise<string | null> {
    const row = this.ctx.storage.sql.exec("SELECT username FROM usernames WHERE account = ? AND released IS NULL", account).toArray()[0];
    return row ? String(row.username) : null;
  }

  // One username per account, first claim wins. The refusal does not say whether a name is taken or held.
  async claim(account: string, username: unknown): Promise<{ username: string } | { error: string }> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const mine = await this.usernameOf(account);
    if (mine) return mine === username ? { username: mine } : { error: `this account already has the username ${mine}. It cannot be changed` };
    if (!validUsername(username)) return { error: "a username is 3 to 30 lower-case letters and digits" };
    const taken = { error: "that username is not available. Choose another" };
    if (RESERVED.has(username)) return taken;
    sql.exec("DELETE FROM claims WHERE at < ?", now - 86_400_000);
    sql.exec("DELETE FROM usernames WHERE released IS NOT NULL AND released < ?", now - DIRECTORY.holdMs);
    if (Number(sql.exec("SELECT COUNT(*) AS n FROM claims WHERE account = ?", account).one().n) >= DIRECTORY.claimsPerAccountPerDay) {
      return { error: "too many tries today. Try again tomorrow" };
    }
    sql.exec("INSERT INTO claims(account, at) VALUES(?, ?)", account, now);
    const row = sql.exec("SELECT account, released FROM usernames WHERE username = ?", username).toArray()[0];
    if (row) {
      const free = row.released !== null && (String(row.account) === account || Number(row.released) < now - DIRECTORY.holdMs);
      if (!free) return taken;
      sql.exec("UPDATE usernames SET account = ?, claimed = ?, released = NULL WHERE username = ?", account, now, username);
      return { username };
    }
    sql.exec("INSERT INTO usernames(username, account, claimed) VALUES(?, ?, ?)", username, account, now);
    return { username };
  }

  // Used when an account is deleted: the name is held, not freed.
  async release(account: string): Promise<void> {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM usernames WHERE released IS NOT NULL AND released < ?", now - DIRECTORY.holdMs);
    this.ctx.storage.sql.exec("UPDATE usernames SET released = ? WHERE account = ? AND released IS NULL", now, account);
  }
}
