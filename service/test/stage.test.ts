import { describe, expect, it } from "vitest";
import { createApp } from "../src/app";
import { readStage } from "../src/stage";

const staging = {
  STAGE: "staging",
  PUBLIC_ORIGIN: "https://staging.example.app",
  MCP_RESOURCE: "https://staging.example.app/mcp",
  AUTH_ISSUER: "",
  LINK: "off",
};

describe("readStage", () => {
  it("accepts a complete stage", () => {
    expect(readStage({ ...staging, AUTH_ISSUER: "https://auth.example.app" })).toEqual({
      name: "staging",
      origin: "https://staging.example.app",
      mcpResource: "https://staging.example.app/mcp",
      issuer: "https://auth.example.app",
      link: false,
    });
  });

  it("treats an empty issuer as sign-in not set up", () => {
    expect(readStage(staging)).toMatchObject({ issuer: null });
  });

  it.each([
    [{ ...staging, STAGE: "dev" }],
    [{ ...staging, STAGE: undefined }],
    [{ ...staging, PUBLIC_ORIGIN: "http://staging.example.app" }],
    [{ ...staging, PUBLIC_ORIGIN: "https://staging.example.app/" }],
    [{ ...staging, MCP_RESOURCE: "https://example.app/mcp" }],
    [{ ...staging, AUTH_ISSUER: "auth.example.app" }],
    [{ ...staging, AUTH_ISSUER: "https://auth.example.app/path" }],
    [{ ...staging, LINK: "yes" }],
    [{ ...staging, LINK: undefined }],
  ])("refuses a bad stage %#", (env) => {
    expect(readStage(env)).toHaveProperty("error");
  });
});

describe("worker", () => {
  const app = createApp({ keysFor: () => { throw new Error("unused"); }, serveMcp: async () => new Response("unused"), serveLink: async () => new Response("unused") });
  const get = (path: string, env: object) => app(new Request(`https://staging.example.app${path}`), env, {} as ExecutionContext);

  it("reports its stage on /health", async () => {
    const res = await get("/health", staging);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, stage: "staging", sign_in: false });
  });

  it("answers 404 elsewhere", async () => {
    expect((await get("/nothing", staging)).status).toBe(404);
  });

  it("answers 503 without naming the cause when misconfigured", async () => {
    const res = await get("/health", { ...staging, STAGE: "prod" });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("STAGE");
  });
});
