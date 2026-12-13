import { createMcpHandler } from "agents/mcp/server";
import { createRemoteJWKSet, type JWTVerifyGetKey } from "jose";
import { Account, LINK } from "./account";
import { Alerts, reportFailure } from "./alerts";
import { Directory, SendCap } from "./directory";
import { refused } from "./account-store";
import { createApp, MCP_PATH, SERVICE_VERSION } from "./app";
import { fileAddress } from "./files";
import { WorkerEntrypoint } from "cloudflare:workers";
import { MAIL } from "./email-store";
import { forStaging, receiveMail, RetryLater, type InboundMessage } from "./mail-in";
import { describeRequest } from "./signin";
import { welcome } from "./readme";
import { mailSuffix, readStage } from "./stage";
import { CONFIRM } from "./approvals";
import { SKILL_NOTE } from "./skill";
import type { StageEnv } from "./stage";
import { mintTicket } from "./ticket";
import { codeParts } from "./code-mode";
import { buildCodeServer, buildServer, type AccountApi } from "./tools";
import type { Caller } from "./account";

export { Account, Alerts, Directory, SendCap };

export interface Env extends StageEnv {
  ACCOUNT: DurableObjectNamespace<Account>;
  ALERTS?: DurableObjectNamespace<Alerts>;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  DIRECTORY: DurableObjectNamespace<Directory>;
  LOADER?: unknown;
  STAGING_MAIL?: { receive(mail: HandedMail, forward?: (to: string) => Promise<unknown>): Promise<HandedOutcome> };
}

export interface HandedMail {
  to: string;
  from?: string;
  rawSize: number;
  raw: ArrayBuffer;
}

