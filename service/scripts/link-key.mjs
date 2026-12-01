import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { STAGE_RULES } from "./lib/deploy-plan.mjs";
import { resolveCreds } from "./lib/resolve-creds.mjs";

// Sets a fresh random LINK_KEY on one stage. The value is never printed or stored anywhere else.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [stage, ...flags] = process.argv.slice(2);
const rule = Object.hasOwn(STAGE_RULES, stage ?? "") ? STAGE_RULES[stage] : null;
if (!rule || flags.join(" ") !== rule.flags.join(" ")) {
  console.error(`usage: node scripts/link-key.mjs <staging|production>${rule?.flags.length ? ` ${rule.flags.join(" ")}` : ""}. Nothing was changed`);
  process.exit(1);
}

let creds;
try {
  creds = resolveCreds(stage);
} catch (e) {
  console.error(e.message.replace("deployed", "changed"));
  process.exit(1);
}
const done = spawnSync("npx", ["wrangler", "secret", "put", "LINK_KEY", "--config", rule.config], {
  cwd: root,
  input: randomBytes(48).toString("base64url"),
  stdio: ["pipe", "inherit", "inherit"],
  shell: process.platform === "win32",
  env: { ...process.env, ...creds },
});
process.exit(done.status === 0 ? 0 : 1);
