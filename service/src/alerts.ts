import { DurableObject } from "cloudflare:workers";
import { SERVICE_VERSION } from "./app";

export const FAILURES = {
  request: { label: "requests that ended in an unexpected error", threshold: 5 },
  mail_in: { label: "incoming emails that could not be handled", threshold: 3 },
  send_email: { label: "emails to users that the sending service refused", threshold: 5 },
  notice_email: { label: "failures while sending queued emails to users", threshold: 3 },
  wake: { label: "failures while waking hosted agents", threshold: 5 },
  status_notice: { label: "failures while telling agents their user's status", threshold: 5 },
  temp_sweep: { label: "failures while removing idle temporary agents", threshold: 5 },
  sweep: { label: "failures of an account's daily clean-up", threshold: 1 },
} as const;

export type Failure = keyof typeof FAILURES;

export const ALERTS = { windowMs: 3_600_000, quietMs: 3_600_000, retryMs: 60_000, bucketMs: 60_000 } as const;

export interface AlertText {
  subject: string;
  text: string;
}

type Counts = Partial<Record<Failure, number>>;

export function alertText(counts: Counts, about: { stage: string; version: string }): AlertText {
  const lines = (Object.keys(FAILURES) as Failure[]).filter((kind) => counts[kind]).map((kind) => `${counts[kind]} ${FAILURES[kind].label}`);
  return {
    subject: `Teammate Comms ${about.stage}: failures in the last hour`,
    text: [
      `Teammate Comms ${about.stage} (version ${about.version}) counted these failures in the last hour:`,
      ...lines.map((line) => `- ${line}`),
      "No further alert is sent for an hour. The Worker's logs in the Cloudflare dashboard name each failure.",
    ].join("\n"),
  };
}

type Send = (alert: AlertText) => Promise<boolean>;

// One instance per stage: counts the service's own failures and tells the operator, at most once an hour.
export class Alerts extends DurableObject<Record<string, unknown>> {
  send: Send | null = null;
  now: () => number = () => Date.now();

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS counted(kind TEXT NOT NULL, at INTEGER NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(kind, at))");
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value INTEGER NOT NULL)");
  }

  // true when an alert went out for this report.
  async report(kind: unknown): Promise<boolean> {
    if (typeof kind !== "string" || !Object.hasOwn(FAILURES, kind)) return false;
    const sql = this.ctx.storage.sql;
    const now = this.now();
    const bucket = now - (now % ALERTS.bucketMs);
    sql.exec("DELETE FROM counted WHERE at <= ?", bucket - ALERTS.windowMs);
    sql.exec("INSERT INTO counted(kind, at, n) VALUES(?, ?, 1) ON CONFLICT(kind, at) DO UPDATE SET n = n + 1", kind, bucket);
    const counts: Counts = {};
    for (const row of sql.exec("SELECT kind, SUM(n) AS n FROM counted GROUP BY kind").toArray()) counts[String(row.kind) as Failure] = Number(row.n);
    if (!(Object.keys(counts) as Failure[]).some((k) => (counts[k] ?? 0) >= FAILURES[k].threshold)) return false;
    const last = Number(sql.exec("SELECT value FROM meta WHERE key = 'alerted'").toArray()[0]?.value ?? 0);
    if (now - last < ALERTS.quietMs) return false;
    sql.exec("INSERT INTO meta(key, value) VALUES('alerted', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", now);
    const alert = alertText(counts, { stage: String(this.env.STAGE ?? ""), version: SERVICE_VERSION });
    const told = await (this.send ?? ((a: AlertText) => this.tell(a)))(alert).catch(() => false);
    if (!told) sql.exec("UPDATE meta SET value = ? WHERE key = 'alerted'", Math.max(last, now - ALERTS.quietMs + ALERTS.retryMs));
    return told;
  }

  private async tell(alert: AlertText): Promise<boolean> {
    const env = this.env as {
      EMAIL?: { send(message: object): Promise<unknown> };
      ACCOUNT?: { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): { operatorNotice(agent: string, text: string): Promise<boolean> } };
      MAIL_DOMAIN?: string; OPERATOR_FORWARD?: string; OPERATOR_ACCOUNT?: string; OPERATOR_INBOX?: string;
    };
    const ways: Promise<boolean>[] = [];
    if (env.EMAIL && env.MAIL_DOMAIN && env.OPERATOR_FORWARD) {
      ways.push(env.EMAIL.send({
        from: { email: `alerts@${env.MAIL_DOMAIN}`, name: "Teammate Comms" }, to: env.OPERATOR_FORWARD, subject: alert.subject, text: alert.text,
      }).then(() => true, () => false));
    }
    if (env.ACCOUNT && env.OPERATOR_ACCOUNT && env.OPERATOR_INBOX) {
      const account = env.ACCOUNT.get(env.ACCOUNT.idFromName(env.OPERATOR_ACCOUNT));
      ways.push(account.operatorNotice(env.OPERATOR_INBOX, `${alert.subject}\n${alert.text}`).then((ok) => ok === true, () => false));
    }
    return (await Promise.all(ways)).some(Boolean);
  }
}

// Never throws: a failure to report a failure is dropped.
export async function reportFailure(env: unknown, kind: Failure): Promise<void> {
  try {
    const namespace = (env as { ALERTS?: DurableObjectNamespace<Alerts> }).ALERTS;
    if (namespace) await namespace.get(namespace.idFromName("alerts")).report(kind);
  } catch {
    // dropped
  }
}