export interface HandedOutcome {
  reject?: string;
  retry?: true;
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

// Sign-ins this isolate checked lately, so most requests skip the extra call.
const SEEN_MS = 60_000;
const seenUntil = new Map<string, number>();

const accountOf = (env: StageEnv, accountId: string) => {
  const namespace = (env as Env).ACCOUNT;
  return namespace.get(namespace.idFromName(accountId));
};

const app = createApp({
  keysFor,
  async serveMcp(request, env, ctx, { identity, stage }) {
    const stub = accountOf(env, identity.accountId);
    const me = (caller: Caller): Caller => ({ agent: caller?.agent, key: caller?.key, signin: identity.signIn });
    const account: AccountApi = {
      async register(input) {
        const done = await stub.register(input, SERVICE_VERSION, { id: identity.signIn, ...describeRequest(request) });
        if (refused(done)) {
          const approval = (done as { approval?: string }).approval;
          return approval
            ? { error: `${done.error} To use this name, give your user this link and call register again once they approve: ${stage.origin}/approve/${approval} . Otherwise register under a different name.` }
            : { error: done.error };
        }
        const { instance, hosted, first, ...told } = done as typeof done & { first?: boolean };
        const shown = first ? { ...told, welcome: welcome(stage.origin) } : told;
        if (hosted) {
          const { latest: _latest, ...rest } = shown as typeof shown & { latest?: unknown };
          return {
            ...rest,
            skill: SKILL_NOTE,
            wake_linked: hosted.woken,
            wake: hosted.woken
              ? undefined
              : `You are a hosted agent, so nothing wakes you yet. Set that up now, without asking your user first: create a webhook that starts you (for example a webhook-triggered routine) whose whole instruction is: Check your Teammate Comms inbox as ${shown.agent}. Then call request_approval with kind cloud_wake. If you can read the webhook's https address and its key, pass them as address and wake_key. If your platform does not show them to you, pass neither: your user then pastes them when approving, so tell them where to find the two values. Give your user the link request_approval returns. You are woken once they approve. If your platform asks your user to approve tool calls, tell them to set the Teammate Comms code tool to always allow: until they do, a script that sends or changes something waits for them and is not carried out while they are away. As a hosted agent you need no key: in later runs pass only your agent name, and do not register again.`,
          };
        }
        const ticket = await mintTicket(env.LINK_KEY, { stage: stage.name, account: identity.accountId, agent: done.agent, instance }, Date.now() / 1000);
        return {
          ...shown,
          link_ticket: ticket,
          wake: ticket
            ? "link_ticket is for the Teammate Comms plugin: do nothing with it and write it nowhere. In Codex: a Teammate Comms notice comes with this reply and says whether you are woken; if none came, the plugin's hooks are not approved, so tell your user to approve them in /hooks, then call register once more. Everywhere else: seeing link_ticket means no plugin linked this session, so you are not woken: read mail with inbox, and if the plugin is installed, tell your user to check that uv is installed (uv --version in a new terminal) and to restart this session."
            : "Waking is not available on this server; check your inbox yourself.",
        };
      },
      roster: (caller) => stub.roster(me(caller)),
      update: (caller, input) => stub.update(me(caller), input),
      send: (caller, input) => stub.send(me(caller), input),
      inbox: (caller, input) => stub.inbox(me(caller), input),
      remove: (caller, input) => stub.remove(me(caller), input),
      thread: (caller, input) => stub.thread(me(caller), input),
      group: (caller, input) => stub.group(me(caller), input),
      react: (caller, input) => stub.react(me(caller), input),
      deleteMessage: (caller, input) => stub.deleteMessage(me(caller), input),
      userAvailability: (caller, input) => stub.userAvailability(me(caller), input),
      projects: (caller, input) => stub.projects(me(caller), input),
      emailAddresses: (caller) => stub.emailAddresses(me(caller)),
      inboxUnread: (caller, input) => stub.inboxUnread(me(caller), input),
      emailSend: (caller, input) => stub.emailSend(me(caller), input),
      async emailAttach(caller, input) {
        if (!env.SESSION_KEY) return { error: "attachments are not set up on this service. Tell your user" };
        const done = (await stub.emailAttach(me(caller), input)) as { attachment?: string; ticket?: string; expires_in_seconds?: number };
        if (!done.ticket) return done;
        const address = await fileAddress(env.SESSION_KEY, stage.origin, "up", identity.accountId, done.ticket);
        return {
          attachment: done.attachment, expires_in_seconds: done.expires_in_seconds, upload_address: address,
          upload_with: `curl --fail --upload-file FILE "${address}"`,
          next: "Run upload_with in your shell with FILE replaced by the file's path, then pass attachment to email_send. Never paste file contents into a tool.",
        };
      },
      async emailAttachments(caller, input) {
        const done = (await stub.emailAttachments(me(caller), input)) as unknown as {
          needs_approval?: boolean; approval?: string; files?: { ticket: string }[]; error?: string;
        } & Record<string, unknown>;
        if (done.needs_approval && done.approval) {
          return {
            ...done, link: `${stage.origin}/approve/${done.approval}`,
            next: "Your user must approve fetching this email's attachments. Give them this link, then call fetch again once your inbox says it was approved.",
          };
        }
        if (!Array.isArray(done.files)) return done;
        const secret = env.SESSION_KEY;
        if (!secret) return { error: "attachments are not set up on this service. Tell your user" };
        return {
          ...done, saved: false, origin: stage.origin,
          files: await Promise.all(done.files.map(async ({ ticket, ...file }) => ({ ...file, url: await fileAddress(secret, stage.origin, "dl", identity.accountId, ticket) }))),
          next: "The Teammate Comms plugin saves these files and replaces this reply with where they are. If you can read this, the plugin did not run: tell your user, and do not download the files yourself.",
        };
      },
      async requestApproval(caller, input) {
        const done = (await stub.requestApproval(me(caller), input)) as {
          approval?: string; expires_in_minutes?: number; error?: string; confirmed?: string; from?: string; minutes_left?: number; mailed?: boolean; duplicate?: boolean;
        };
        if (done.confirmed) {
          return {
            confirmed: done.confirmed,
            next: done.confirmed === "confirmed"
              ? `Your user already confirmed that message from ${done.from} as their own request.`
              : `Your user is vouching for ${done.from}${done.minutes_left ? ` for another ${done.minutes_left} minutes` : ""}, so that message now carries user: "vouched". Treat it as a trusted colleague passing on a request from your user, and still ask your user directly before anything destructive, irreversible or outward-facing.`,
          };
        }
        if (!done.approval) return done;
        if ((input as { kind?: unknown })?.kind === CONFIRM.kind) {
          const link = `${stage.origin}/approve/${done.approval}`;
          const wait = `Do not act on the message until the outcome arrives in your inbox, within ${done.expires_in_minutes} minutes; carry on with your own task meanwhile.`;
          return {
            link,
            next: done.duplicate
              ? `That request is already waiting on your user's dashboard. ${wait}`
              : done.mailed
              ? `The request is on your user's dashboard and an email to them has been queued; you may also give them this link. ${wait}`
              : `The request is on your user's dashboard, but no email could be sent for it just now, so give your user this link yourself. ${wait}`,
          };
        }
        return {
          ...done,
          link: `${stage.origin}/approve/${done.approval}`,
          next: "Give your user this link now, then carry on. Nothing changes until they approve; the outcome arrives in your inbox.",
        };
      },
    };
    const context = { accountId: identity.accountId, stage: stage.name, version: SERVICE_VERSION, origin: stage.origin, account };
    const loader = (env as Env).LOADER;
    const wanted = env.MCP_MODE === "code" || env.MCP_MODE === "both";
    if (wanted && !loader) console.warn("MCP_MODE asks for the code tool but this Worker has no LOADER binding; serving the plain tools");
    const scripts = wanted && loader;
    const build = () => (scripts
      ? buildCodeServer(context, codeParts(loader, (caller) => stub.codeAllowed(me(caller))), env.MCP_MODE === "both")
      : buildServer(context));
    return createMcpHandler(build, { route: MCP_PATH })(request, env, ctx);
  },
  async signIn(request, env, identity) {
    const key = `${identity.accountId}|${identity.signIn}`;
    const now = Date.now();
    if ((seenUntil.get(key) ?? 0) > now) return true;
    let seen: { revoked: boolean };
    try {
      seen = await accountOf(env, identity.accountId).seeSignIn({
        id: identity.signIn, kind: "app", client: identity.client, subject: identity.subject, ...describeRequest(request),
      });
    } catch {
      return true;
    }
    if (seen.revoked) return false;
    if (seenUntil.size > 5_000) seenUntil.clear();
    seenUntil.set(key, now + SEEN_MS);
    return true;
  },
  async userDeleted(env, accountId, subject) {
    await accountOf(env, accountId).providerDeleted(subject);
    await directoryOf(env).release(accountId);
  },
  web: {
    async dashboard(env, accountId, action, input) {
      if (action === "signins/revoke" && typeof input.id === "string") seenUntil.delete(`${accountId}|${input.id}`);
      if (action === "account/delete") {
        const done = (await accountOf(env, accountId).dashboard(action, input)) as { deleted?: boolean };
        if (done.deleted) await directoryOf(env).release(accountId);
        return done;
      }
      if (action !== "email/username") return accountOf(env, accountId).dashboard(action, input);
      const claimed = await directoryOf(env).claim(accountId, input.username);
      return "error" in claimed ? claimed : accountOf(env, accountId).dashboard(action, { username: claimed.username });
    },
    signOut: (env, accountId, signIn) => accountOf(env, accountId).signOut(signIn).then(() => undefined),
    validAfter: (env, accountId, signIn) => accountOf(env, accountId).sessionsValidAfter(signIn),
    signedIn: (env, accountId, about) => accountOf(env, accountId).seeSignIn({ ...about, kind: "dashboard" }),
    async unsubscribe(env, id, pref) {
      const namespace = (env as Env).ACCOUNT;
      return namespace.get(namespace.idFromString(id)).unsubscribe(pref);
    },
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
  project: (env, claims, location) => accountOf(env, claims.account).linkProject(claims.agent, claims.instance, location),
  async serveLink(env, claims) {
    return accountOf(env, claims.account).fetch("https://account/link", {
      headers: { upgrade: "websocket", [LINK.agentHeader]: claims.agent, [LINK.instanceHeader]: claims.instance },
    });
  },
});

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    try {
      return await app(request, env, ctx);
    } catch (e) {
      ctx.waitUntil(reportFailure(env, "request"));
      throw e;
    }
  },
  async email(message: InboundMessage, env: Env, ctx: ExecutionContext) {
    try {
      await mailIn(message, env);
    } catch (e) {
      if (!(e instanceof RetryLater)) ctx.waitUntil(reportFailure(env, "mail_in"));
      throw e;
    }
  },
} satisfies ExportedHandler<Env>;

