import { SEND } from "./email-store";
import type { StageEnv } from "./stage";

const ACCOUNT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TICKET_RE = /^[A-Za-z0-9_-]{40,64}$/;

export interface FileParts {
  uploadSize(env: StageEnv, account: string, ticket: string): Promise<number | null>;
  upload(env: StageEnv, account: string, ticket: string, bytes: ArrayBuffer): Promise<boolean>;
  download(env: StageEnv, account: string, ticket: string): Promise<{ name: string; size: number; sha256: string; bytes: ArrayBuffer[] } | null>;
}

const gone = () => new Response("not found", { status: 404, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } });

// "<account>.<ticket>": the account says where to look, the ticket is the credential.
export function fileAddress(origin: string, kind: "up" | "dl", account: string, ticket: string): string {
  return `${origin}/${kind}/${account}.${ticket}`;
}

function split(path: string, kind: "up" | "dl"): { account: string; ticket: string } | null {
  const rest = path.slice(kind.length + 2);
  const dot = rest.indexOf(".");
  const account = rest.slice(0, dot);
  const ticket = rest.slice(dot + 1);
  return dot > 0 && ACCOUNT_RE.test(account) && TICKET_RE.test(ticket) ? { account, ticket } : null;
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
    const target = split(path, "up");
    if (!target || (request.method !== "PUT" && request.method !== "POST")) return gone();
    const expected = await parts.uploadSize(env, target.account, target.ticket);
    const declared = Number(request.headers.get("content-length") ?? "NaN");
    if (expected === null || expected > SEND.fileBytes || declared !== expected) return gone();
    const bytes = await readCapped(request, expected);
    if (!bytes) return gone();
    const ok = await parts.upload(env, target.account, target.ticket, bytes);
    return new Response(JSON.stringify(ok ? { uploaded: true } : { error: "upload_refused" }), {
      status: ok ? 200 : 400, headers: { "content-type": "application/json", "cache-control": "no-store" },
    });
  }
  if (path.startsWith("/dl/")) {
    const target = split(path, "dl");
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
