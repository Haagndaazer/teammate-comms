import { createMcpHandler } from "agents/mcp/server";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import { Account } from "./account";
import { createApp, MCP_PATH, SERVICE_VERSION } from "./app";
import type { StageEnv } from "./stage";
import { buildServer } from "./tools";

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
    const build = () => buildServer({
      accountId: identity.accountId,
      stage: stage.name,
      version: SERVICE_VERSION,
      account: accountOf(env, identity.accountId),
    });
    return createMcpHandler(build, { route: MCP_PATH })(request, env, ctx);
  },
  async serveLink(env, { identity }) {
    return accountOf(env, identity.accountId).fetch("https://account/link", { headers: { upgrade: "websocket" } });
  },
});

export default { fetch: app } satisfies ExportedHandler<Env>;