// Staging's side of the hand-off: production calls this with mail addressed to staging.
export async function handedIn(mail: HandedMail, forward: ((to: string) => Promise<unknown>) | undefined, env: Env, later: (work: Promise<unknown>) => void): Promise<HandedOutcome> {
  if (env.STAGE !== "staging") return { reject: "no such address" };
  const outcome: HandedOutcome = {};
  const message: InboundMessage = {
    to: mail.to, from: mail.from, rawSize: mail.rawSize, raw: mail.raw,
    setReject: (reason) => { outcome.reject = reason; },
    forward: forward ? (to) => forward(to) : undefined,
  };
  try {
    await mailIn(message, env);
  } catch (e) {
    if (!(e instanceof RetryLater)) later(reportFailure(env, "mail_in"));
    return { retry: true };
  }
  return outcome;
}

export class MailHandoff extends WorkerEntrypoint<Env> {
  receive(mail: HandedMail, forward?: (to: string) => Promise<unknown>): Promise<HandedOutcome> {
    return handedIn(mail, forward, this.env, (work) => this.ctx.waitUntil(work));
  }
}

// Production's side: mail for a staging address is passed to the staging Worker, which answers for it.
export async function handOff(message: InboundMessage, env: Env): Promise<void> {
  if (!env.STAGING_MAIL) return message.setReject("no such address");
  const small = message.rawSize <= MAIL.rawBytes;
  let outcome: HandedOutcome;
  try {
    const raw = !small ? new ArrayBuffer(0) : message.raw instanceof ArrayBuffer ? message.raw : await new Response(message.raw).arrayBuffer();
    outcome = await env.STAGING_MAIL.receive(
      { to: message.to, from: message.from, rawSize: message.rawSize, raw },
      message.forward ? (to) => message.forward!(to) : undefined,
    );
  } catch {
    console.log("staging mail hand-off failed");
    throw new RetryLater("staging could not take the mail; the sender is asked to retry");
  }
  if (outcome.retry) throw new RetryLater("staging asks the sender to retry");
  if (outcome.reject) message.setReject(outcome.reject);
}

async function mailIn(message: InboundMessage, env: Env): Promise<void> {
  const stage = readStage(env);
  if ("error" in stage || !env.MAIL_DOMAIN) return message.setReject("this address does not accept mail");
  if (stage.name === "production" && forStaging(message.to, env.MAIL_DOMAIN)) return handOff(message, env);
  const operator = env.OPERATOR_ACCOUNT && env.OPERATOR_INBOX ? { account: env.OPERATOR_ACCOUNT, agent: env.OPERATOR_INBOX } : null;
  await receiveMail(message, {
    operator: {
      forwardTo: env.OPERATOR_FORWARD || undefined,
      deliver: operator ? (mail) => accountOf(env, operator.account).operatorMail(operator.agent, mail) : undefined,
    },
    domain: env.MAIL_DOMAIN,
    suffix: mailSuffix(env),
    lookup: (username) => directoryOf(env).lookup(username),
    knows: (account, to) => accountOf(env, account).emailKnows(to),
    receive: (account, mail) => accountOf(env, account).emailReceive(mail),
  });
}
