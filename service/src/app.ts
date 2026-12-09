import type { JWTVerifyGetKey } from "jose";
import { bearer, identify, ProviderDown, uuidv5, type Identity } from "./auth";
import { readStage, type Stage, type StageEnv } from "./stage";
import { canIssue, readTicket, type TicketClaims } from "./ticket";
import { serveFiles, type FileParts } from "./files";
import { serveWeb, type WebParts } from "./web";
import { deletedUser, EVENT } from "./workos";

export const SERVICE_VERSION = "0.24.1";
export const METADATA_PATH = "/.well-known/oauth-protected-resource";
export const MCP_PATH = "/mcp";
export const LINK_PATH = "/link";
export const LEAVE_PATH = "/link/leave";
export const ANSWERED_PATH = "/link/answered";
export const PROJECT_PATH = "/link/project";
export const WORKOS_EVENTS_PATH = "/hooks/workos";
const PROJECT_BODY_MAX = 2048;

async function readUpTo(request: Request, max: number): Promise<string> {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const parts: Uint8Array[] = [];
  let size = 0;
  while (size < max) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
    size += value.length;
  }
  await reader.cancel().catch(() => undefined);
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.length;
  }
  return new TextDecoder().decode(all).slice(0, max);
}

export interface AppParts {
  keysFor(issuer: string): JWTVerifyGetKey;
  serveMcp(request: Request, env: StageEnv, ctx: ExecutionContext, who: { identity: Identity; stage: Stage }): Promise<Response>;
  serveLink(env: StageEnv, claims: TicketClaims): Promise<Response>;
  // false when the person removed this sign-in.
  signIn?(request: Request, env: StageEnv, identity: Identity): Promise<boolean>;
  leave?(env: StageEnv, claims: TicketClaims): Promise<unknown>;
  answered?(env: StageEnv, claims: TicketClaims): Promise<unknown>;
  // The session's plugin says where its project lives. Returns what the agent should be told about its project.
  project?(env: StageEnv, claims: TicketClaims, location: string): Promise<object | null>;
  // The sign-in provider says this person was deleted there.
  userDeleted?(env: StageEnv, accountId: string, subject: string): Promise<unknown>;
  web?: Omit<WebParts, "version">;
  files?: FileParts;
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

const HSTS = "max-age=31536000; includeSubDomains";

export function withHsts(response: Response): Response {
  if (response.status === 101 || (response as Response & { webSocket?: unknown }).webSocket) return response;
  try {
    response.headers.set("strict-transport-security", HSTS);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set("strict-transport-security", HSTS);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  }
}

export function createApp(parts: AppParts) {
  const route = createRouter(parts);
  return async function fetch(request: Request, env: StageEnv, ctx: ExecutionContext): Promise<Response> {
    return withHsts(await route(request, env, ctx));
  };
}

function createRouter(parts: AppParts) {
  return async function route(request: Request, env: StageEnv, ctx: ExecutionContext): Promise<Response> {
    const stage = readStage(env);
    if ("error" in stage) return json({ error: "the service is not configured" }, 503);
    const path = new URL(request.url).pathname;

    if (request.method === "GET" && path === "/health") {
      return json({ ok: true, stage: stage.name, version: SERVICE_VERSION, sign_in: stage.issuer !== null });
    }

    if (request.method === "GET" && (path === METADATA_PATH || path === `${METADATA_PATH}${MCP_PATH}`)) {
      if (!stage.issuer) return json({ error: "sign-in is not set up" }, 503);
      return json({
        resource: stage.mcpResource,
        authorization_servers: [stage.issuer],
        bearer_methods_supported: ["header"],
      });
    }

    if (path === PROJECT_PATH && parts.project) {
      if (request.method !== "POST") return json({ error: "use POST" }, 405);
      if (request.headers.has("origin")) return json({ error: "not available from a web page" }, 403);
      const claims = await readTicket(
        [env.LINK_KEY, env.LINK_KEY_PREVIOUS], stage.name, bearer(request.headers.get("authorization")), Date.now() / 1000,
      );
      if (!claims) return json({ ok: true });
      const sent = await readUpTo(request, PROJECT_BODY_MAX + 1);
      let location: unknown;
      try {
        location = sent.length <= PROJECT_BODY_MAX ? (JSON.parse(sent) as { location?: unknown })?.location : undefined;
      } catch {
        location = undefined;
      }
      const placed = claims && typeof location === "string" ? await parts.project(env, claims, location) : null;
      return json(placed ?? { ok: true });
    }

    if (path === WORKOS_EVENTS_PATH && parts.userDeleted) {
      if (request.method !== "POST") return json({ error: "use POST" }, 405);
      if (!stage.issuer || !env.WORKOS_WEBHOOK_SECRET) return json({ error: "not set up" }, 503);
      const body = await readUpTo(request, EVENT.bodyMax + 1);
      const user = await deletedUser(body, request.headers.get("workos-signature"), env.WORKOS_WEBHOOK_SECRET, Date.now());
      if (user === null) return json({ error: "the signature does not hold" }, 401);
      if (user !== "other") await parts.userDeleted(env, await uuidv5(`${stage.issuer}|${user}`), user);
      console.log(user === "other" ? "provider event ignored" : "provider account removal handled");
      return json({ ok: true });
    }

    const told = path === LEAVE_PATH ? parts.leave : path === ANSWERED_PATH ? parts.answered : undefined;
    if (told) {
      if (request.method !== "POST") return json({ error: "use POST" }, 405);
      if (request.headers.has("origin")) return json({ error: "not available from a web page" }, 403);
      const claims = await readTicket(
        [env.LINK_KEY, env.LINK_KEY_PREVIOUS], stage.name, bearer(request.headers.get("authorization")), Date.now() / 1000,
      );
      if (claims) await told(env, claims);
      return json({ ok: true });
    }

    if (path === LINK_PATH) {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return json({ error: "expected a websocket" }, 426);
      if (request.headers.has("origin")) return json({ error: "not available from a web page" }, 403);
      if (!(await canIssue(env.LINK_KEY))) return json({ error: "waking is not set up" }, 503);
      const claims = await readTicket(
        [env.LINK_KEY, env.LINK_KEY_PREVIOUS], stage.name, bearer(request.headers.get("authorization")), Date.now() / 1000,
      );
      if (!claims) return json({ error: "this ticket is not valid. Register again for a new one" }, 401);
      return parts.serveLink(env, claims);
    }

    if (path === MCP_PATH) {
      if (!stage.issuer) return json({ error: "sign-in is not set up" }, 503);
      const refuse = () => json({ error: "sign in to use this server" }, 401, {
        "www-authenticate": `Bearer resource_metadata="${stage.origin}${METADATA_PATH}"`,
      });
      const token = bearer(request.headers.get("authorization"));
      if (!token) return refuse();
      let identity: Awaited<ReturnType<typeof identify>>;
      try {
        identity = await identify(token, { issuer: stage.issuer, audience: stage.mcpResource, keys: parts.keysFor(stage.issuer) });
      } catch (e) {
        if (!(e instanceof ProviderDown)) throw e;
        return json({ error: "the sign-in provider could not be reached to check your sign-in. Nothing is wrong with it: try again in a minute" }, 503, { "retry-after": "30" });
      }
      if (!identity) return refuse();
      if (parts.signIn && !(await parts.signIn(request, env, identity))) return refuse();
      return parts.serveMcp(request, env, ctx, { identity, stage });
    }

    if (parts.files) {
      const answered = await serveFiles(request, env, path, parts.files);
      if (answered) return answered;
    }

    if (parts.web) {
      const answered = await serveWeb(request, env, stage, { ...parts.web, version: SERVICE_VERSION });
      if (answered) return answered;
    }

    return json({ error: "not found" }, 404);
  };
}
