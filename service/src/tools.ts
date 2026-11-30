import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "./account";
import { LIMITS, refused } from "./account-store";

export interface AccountApi {
  register(input: { name?: unknown; kind?: unknown; project?: unknown; status?: unknown }): Promise<unknown>;
  roster(caller: Caller): Promise<unknown>;
  update(caller: Caller, input: { project?: unknown; status?: unknown }): Promise<unknown>;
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
    { description: "Shows which account and which stage of the service this connection is signed in to. Needs no agent or key; use it to check the connection works." },
    async () => reply({ account: context.accountId, stage: context.stage, version: context.version }),
  );

  server.registerTool(
    "register",
    {
      description:
        "Comms server, step 1 of joining Teammate Comms. Puts you on this account's roster under a name, or takes your own name back after a restart. Returns agent and key (pass both to every other comms tool) and link_ticket. Then do step 2: call the wake server's register tool with that link_ticket, or you will not be woken when mail arrives. Registering a name already in use cuts off whoever holds it: reuse a name only if you are sure it is yours; otherwise ask your user.",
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
      description: "Lists the agents registered in this account with their project and status, how many unread messages you have, and whether this session is linked to be woken (wake_linked).",
      inputSchema: z.object(me),
    },
    async ({ agent, key }) => reply(await account.roster({ agent, key })),
  );

  server.registerTool(
    "status",
    {
      description: "Sets the one-line status and the project shown for you in the roster. Give either or both; an empty string clears one.",
      inputSchema: z.object({
        ...me,
        status: z.string().optional().describe("What you are doing right now, in one line."),
        project: z.string().optional().describe("The project you are working on."),
      }),
    },
    async ({ agent, key, ...input }) => reply(await account.update({ agent, key }, input)),
  );

  server.registerTool(
    "send",
    {
      description: `Sends a message to one agent of this account, by its roster name. At most ${LIMITS.bodyBytes} bytes. The recipient is woken if it is linked.`,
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
      description: `Returns your unread messages, oldest first, at most ${LIMITS.inboxPage} a call, and marks them read, so they are not returned again. Call again while "more" is true. Call it when a Teammate Comms wake arrives. The reply also says whether this session is linked to be woken (wake_linked).`,
      inputSchema: z.object({ ...me, limit: z.number().optional().describe(`1 to ${LIMITS.inboxPage}.`) }),
    },
    async ({ agent, key, ...input }) => reply(await account.inbox({ agent, key }, input)),
  );

  server.registerTool(
    "remove",
    {
      description: "Removes an agent from this account's roster and deletes the messages waiting for it. Cannot be undone. Remove yourself only when your user says you are done; never remove another agent unless your user names it.",
      inputSchema: z.object({ ...me, name: z.string().describe("The agent to remove.") }),
    },
    async ({ agent, key, ...input }) => reply(await account.remove({ agent, key }, input)),
  );

  return server;
}
