import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { STAGE_RULES } from "../scripts/lib/deploy-plan.mjs";
import { readStage, STAGES, type StageName } from "../src/stage";

const root = resolve(__dirname, "..");
const load = (stage: StageName) => JSON.parse(readFileSync(resolve(root, STAGE_RULES[stage].config), "utf8"));
const configs = Object.fromEntries(STAGES.map((s) => [s, load(s)]));
const leaves = (value: unknown): string[] =>
  typeof value === "string" ? [value]
    : value && typeof value === "object" ? Object.values(value).flatMap(leaves)
      : [];

describe("wrangler configs", () => {
  it("has no default config, so a bare deploy cannot reach a stage", () => {
    for (const name of ["wrangler.jsonc", "wrangler.json", "wrangler.toml"]) {
      expect(existsSync(resolve(root, name)), name).toBe(false);
    }
  });

  it.each(STAGES)("%s is a standalone, valid stage", (stage) => {
    const config = configs[stage];
    expect(config.env).toBeUndefined();
    expect(config.name).toBe(STAGE_RULES[stage].worker);
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(config.vars.STAGE).toBe(stage);
    expect(readStage(config.vars)).not.toHaveProperty("error");
    expect(config.routes.map((r: { pattern: string }) => `https://${r.pattern}`)).toEqual([config.vars.PUBLIC_ORIGIN]);
  });

  it("shares no name, host, issuer or binding id between stages", () => {
    const { staging, production } = configs;
    expect(staging.name).not.toBe(production.name);
    expect(staging.vars.PUBLIC_ORIGIN).not.toBe(production.vars.PUBLIC_ORIGIN);
    if (staging.vars.AUTH_ISSUER !== "") expect(staging.vars.AUTH_ISSUER).not.toBe(production.vars.AUTH_ISSUER);
    const ids = (config: Record<string, unknown>) =>
      Object.entries(config)
        .filter(([key]) => !["$schema", "main", "compatibility_date", "compatibility_flags", "vars", "durable_objects", "migrations", "assets", "worker_loaders", "send_email", "services"].includes(key))
        .flatMap(([, value]) => leaves(value));
    const shared = ids(staging).filter((id) => ids(production).includes(id));
    expect(shared).toEqual([]);
  });

  it("keeps the same runtime settings on both stages", () => {
    const { staging, production } = configs;
    expect(staging.compatibility_date).toBe(production.compatibility_date);
    expect(staging.compatibility_flags).toEqual(production.compatibility_flags);
    expect(Object.keys(staging.vars).sort()).toEqual(Object.keys(production.vars).sort());
    expect(staging.durable_objects).toEqual(production.durable_objects);
    expect(staging.migrations).toEqual(production.migrations);
    expect(JSON.stringify(staging.durable_objects)).not.toContain("script_name");
  });

  it("offers the code tool on both stages, with only the tools that must stay plain beside it", () => {
    for (const stage of STAGES) expect(configs[stage].vars.MCP_MODE).toBe("code");
    for (const stage of STAGES) expect(configs[stage].vars.SIGNIN_RULES).toBe("enforce");
    for (const stage of STAGES) expect(configs[stage].worker_loaders).toEqual([{ binding: "LOADER" }]);
    for (const stage of STAGES) expect(configs[stage].send_email).toEqual([{ name: "EMAIL" }]);
  });

  it("keeps one-time file addresses out of the request logs", () => {
    for (const stage of STAGES) expect(configs[stage].observability.logs.invocation_logs).toBe(false);
  });

  it("has no setting that turns waking off", () => {
    for (const stage of STAGES) expect(Object.keys(configs[stage].vars)).not.toContain("LINK");
  });

  it("puts both stages on one mail domain, with staging marked by its suffix and reached through production", async () => {
    const { STAGING_SUFFIX } = await import("../src/stage");
    const { staging, production } = configs;
    expect(staging.vars.MAIL_DOMAIN).toBe(production.vars.MAIL_DOMAIN);
    expect(staging.vars.MAIL_SUFFIX).toBe(STAGING_SUFFIX);
    expect(production.vars.MAIL_SUFFIX).toBe("");
    expect(staging.services).toBeUndefined();
    expect(production.services).toEqual([{ binding: "STAGING_MAIL", service: staging.name, entrypoint: "MailHandoff" }]);
  });

  it("names production nowhere in the staging config, apart from the mail domain", () => {
    const text = readFileSync(resolve(root, STAGE_RULES.staging.config), "utf8");
    expect(text).not.toContain('"teammate-comms"');
    const mail = '"MAIL_DOMAIN": "teammatecomms.app"';
    expect(text.split(mail)).toHaveLength(2);
    expect(text.replaceAll("staging.teammatecomms.app", "").replace(mail, "")).not.toContain("teammatecomms.app");
  });
});

describe("the skill the service points to", () => {
  it("is the version the plugin ships and the skill file names", async () => {
    const { SKILL_VERSION, skill } = await import("../src/skill");
    const local = resolve(root, "..", "local");
    expect(JSON.parse(readFileSync(resolve(local, ".claude-plugin/plugin.json"), "utf8")).version).toBe(SKILL_VERSION);
    expect(JSON.parse(readFileSync(resolve(local, ".codex-plugin/plugin.json"), "utf8")).version).toBe(SKILL_VERSION);
    expect(readFileSync(resolve(local, "skills/teammate-comms/SKILL.md"), "utf8").trimEnd().split("\n").pop()).toContain(`Skill version ${SKILL_VERSION}.`);
    expect(skill("staging").link).toContain("/main/local/skills/teammate-comms/SKILL.md");
    expect(skill("production").link).toContain("/production/local/");
  });
});
