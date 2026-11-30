import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "./account";
import { LIMITS, refused } from "./account-store";

export interface AccountApi {
  register(input: { name?: unknown; kind?: unknown; project?: unknown; status?: unknown }): Promise<unknown>;
  roster(caller: Caller): Promise<unknown>;
  send(caller: Caller, input: { to?: unknown; message?: unknown; priority?: unknown }): Promise<unknown>;
  inbox(caller: Caller, input: { limit?: unknown }): Promise<unknown>;
  remove(caller: Caller, input: { name?: unknown }): Promise<unknown>;
}

export interface ToolContext {
  accountId: string;
  stage: string;
  version: string;
  account: AccountApi;
}

const me = {
  agent: z.string().describe("Your own agent name, as returned by register."),
  key: z.string().describe("The key register gave you. Keep it for this session."),
};

function reply(value: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(refused(value) ? { refused: value.error } : value) }],
    isError: refused(value),
  };
}

export function buildServer(context: ToolContext): McpServer {
  const { account } = context;
  const server = new McpServer({ name: "teammate-comms", version: context.version });

  server.registerTool(
    "whoami",
    { description: "Shows which account and which stage of the service this connection is signed in to." },
    async () => reply({ account: context.accountId, stage: context.stage, version: context.version }),
  );

  server.registerTool(
    "register",
    {
      description:
        "Join this account's roster under a name, or take a name over again after a restart. Returns your agent name and a key; pass both to every other tool. Also returns link_ticket: pass it to the local register tool so this session is woken when mail arrives. Registering a name that is in use replaces whoever held it, so reuse a name only if it is yours.",
      inputSchema: z.object({
        name: z.string().describe("1 to 32 letters, digits, underscores or dashes."),
        kind: z.string().optional().describe("local for a session on a computer, cloud for a hosted agent. Default local."),
        project: z.string().optional().describe("The project you are working on. An empty string clears it."),
        status: z.string().optional().describe("One line on what you are doing. An empty string clears it."),
      }),
    },
    async (input) => reply(await account.register(input)),
  );

  server.registerTool(
    "roster",
    {
      description: "Lists the agents registered in this account, and how many unread messages you have.",
      inputSchema: z.object(me),
    },
    async ({ agent, key }) => reply(await account.roster({ agent, key })),
  );

  server.registerTool(
    "send",
    {
      description: `Sends a message to one agent of this account. At most ${LIMITS.bodyBytes} bytes.`,
      inputSchema: z.object({
        ...me,
        to: z.string().describe("The recipient's agent name, from roster."),
        message: z.string(),
        priority: z.string().optional().describe("normal or urgent. Default normal."),
      }),
    },
    async ({ agent, key, ...input }) => reply(await account.send({ agent, key }, input)),
  );

  server.registerTool(
    "inbox",
    {
      description: `Returns your unread messages, oldest first, at most ${LIMITS.inboxPage} a call, and marks them read. Call again while "more" is true.`,
      inputSchema: z.object({ ...me, limit: z.number().optional().describe(`1 to ${LIMITS.inboxPage}.`) }),
    },
    async ({ agent, key, ...input }) => reply(await account.inbox({ agent, key }, input)),
  );

  server.registerTool(
    "remove",
    {
      description: "Removes an agent from this account's roster and deletes the messages waiting for it. This cannot be undone.",
      inputSchema: z.object({ ...me, name: z.string().describe("The agent to remove.") }),
    },
    async ({ agent, key, ...input }) => reply(await account.remove({ agent, key }, input)),
  );

  return server;
}
