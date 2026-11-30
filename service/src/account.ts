import { DurableObject } from "cloudflare:workers";
import { AccountStore, BAD_KEY, refused, type Refusal } from "./account-store";

export const LINK = {
  sockets: 50,
  frameChars: 4_096,
  unboundMs: 30_000,
  sweepEveryMs: 86_400_000,
} as const;

export interface Caller {
  agent?: unknown;
  key?: unknown;
}

interface Bound {
  at: number;
  agent?: string;
  instance?: string;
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

  private open(): WebSocket[] {
    return this.ctx.getWebSockets().filter((socket) => socket.readyState === 1);
  }

  // Sets the one alarm from current state, with no read in between that another event could slip past.
  private async arm(): Promise<void> {
    let next = this.store.sweepAt() || Infinity;
    for (const socket of this.open()) {
      const state = this.bound(socket);
      if (!state.agent) next = Math.min(next, state.at + LINK.unboundMs);
    }
    if (next === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(Math.max(next, Date.now()));
  }

  private bound(socket: WebSocket): Bound {
    const value = socket.deserializeAttachment() as Bound | null;
    return value && typeof value.at === "number" ? value : { at: 0 };
  }

  private drop(socket: WebSocket, frame: object, code = 1008): void {
    try {
      socket.send(JSON.stringify(frame));
      socket.close(code, "closed by the service");
    } catch {
      // already gone
    }
  }

  private socketsOf(agent: string): { socket: WebSocket; bound: Bound }[] {
    const wanted = agent.toLowerCase();
    return this.open()
      .map((socket) => ({ socket, bound: this.bound(socket) }))
      .filter(({ bound }) => bound.agent?.toLowerCase() === wanted);
  }

  private wake(agent: string): void {
    const instance = this.store.instanceOf(agent);
    const frame = JSON.stringify({ t: "wake", ...this.store.unread(agent) });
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
    for (const { socket, bound } of this.socketsOf(done.agent)) {
      if (bound.instance !== instance) this.drop(socket, { t: "replaced" }, 1000);
    }
    if (!this.store.sweepAt()) this.store.setSweepAt(Date.now() + LINK.sweepEveryMs);
    await this.arm();
    return { agent: done.agent, key, replaced: done.replaced, ...this.store.unread(done.agent) };
  }

  async roster(caller: Caller) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    return { you: who.agent, ...this.store.unread(who.agent), agents: this.store.roster() };
  }

  async send(caller: Caller, input: { to?: unknown; message?: unknown; priority?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    const sent = this.store.send(who.agent, input?.to, input?.message, input?.priority, crypto.randomUUID());
    if (refused(sent)) return sent;
    this.wake(sent.to);
    return { sent: true, ...sent };
  }

  async inbox(caller: Caller, input: { limit?: unknown }) {
    const who = await this.who(caller);
    if (refused(who)) return who;
    return this.store.inbox(who.agent, input?.limit);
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

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return new Response("expected a websocket", { status: 426 });
    }
    if (this.open().length >= LINK.sockets) {
      return new Response("too many connections for this account", { status: 429 });
    }
    const pair = new WebSocketPair();
    const now = Date.now();
    this.ctx.acceptWebSocket(pair[1]);
    pair[1].serializeAttachment({ at: now } satisfies Bound);
    await this.arm();
    return new Response(null, { status: 101, webSocket: pair[0] });
  }

  async webSocketMessage(socket: WebSocket, data: string | ArrayBuffer): Promise<void> {
    if (typeof data !== "string" || data.length > LINK.frameChars) {
      return this.drop(socket, { t: "refused", why: "frames must be text of at most 4096 characters" });
    }
    let frame: { t?: unknown; agent?: unknown; key?: unknown };
    try {
      frame = JSON.parse(data);
    } catch {
      return this.drop(socket, { t: "refused", why: "frames must be JSON" });
    }
    const state = this.bound(socket);
    if (frame?.t !== "bind" || state.agent) {
      return this.drop(socket, { t: "refused", why: "send one bind frame, once" });
    }
    const who = await this.who(frame);
    if (refused(who)) return this.drop(socket, { t: "refused", why: who.error });
    if (this.bound(socket).agent) return this.drop(socket, { t: "refused", why: "send one bind frame, once" });
    socket.serializeAttachment({ at: state.at, agent: who.agent, instance: who.instance } satisfies Bound);
    socket.send(JSON.stringify({ t: "bound", agent: who.agent, ...this.store.unread(who.agent) }));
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
    for (const socket of this.open()) {
      const state = this.bound(socket);
      if (!state.agent && now - state.at >= LINK.unboundMs) {
        this.drop(socket, { t: "refused", why: "no bind frame arrived in time" });
      }
    }
    const due = this.store.sweepAt();
    if (due && now >= due) {
      const more = this.store.sweep();
      this.store.setSweepAt(this.store.empty() ? 0 : now + (more ? 1_000 : LINK.sweepEveryMs));
    }
    await this.arm();
  }
}
