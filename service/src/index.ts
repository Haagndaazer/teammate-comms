import { readStage, type StageEnv } from "./stage";

export const SERVICE_VERSION = "0.1.0";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default {
  async fetch(request: Request, env: StageEnv): Promise<Response> {
    const stage = readStage(env);
    if ("error" in stage) return json({ error: "the service is not configured" }, 503);
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/health") {
      return json({ ok: true, stage: stage.name, version: SERVICE_VERSION, sign_in: stage.issuer !== null });
    }
    return json({ error: "not found" }, 404);
  },
};
