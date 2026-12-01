import { createMcpHandler } from "agents/mcp/server";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import { Account, LINK } from "./account";
import { Directory, SendCap } from "./directory";
import { refused } from "./account-store";
import { createApp, MCP_PATH, SERVICE_VERSION } from "./app";
import { fileAddress } from "./files";
import { receiveMail, type InboundMessage } from "./mail-in";
import { readStage } from "./stage";
import type { StageEnv } from "./stage";
import { mintTicket } from "./ticket";
import { codeParts } from "./code-mode";
import { buildCodeServer, buildServer, type AccountApi } from "./tools";

export { Account, Directory, SendCap };

export interface Env extends StageEnv {
  ACCOUNT: DurableObjectNamespace<Account>;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  DIRECTORY: DurableObjectNamespace<Directory>;
  LOADER?: unknown;
}

const directoryOf = (env: StageEnv) => {
  const namespace = (env as Env).DIRECTORY;
  return namespace.get(namespace.idFromName("directory"));
};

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
      emailAddresses: (caller) => stub.emailAddresses(caller),
      emailSend: (caller, input) => stub.emailSend(caller, input),
      async emailAttach(caller, input) {
        const done = (await stub.emailAttach(caller, input)) as { attachment?: string; ticket?: string; expires_in_seconds?: number };
        if (!done.ticket) return done;
        const address = fileAddress(stage.origin, "up", identity.accountId, done.ticket);
        return {
          attachment: done.attachment, expires_in_seconds: done.expires_in_seconds, upload_address: address,
          upload_with: `curl --fail --upload-file FILE "${address}"`,
          next: "Run upload_with in your shell with FILE replaced by the file's path, then pass attachment to email_send. Never paste file contents into a tool.",
        };
      },
      async emailAttachments(caller, input) {
        const done = (await stub.emailAttachments(caller, input)) as unknown as {
          needs_approval?: boolean; approval?: string; files?: { ticket: string }[]; error?: string;
        } & Record<string, unknown>;
        if (done.needs_approval && done.approval) {
          return {
            ...done, link: `${stage.origin}/approve/${done.approval}`,
            next: "Your user must approve fetching this email's attachments. Give them this link, then call fetch again once your inbox says it was approved.",
          };
        }
        if (!Array.isArray(done.files)) return done;
        return {
          ...done, saved: false, origin: stage.origin,
          files: done.files.map(({ ticket, ...file }) => ({ ...file, url: fileAddress(stage.origin, "dl", identity.accountId, ticket) })),
          next: "The Teammate Comms plugin saves these files and replaces this reply with where they are. If you can read this, the plugin did not run: tell your user, and do not download the files yourself.",
        };
      },
      async requestApproval(caller, input) {
        const done = (await stub.requestApproval(caller, input)) as { approval?: string; expires_in_minutes?: number; error?: string };
        if (!done.approval) return done;
        return {
          ...done,
          link: `${stage.origin}/approve/${done.approval}`,
          next: "Give this link to your user. Nothing changes until they open it, signed in, and approve. You are told the outcome in your inbox.",
        };
      },
    };
    const context = { accountId: identity.accountId, stage: stage.name, version: SERVICE_VERSION, account };
    const loader = (env as Env).LOADER;
    const wanted = env.MCP_MODE === "code" || env.MCP_MODE === "both";
    if (wanted && !loader) console.warn("MCP_MODE asks for the code tool but this Worker has no LOADER binding; serving the plain tools");
    const scripts = wanted && loader;
    const build = () => (scripts
      ? buildCodeServer(context, codeParts(loader, (caller) => stub.codeAllowed(caller)), env.MCP_MODE === "both")
      : buildServer(context));
    return createMcpHandler(build, { route: MCP_PATH })(request, env, ctx);
  },
  web: {
    async dashboard(env, accountId, action, input) {
      if (action === "account/delete") {
        const done = (await accountOf(env, accountId).dashboard(action, input)) as { deleted?: boolean };
        if (done.deleted) await directoryOf(env).release(accountId);
        return done;
      }
      if (action !== "email/username") return accountOf(env, accountId).dashboard(action, input);
      const claimed = await directoryOf(env).claim(accountId, input.username);
      return "error" in claimed ? claimed : accountOf(env, accountId).dashboard(action, { username: claimed.username });
    },
    validAfter: (env, accountId) => accountOf(env, accountId).sessionsValidAfter(),
    async asset(env, request, path) {
      const assets = (env as Env).ASSETS;
      if (!assets) return new Response("not found", { status: 404 });
      return assets.fetch(new Request(new URL(path, request.url), { method: "GET" }));
    },
  },
  files: {
    uploadSize: (env, account, ticket) => accountOf(env, account).emailUploadSize(ticket),
    upload: (env, account, ticket, bytes) => accountOf(env, account).emailUpload(ticket, bytes),
    download: (env, account, ticket) => accountOf(env, account).emailDownload(ticket),
  },
  leave: (env, claims) => accountOf(env, claims.account).linkLeave(claims.agent, claims.instance),
  answered: (env, claims) => accountOf(env, claims.account).linkAnswered(claims.agent, claims.instance),
  async serveLink(env, claims) {
    return accountOf(env, claims.account).fetch("https://account/link", {
      headers: { upgrade: "websocket", [LINK.agentHeader]: claims.agent, [LINK.instanceHeader]: claims.instance },
    });
  },
});

export default {
  fetch: app,
  async email(message: InboundMessage, env: Env) {
    const stage = readStage(env);
    if ("error" in stage || !env.MAIL_DOMAIN) return message.setReject("this address does not accept mail");
    await receiveMail(message, {
      domain: env.MAIL_DOMAIN,
      lookup: (username) => directoryOf(env).lookup(username),
      knows: (account, to) => accountOf(env, account).emailKnows(to),
      receive: (account, mail) => accountOf(env, account).emailReceive(mail),
    });
  },
} satisfies ExportedHandler<Env>;
