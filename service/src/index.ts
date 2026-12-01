import { createMcpHandler } from "agents/mcp/server";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import { Account, LINK } from "./account";
import { refused } from "./account-store";
import { createApp, MCP_PATH, SERVICE_VERSION } from "./app";
import type { StageEnv } from "./stage";
import { mintTicket } from "./ticket";
import { buildServer, type AccountApi } from "./tools";

export { Account };

export interface Env extends StageEnv {
  ACCOUNT: DurableObjectNamespace<Account>;
}

const keySets = new Map<string, JWTVerifyGetKey>();

function keysFor(issuer: string): JWTVerifyGetKey {
  let keys = keySets.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`${issuer}/oauth2/jwks`));
    keySets.set(issuer, keys);
  }
  return keys;
}

const accountOf = (env: StageEnv, accountId: string) => {
  const namespace = (env as Env).ACCOUNT;
  return namespace.get(namespace.idFromName(accountId));
};

const app = createApp({
  keysFor,
  async serveMcp(request, env, ctx, { identity, stage }) {
    const stub = accountOf(env, identity.accountId);
    const account: AccountApi = {
      async register(input) {
        const done = await stub.register(input, SERVICE_VERSION);
        if (refused(done)) return done;
        const { instance, ...shown } = done;
        const ticket = stage.link
          ? await mintTicket(env.LINK_KEY, { stage: stage.name, account: identity.accountId, agent: done.agent, instance }, Date.now() / 1000)
          : null;
        return {
          ...shown,
          link_ticket: ticket,
          wake: ticket
            ? "The Teammate Comms plugin uses link_ticket to link this session for waking; you do nothing with it and must not write it anywhere. Seeing it here means the plugin did not link this session, so you will not be woken: read mail with inbox."
            : "Waking is not available on this server; check your inbox yourself.",
        };
      },
      roster: (caller) => stub.roster(caller),
      update: (caller, input) => stub.update(caller, input),
      send: (caller, input) => stub.send(caller, input),
      inbox: (caller, input) => stub.inbox(caller, input),
      remove: (caller, input) => stub.remove(caller, input),
      thread: (caller, input) => stub.thread(caller, input),
      group: (caller, input) => stub.group(caller, input),
      react: (caller, input) => stub.react(caller, input),
      deleteMessage: (caller, input) => stub.deleteMessage(caller, input),
      userAvailability: (caller, input) => stub.userAvailability(caller, input),
      projects: (caller, input) => stub.projects(caller, input),
    };
    const build = () => buildServer({ accountId: identity.accountId, stage: stage.name, version: SERVICE_VERSION, account });
    return createMcpHandler(build, { route: MCP_PATH })(request, env, ctx);
  },
  async serveLink(env, claims) {
    return accountOf(env, claims.account).fetch("https://account/link", {
      headers: { upgrade: "websocket", [LINK.agentHeader]: claims.agent, [LINK.instanceHeader]: claims.instance },
    });
  },
});

export default { fetch: app } satisfies ExportedHandler<Env>;
