import { DurableObject } from "cloudflare:workers";
import { AccountStore, BAD_KEY, refused, type Refusal } from "./account-store";
import { newsSince } from "./news";
import { randomToken } from "./signed";
import { challenge, deliver } from "./webhook";
import type { Fetcher } from "./workos";

export const LINK = {
  sockets: 50,
  socketsPerAgent: 3,
  sweepEveryMs: 86_400_000,
  retryMs: 60_000,
  agentHeader: "x-link-agent",
  instanceHeader: "x-link-instance",
} as const;

export interface Caller {
  agent?: unknown;
  key?: unknown;
}

interface Bound {
  at: number;
  agent: string;
  instance: string;
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function newKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

const hexId = () => crypto.randomUUID().replaceAll("-", "");

export class Account extends DurableObject<Record<string, unknown>> {
  private store: AccountStore;
  fetcher: Fetcher = (url, init) => fetch(url, init);

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    this.store = new AccountStore(ctx.storage.sql, (run) => ctx.storage.transactionSync(run), () => Date.now());
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      this.store.migrate();
    });
  }

  private async who(caller: Caller): Promise<{ agent: string; instance: string } | Refusal> {
    const hash = await sha256(typeof caller?.key === "string" ? caller.key.slice(0, 200) : "");
    return this.store.check(caller?.agent, hash) ?? { error: BAD_KEY };
  }

  // One alarm serves every timed job: it is set to the earliest thing due.
  private async arm(): Promise<void> {
    const due = [this.store.sweepAt(), this.store.userDueAt(), this.store.wakeDueAt()].filter((at) => at > 0);
    if (due.length) await this.ctx.storage.setAlarm(Math.max(Math.min(...due), Date.now()));
    else await this.ctx.storage.deleteAlarm();
  }

  private short(): { state: string; leave_at: number | null; reason: string | null } {
    const { state, leave_at, reason } = this.store.user();
    return { state, leave_at, reason };
  }

  private drop(socket: WebSocket, frame: object, code = 1008): void {
    try {
      socket.send(JSON.stringify(frame));
      socket.close(code, "closed by the service");
    } catch {
      // already gone
    }
  }

  private open(): { socket: WebSocket; bound: Bound }[] {
    return this.ctx.getWebSockets()
      .filter((socket) => socket.readyState === 1)
      .map((socket) => ({ socket, bound: socket.deserializeAttachment() as Bound | null }))
      .filter((entry): entry is { socket: WebSocket; bound: Bound } => typeof entry.bound?.agent === "string");
  }

  private socketsOf(agent: string): { socket: WebSocket; bound: Bound }[] {
    const wanted = agent.toLowerCase();
    return this.open().filter(({ bound }) => bound.agent.toLowerCase() === wanted);
  }

  // True once this registration's session has connected for waking; a listener is not held open during a turn.
  private linked(agent: string): boolean {
    return this.store.hasLinked(agent);
  }

  // Tells every live socket of the agent how much unread mail it has.
  private tell(agent: string): void {
    const instance = this.store.instanceOf(agent);
    const frame = JSON.stringify({ t: "state", agent, ...this.store.unread(agent), user: this.short() });
    for (const { socket, bound } of this.socketsOf(agent)) {
      if (bound.instance !== instance) continue;
      try {
        socket.send(frame);
      } catch {
        // already gone
      }
    }
    if (this.store.planWake(agent)) this.ctx.waitUntil(this.arm());
  }

  private async verifyWake(agent: string): Promise<boolean | Refusal> {
    const target = this.store.wakeTarget(agent);
    if (!target) return false;
    if (!this.store.allowChallenge()) return { error: "too many test requests this hour. Try again later" };
    const ok = await challenge(this.fetcher, target.address, target.secret, target.token, Date.now());
    this.store.markWakeVerified(target.agent, target.address, ok);
    if (ok) this.tell(target.agent);
    return ok;
  }

  async requestApproval(caller: Caller, input: { kind?: unknown; target?: unknown; address?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    return this.store.requestApproval(who.agent, input ?? {}, hexId());
  }

  async sessionsValidAfter(): Promise<number> {
    return this.store.sessionsValidAfter();
  }

  // Reached only from the Worker, for a person signed in to the dashboard of this account.
  async dashboard(action: string, input: Record<string, unknown> = {}): Promise<unknown> {
    switch (action) {
      case "state":
        return this.store.dashboard();
      case "approval":
        return this.store.approval(input.id) ?? { error: "there is nothing to approve here: the request was already decided, or it expired" };
      case "user": {
        const done = this.store.setUser(null, input);
        if (refused(done)) return done;
        const { told, ...state } = done;
        for (const name of told) this.tell(name);
        await this.arm();
        return state;
      }
      case "agents/remove": {
        const sockets = typeof input.name === "string" ? this.socketsOf(input.name) : [];
        const done = this.store.remove(input.name);
        if (refused(done)) return done;
        for (const { socket } of sockets) this.drop(socket, { t: "refused", why: "this agent was removed" }, 1000);
        return done;
      }
      case "projects/set":
        return this.store.projectsFor({ action: "set", name: input.name, summary: input.summary });
      case "projects/delete":
        return this.store.projectsFor({ action: "delete", name: input.name });
      case "groups/delete":
      case "groups/topic":
      case "groups/remove-member": {
        const done = this.store.adminGroup({ ...input, action: action.slice("groups/".length) });
        if (refused(done)) return done;
        const { affected, ...shown } = done as { affected?: string[] };
        for (const name of affected ?? []) this.tell(name);
        return shown;
      }
      case "approvals/decide": {
        const done = this.store.decide(input.id, input.approve === true, () => ({ secret: randomToken(32), token: randomToken(24) }));
        if (refused(done)) return done;
        for (const name of done.told) this.tell(name);
        if (!done.wake) return { decided: done.decided };
        return { decided: done.decided, agent: done.wake.agent, secret: done.wake.secret, verified: false };
      }
      case "approvals/deny-all": {
        const done = this.store.denyAll();
        for (const name of done.told) this.tell(name);
        return { denied: done.denied };
      }
      case "wake/set": {
        const done = this.store.setWake(input.agent, input.address, randomToken(32), randomToken(24));
        if (refused(done)) return done;
        return { agent: done.agent, address: done.address, secret: done.secret, verified: false };
      }
      case "wake/clear": {
        const done = this.store.clearWake(input.agent);
        if (!refused(done)) await this.arm();
        return done;
      }
      case "wake/test": {
        const target = this.store.wakeTarget(input.agent);
        if (!target) return { error: "that agent has no wake address" };
        const verified = await this.verifyWake(target.agent);
        return refused(verified) ? verified : { agent: target.agent, verified };
      }
      case "sessions/revoke":
        return { valid_after: this.store.revokeSessions() };
      default:
        return { error: "unknown action" };
    }
  }

  async register(input: { name?: unknown; kind?: unknown; project?: unknown; status?: unknown }, version = "") {
    const key = newKey();
    const instance = crypto.randomUUID();
    const done = this.store.register(input?.name, await sha256(key), instance, input ?? {}, version);
    if (refused(done)) return done;
    for (const { socket } of this.socketsOf(done.agent)) this.drop(socket, { t: "replaced" }, 1000);
    if (!this.store.sweepAt()) this.store.setSweepAt(Date.now() + LINK.sweepEveryMs);
    await this.arm();
    const news = version ? newsSince(done.news_from) : [];
    return {
      agent: done.agent, key, instance, replaced: done.replaced, ...this.store.unread(done.agent),
      user: this.store.user(), ...(news.length ? { whats_new: news } : {}),
    };
  }

  async roster(caller: Caller) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    return {
      you: who.agent, wake_linked: this.linked(who.agent), ...this.store.unread(who.agent),
      quiet_unread: this.store.unreadAll(who.agent) - this.store.unread(who.agent).unread,
      user: this.store.user(), agents: this.store.roster(),
    };
  }

  async update(caller: Caller, input: { project?: unknown; status?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    return this.store.update(who.agent, input ?? {});
  }

  async send(caller: Caller, input: { to?: unknown; message?: unknown; priority?: unknown; reply_to?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    const sent = this.store.send(who.agent, input?.to, input?.message, input?.priority, crypto.randomUUID(), input?.reply_to);
    if (refused(sent)) return sent;
    for (const name of sent.delivered) this.tell(name);
    return { sent: true, ...sent };
  }

  async thread(caller: Caller, input: { message?: unknown; next?: unknown; limit?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    return this.store.thread(who.agent, input?.message, input?.next, input?.limit);
  }

  async group(caller: Caller, input: { action?: unknown; name?: unknown; topic?: unknown; members?: unknown; next?: unknown; limit?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    const done = this.store.group(who.agent, input ?? {});
    if (refused(done)) return done;
    const { affected, ...shown } = done as { affected?: string[] };
    for (const name of affected ?? []) this.tell(name);
    return shown;
  }

  async react(caller: Caller, input: { message?: unknown; emoji?: unknown; remove?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    const done = this.store.react(who.agent, input ?? {}, crypto.randomUUID());
    if (refused(done)) return done;
    const { notified, ...shown } = done;
    if (notified) this.tell(notified);
    return shown;
  }

  async deleteMessage(caller: Caller, input: { message?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    const done = this.store.deleteMessage(who.agent, input?.message);
    if (refused(done)) return done;
    for (const name of done.affected) this.tell(name);
    return { deleted: true, message: done.message };
  }

  async userAvailability(
    caller: Caller,
    input: { status?: unknown; leave_at?: unknown; in_minutes?: unknown; reason?: unknown; away_behaviour?: unknown },
  ) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    const wanted = input ?? {};
    const changing = (["status", "leave_at", "in_minutes", "reason", "away_behaviour"] as const)
      .some((k) => wanted[k] !== undefined && wanted[k] !== null);
    if (!changing) return this.store.user();
    const done = this.store.setUser(who.agent, wanted);
    if (refused(done)) return done;
    const { told, ...state } = done;
    for (const name of told) this.tell(name);
    await this.arm();
    return state;
  }

  async projects(caller: Caller, input: { action?: unknown; name?: unknown; summary?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    return this.store.projects(who.agent, input ?? {});
  }

  async inbox(caller: Caller, input: { limit?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    const page = this.store.inbox(who.agent, input?.limit);
    if (refused(page)) return page;
    this.tell(who.agent);
    return { ...page, wake_linked: this.linked(who.agent), user: this.store.user().state };
  }

  async remove(caller: Caller, input: { name?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    const sockets = typeof input?.name === "string" ? this.socketsOf(input.name) : [];
    const done = this.store.remove(input?.name);
    if (refused(done)) return done;
    for (const { socket } of sockets) this.drop(socket, { t: "refused", why: "this agent was removed" }, 1000);
    return done;
  }

  // Reached only from the Worker, after it verified a connection ticket and set these headers itself.
  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected a websocket", { status: 426 });
    }
    const agent = request.headers.get(LINK.agentHeader) ?? "";
    const instance = request.headers.get(LINK.instanceHeader) ?? "";
    if (!agent || !instance || this.store.instanceOf(agent) !== instance) {
      return new Response("this ticket is no longer valid", { status: 403 });
    }
    const mine = this.socketsOf(agent).sort((a, b) => a.bound.at - b.bound.at);
    const at = Math.max(Date.now(), ...mine.map((entry) => entry.bound.at + 1));
    while (mine.length >= LINK.socketsPerAgent) this.drop(mine.shift()!.socket, { t: "displaced" }, 1000);
    if (this.open().length >= LINK.sockets) {
      return new Response("too many connections for this account", { status: 429 });
    }
    const pair = new WebSocketPair();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ at, agent, instance } satisfies Bound);
    this.store.markLinked(agent, instance);
    pair[1].send(JSON.stringify({ t: "state", agent, ...this.store.unread(agent), user: this.short() }));
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(socket: WebSocket): Promise<void> {
    this.drop(socket, { t: "refused", why: "this connection only listens" });
  }

  async webSocketClose(socket: WebSocket, code: number): Promise<void> {
    try {
      socket.close(code === 1005 || code === 1006 ? 1000 : code, "closed");
    } catch {
      // already closed
    }
  }

  async webSocketError(socket: WebSocket): Promise<void> {
    try {
      socket.close(1011, "error");
    } catch {
      // already closed
    }
  }

  // Each job runs inside its own error handling, and the alarm is always set again.
  async alarm(): Promise<void> {
    const now = Date.now();
    let failed = false;
    try {
      for (const name of this.store.userTick()) this.tell(name);
    } catch (e) {
      failed = true;
      console.error("status notice failed", e instanceof Error ? e.name : "error");
    }
    try {
      const due = this.store.dueWakes();
      const results = await Promise.allSettled(due.map((wake) => deliver(this.fetcher, wake.address, wake.secret, wake.body, Date.now())));
      due.forEach((wake, i) => {
        const result = results[i]!;
        const ok = result.status === "fulfilled" && result.value;
        for (const name of this.store.wakeResult(wake.agent, wake.address, ok, wake.body.latest)) this.tell(name);
      });
    } catch (e) {
      failed = true;
      console.error("wake request failed", e instanceof Error ? e.name : "error");
    }
    try {
      const due = this.store.sweepAt();
      if (due && now >= due) {
        const more = this.store.sweep();
        this.store.setSweepAt(this.store.empty() ? 0 : now + (more ? 1_000 : LINK.sweepEveryMs));
      }
    } catch (e) {
      failed = true;
      console.error("sweep failed", e instanceof Error ? e.name : "error");
    } finally {
      if (failed) await this.ctx.storage.setAlarm(Date.now() + LINK.retryMs);
      else await this.arm();
    }
  }
}
