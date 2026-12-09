import { SEND } from "./email-store";
import { hmacHex, sameText } from "./signed";
import type { StageEnv } from "./stage";

const ACCOUNT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TICKET_RE = /^[A-Za-z0-9_-]{40,64}$/;
const TAG_RE = /^[0-9a-f]{32}$/;

export type UploadOutcome = "stored" | "gone" | "size" | "digest";

export interface FileParts {
  uploadSize(env: StageEnv, account: string, ticket: string): Promise<number | null>;
  upload(env: StageEnv, account: string, ticket: string, bytes: ArrayBuffer): Promise<UploadOutcome>;
  download(env: StageEnv, account: string, ticket: string): Promise<{ name: string; size: number; sha256: string; bytes: ArrayBuffer[] } | null>;
}

const refusal = (status: number, error: string) => new Response(JSON.stringify({ error }), {
  status, headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" },
});

const EXPIRED = "this upload link has expired or was already used. Call email_attach again to get a new link, then upload the file to it";

const gone = () => new Response("not found", { status: 404, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });

const tagOf = async (secret: string, kind: "up" | "dl", account: string, ticket: string) =>
  (await hmacHex(secret, `file|${kind}|${account}|${ticket}`)).slice(0, 32);

// "<account>.<ticket>.<tag>": the account says where to look, the ticket is the credential, and the tag proves this service issued the address.
export async function fileAddress(secret: string, origin: string, kind: "up" | "dl", account: string, ticket: string): Promise<string> {
  return `${origin}/${kind}/${account}.${ticket}.${await tagOf(secret, kind, account, ticket)}`;
}

// An address with a wrong tag is turned away before any account is looked at.
async function split(path: string, kind: "up" | "dl", secrets: unknown[]): Promise<{ account: string; ticket: string } | null> {
  const [account, ticket, tag, ...more] = path.slice(kind.length + 2).split(".");
  if (!account || !ticket || !tag || more.length || !ACCOUNT_RE.test(account) || !TICKET_RE.test(ticket) || !TAG_RE.test(tag)) return null;
  for (const secret of secrets) {
    if (typeof secret === "string" && secret && sameText(await tagOf(secret, kind, account, ticket), tag)) return { account, ticket };
  }
  return null;
}

async function readCapped(request: Request, limit: number): Promise<ArrayBuffer | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (!Number.isFinite(declared) || declared > limit || !request.body) return null;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    all.set(chunk, at);
    at += chunk.length;
  }
  return all.buffer;
}

// One-time attachment upload and download. null means the path is not one of them.
export async function serveFiles(request: Request, env: StageEnv, path: string, parts: FileParts): Promise<Response | null> {
  if (path.startsWith("/up/")) {
    const target = await split(path, "up", [env.SESSION_KEY, env.SESSION_KEY_PREVIOUS]);
    if (!target || (request.method !== "PUT" && request.method !== "POST")) return gone();
    const expected = await parts.uploadSize(env, target.account, target.ticket);
    const declared = Number(request.headers.get("content-length") ?? "NaN");
    if (expected === null) return refusal(410, EXPIRED);
    if (expected > SEND.fileBytes) {
      return refusal(413, `email_attach was told a size over the ${SEND.fileBytes} byte limit. Call email_attach again with the file's exact size, and keep the file under that limit`);
    }
    if (!Number.isFinite(declared)) {
      return refusal(411, "the upload did not say how long it is. Upload with curl --upload-file as email_attach's upload_with shows, which sends the length. If that was how you uploaded, call email_attach again and retry");
    }
    if (declared !== expected) {
      return refusal(declared > expected ? 413 : 400, `the file is ${declared} bytes but email_attach was told ${expected}. Call email_attach again with the exact size of the file, then upload to the new link`);
    }
    const bytes = await readCapped(request, expected);
    if (!bytes) {
      return refusal(400, `the upload was empty or longer than the ${expected} bytes email_attach was told. Call email_attach again with the file's exact size, then upload to the new link`);
    }
    const outcome = await parts.upload(env, target.account, target.ticket, bytes);
    if (outcome === "stored") {
      return new Response(JSON.stringify({ uploaded: true }), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (outcome === "gone") return refusal(410, EXPIRED);
    if (outcome === "size") {
      return refusal(400, `the file's size does not match the size email_attach was told. Call email_attach again with the file's exact size, then upload to the new link`);
    }
    return refusal(422, "the file's SHA-256 does not match what email_attach was told. Work out the SHA-256 of the exact file you are uploading, call email_attach again with it, then upload to the new link");
  }
  if (path.startsWith("/dl/")) {
    const target = await split(path, "dl", [env.SESSION_KEY, env.SESSION_KEY_PREVIOUS]);
    if (!target || request.method !== "GET") return gone();
    const file = await parts.download(env, target.account, target.ticket);
    if (!file) return gone();
    const body = new Uint8Array(file.size);
    let at = 0;
    for (const piece of file.bytes) {
      body.set(new Uint8Array(piece), at);
      at += piece.byteLength;
    }
    return new Response(body, {
      headers: {
        "content-type": "application/octet-stream", "content-disposition": "attachment", "content-length": String(file.size),
        "x-content-type-options": "nosniff", "cache-control": "no-store", "x-teammate-comms-sha256": file.sha256,
      },
    });
  }
  return null;
}
