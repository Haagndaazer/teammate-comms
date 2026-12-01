import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "node", include: ["test/*.test.ts"] } },
      {
        plugins: [cloudflareTest({ wrangler: { configPath: "./wrangler.staging.jsonc" }, miniflare: { bindings: { SIGNIN_RULES: "observe" } } })],
        test: { name: "workers", include: ["test/workers/*.test.ts"] },
      },
    ],
  },
});
