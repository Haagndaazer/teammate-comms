import { execFileSync, spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { plan, refusal } from "./lib/deploy-plan.mjs";
import { resolveCreds } from "./lib/resolve-creds.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
const tryGit = (...a) => {
  try {
    return git(...a);
  } catch {
    return "";
  }
};

function run(command, args, env = {}) {
  const done = spawnSync(command, args, {
    cwd: root, stdio: "inherit", shell: process.platform === "win32", env: { ...process.env, ...env },
  });
  if (done.status !== 0) {
    console.error(`${command} ${args.join(" ")} failed. Nothing was deployed`);
    process.exit(1);
  }
}

const args = process.argv.slice(2);
git("fetch", "--quiet");
const stop = refusal({
  args,
  branch: git("rev-parse", "--abbrev-ref", "HEAD"),
  dirty: git("status", "--porcelain") !== "",
  head: git("rev-parse", "HEAD"),
  remoteHead: tryGit("rev-parse", "@{upstream}"),
});
if (stop) {
  console.error(stop);
  process.exit(1);
}

const step = plan(args[0]);
run("npm", ["run", "typecheck"]);
run("npm", ["test"]);
console.log(`Deploying ${step.worker} (${step.stage})`);
let creds;
try {
  creds = resolveCreds(step.stage);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
run("npx", ["wrangler", ...step.wrangler], creds);
