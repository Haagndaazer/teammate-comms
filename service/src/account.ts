import { DurableObject } from "cloudflare:workers";
import { AccountStore, BAD_KEY, refused, type Refusal } from "./account-store";

export const LINK = {
  sockets: 50,
  socketsPerAgent: 3,
  sweepEveryMs: 86_400_000,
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

export class Account extends DurableObject<Record<string, unknown>> {
  private store: AccountStore;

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

  private async arm(): Promise<void> {
    const due = this.store.sweepAt();
    if (due) await this.ctx.storage.setAlarm(Math.max(due, Date.now()));
    else await this.ctx.storage.deleteAlarm();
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
    const frame = JSON.stringify({ t: "state", agent, ...this.store.unread(agent) });
    for (const { socket, bound } of this.socketsOf(agent)) {
      if (bound.instance !== instance) continue;
      try {
        socket.send(frame);
      } catch {
        // already gone
      }
    }
  }

  async register(input: { name?: unknown; kind?: unknown; project?: unknown; status?: unknown }) {
    const key = newKey();
    const instance = crypto.randomUUID();
    const done = this.store.register(input?.name, await sha256(key), instance, input ?? {});
    if (refused(done)) return done;
    for (const { socket } of this.socketsOf(done.agent)) this.drop(socket, { t: "replaced" }, 1000);
    if (!this.store.sweepAt()) this.store.setSweepAt(Date.now() + LINK.sweepEveryMs);
    await this.arm();
    return { agent: done.agent, key, instance, replaced: done.replaced, ...this.store.unread(done.agent) };
  }

  async roster(caller: Caller) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    return { you: who.agent, wake_linked: this.linked(who.agent), ...this.store.unread(who.agent), agents: this.store.roster() };
  }

  async update(caller: Caller, input: { project?: unknown; status?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    return this.store.update(who.agent, input ?? {});
  }

  async send(caller: Caller, input: { to?: unknown; message?: unknown; priority?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    const sent = this.store.send(who.agent, input?.to, input?.message, input?.priority, crypto.randomUUID());
    if (refused(sent)) return sent;
    this.tell(sent.to);
    return { sent: true, ...sent };
  }

  async inbox(caller: Caller, input: { limit?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    const page = this.store.inbox(who.agent, input?.limit);
    if (refused(page)) return page;
    this.tell(who.agent);
    return { ...page, wake_linked: this.linked(who.agent) };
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
    pair[1].send(JSON.stringify({ t: "state", agent, ...this.store.unread(agent) }));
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

  async alarm(): Promise<void> {
    const now = Date.now();
    const due = this.store.sweepAt();
    if (due && now >= due) {
      const more = this.store.sweep();
      this.store.setSweepAt(this.store.empty() ? 0 : now + (more ? 1_000 : LINK.sweepEveryMs));
    }
    await this.arm();
  }
}
