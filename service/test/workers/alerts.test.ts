import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import type { Account } from "../../src/account";
import { ALERTS, FAILURES, alertText, reportFailure, type AlertText, type Alerts } from "../../src/alerts";

const spaces = env as unknown as { ALERTS: DurableObjectNamespace<Alerts>; ACCOUNT: DurableObjectNamespace<Account> };
let serial = 0;
const fresh = () => spaces.ALERTS.get(spaces.ALERTS.idFromName(`alerts-${++serial}`));

async function rigged(alerts: DurableObjectStub<Alerts>, ok = { value: true }) {
  const sent: AlertText[] = [];
  const clock = { now: 1_800_000_000_000 };
  await runInDurableObject(alerts, async (instance) => {
    instance.now = () => clock.now;
    instance.send = async (alert) => {
      if (ok.value) sent.push(alert);
      return ok.value;
    };
  });
  return { sent, clock };
}

describe("failure alerts", () => {
  it("says nothing below the threshold, then alerts once and stays quiet for an hour", async () => {
    const alerts = fresh();
    const { sent, clock } = await rigged(alerts);
    for (let i = 1; i < FAILURES.request.threshold; i++) expect(await alerts.report("request")).toBe(false);
    expect(await alerts.report("request")).toBe(true);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain(`${FAILURES.request.threshold} ${FAILURES.request.label}`);
    for (let i = 0; i < 20; i++) expect(await alerts.report("request")).toBe(false);
    clock.now += ALERTS.quietMs;
    for (let i = 1; i < FAILURES.request.threshold; i++) expect(await alerts.report("request")).toBe(false);
    expect(await alerts.report("request")).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("forgets failures older than an hour", async () => {
    const alerts = fresh();
    const { sent, clock } = await rigged(alerts);
    for (let i = 1; i < FAILURES.request.threshold; i++) await alerts.report("request");
    clock.now += ALERTS.windowMs + 1;
    expect(await alerts.report("request")).toBe(false);
    expect(sent).toEqual([]);
  });

  it("alerts on the first failed clean-up, and lists every kind counted", async () => {
    const alerts = fresh();
    const { sent } = await rigged(alerts);
    await alerts.report("wake");
    expect(await alerts.report("sweep")).toBe(true);
    expect(sent[0]!.text).toContain(`1 ${FAILURES.sweep.label}`);
    expect(sent[0]!.text).toContain(`1 ${FAILURES.wake.label}`);
  });

  it("tries again on the next failure when the alert could not be sent", async () => {
    const alerts = fresh();
    const ok = { value: false };
    const { sent, clock } = await rigged(alerts, ok);
    expect(await alerts.report("sweep")).toBe(false);
    ok.value = true;
    expect(await alerts.report("sweep")).toBe(false);
    clock.now += ALERTS.retryMs;
    expect(await alerts.report("sweep")).toBe(true);
    expect(sent).toHaveLength(1);
  });

  it("keeps a bounded count under a flood, and sends one alert when two reports arrive together", async () => {
    const alerts = fresh();
    const { sent, clock } = await rigged(alerts);
    for (let minute = 0; minute < 3; minute++) {
      for (let i = 0; i < 200; i++) await alerts.report("request");
      clock.now += ALERTS.bucketMs;
    }
    const rows = await runInDurableObject(alerts, async (_instance, state) => Number(state.storage.sql.exec("SELECT COUNT(*) AS n FROM counted").one().n));
    expect(rows).toBe(3);
    expect(sent).toHaveLength(1);
    const pair = fresh();
    const both = await rigged(pair);
    expect((await Promise.all([pair.report("sweep"), pair.report("sweep")])).filter(Boolean)).toHaveLength(1);
    expect(both.sent).toHaveLength(1);
  });

  it("ignores a kind it does not know, and reporting never throws", async () => {
    const alerts = fresh();
    const { sent } = await rigged(alerts);
    expect(await alerts.report("nonsense")).toBe(false);
    expect(await alerts.report(null)).toBe(false);
    expect(sent).toEqual([]);
    await expect(reportFailure({}, "request")).resolves.toBeUndefined();
    await expect(reportFailure({ ALERTS: { idFromName: () => { throw new Error("down"); } } }, "request")).resolves.toBeUndefined();
  });

  it("writes an alert with the stage and version and nothing about any user", () => {
    const alert = alertText({ request: 7, sweep: 1 }, { stage: "staging", version: "1.2.3" });
    expect(alert.subject).toBe("Teammate Comms staging: failures in the last hour");
    expect(alert.text.split("\n")).toEqual([
      "Teammate Comms staging (version 1.2.3) counted these failures in the last hour:",
      `- 7 ${FAILURES.request.label}`,
      `- 1 ${FAILURES.sweep.label}`,
      "No further alert is sent for an hour. The Worker's logs in the Cloudflare dashboard name each failure.",
    ]);
  });

  it("hands an alert to the operator's agent, and only to an agent that exists", async () => {
    const account = spaces.ACCOUNT.get(spaces.ACCOUNT.idFromName(`alerts-account-${++serial}`));
    const lead = (await account.register({ name: "lead" })) as { agent: string; key: string };
    expect(await account.operatorNotice("nobody", "x")).toBe(false);
    expect(await account.operatorNotice("lead", "Teammate Comms staging: failures in the last hour\n- 1 thing")).toBe(true);
    const read = (await account.inbox(lead, {})) as { messages: { kind?: string; message: string }[] };
    expect(read.messages).toHaveLength(1);
    expect(read.messages[0]!.kind).toBe("notice");
    expect(read.messages[0]!.message.startsWith("SERVICE ALERT, sent by the service itself")).toBe(true);
    expect(read.messages[0]!.message).toContain("- 1 thing");
  });

  it("counts an email the sending service refused", async () => {
    const account = spaces.ACCOUNT.get(spaces.ACCOUNT.idFromName(`alerts-account-${++serial}`));
    const reported: string[] = [];
    await runInDurableObject(account, async (instance) => {
      Object.assign((instance as unknown as { env: Record<string, unknown> }).env, {
        WORKOS_API_KEY: "sk_test", MAIL_DOMAIN: "mail.example", PUBLIC_ORIGIN: "https://comms.example", SESSION_KEY: "k".repeat(48), STAGE: "staging",
        EMAIL: { send: async () => { throw new Error("refused"); } },
        SENDCAP: undefined,
        ALERTS: { idFromName: () => "id", get: () => ({ report: async (kind: string) => { reported.push(kind); return false; } }) },
      });
      (instance as unknown as Account).fetcher = async () => new Response(JSON.stringify({ email: "me@example.com" }));
    });
    await account.seeSignIn({ id: "a".repeat(32), kind: "dashboard", subject: "user_01ABC" });
    await vi.waitFor(() => expect(reported).toContain("send_email"));
  });
});
