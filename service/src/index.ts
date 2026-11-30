import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import { createApp, MCP_PATH, SERVICE_VERSION } from "./app";
import type { StageEnv } from "./stage";

const keySets = new Map<string, JWTVerifyGetKey>();

function keysFor(issuer: string): JWTVerifyGetKey {
  let keys = keySets.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`${issuer}/oauth2/jwks`));
    keySets.set(issuer, keys);
  }
  return keys;
}

const app = createApp({
  keysFor,
  async serveMcp(request, env, ctx, { identity, stage }) {
    const build = () => {
      const server = new McpServer({ name: "teammate-comms", version: SERVICE_VERSION });
      server.registerTool(
        "whoami",
        { description: "Shows which account and which stage of the service this connection is signed in to." },
        async () => ({
          content: [{ type: "text", text: JSON.stringify({ account: identity.accountId, stage: stage.name, version: SERVICE_VERSION }) }],
        }),
      );
      return server;
    };
    return createMcpHandler(build, { route: MCP_PATH })(request, env, ctx);
  },
});

export default { fetch: app } satisfies ExportedHandler<StageEnv>;
