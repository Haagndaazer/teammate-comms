import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { STAGE_RULES } from "./deploy-plan.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// The stage rule when the arguments name a stage and carry exactly its required flags, else null.
export function stageFrom(args) {
  const [stage, ...flags] = args;
  const rule = Object.hasOwn(STAGE_RULES, stage ?? "") ? STAGE_RULES[stage] : null;
  return rule && flags.join(" ") === rule.flags.join(" ") ? { stage, rule } : null;
}

// Sets one Worker secret. The value travels on standard input and is never printed.
export function putSecret(rule, name, value, creds) {
  const done = spawnSync("npx", ["wrangler", "secret", "put", name, "--config", rule.config], {
    cwd: root,
    input: value,
    stdio: ["pipe", "inherit", "inherit"],
    shell: process.platform === "win32",
    env: { ...process.env, ...creds },
  });
  return done.status === 0;
}
