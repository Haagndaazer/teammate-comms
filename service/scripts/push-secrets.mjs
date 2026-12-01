import { execFileSync } from "node:child_process";
import { putSecret, stageFrom } from "./lib/put-secret.mjs";
import { resolveCreds } from "./lib/resolve-creds.mjs";
import { secretsFor } from "./lib/secrets-manifest.mjs";

// Copies the stage's WorkOS values from its 1Password vault to the Worker. Values are never printed.
const found = stageFrom(process.argv.slice(2));
if (!found) {
  console.error("usage: node scripts/push-secrets.mjs <staging|production> [--confirm-production]. Nothing was changed");
  process.exit(1);
}
let creds;
try {
  creds = resolveCreds(found.stage);
} catch (e) {
  console.error(e.message.replace("deployed", "changed"));
  process.exit(1);
}
for (const [name, reference] of Object.entries(secretsFor(found.stage))) {
  let value;
  try {
    value = execFileSync("op", ["read", reference], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  } catch {
    value = "";
  }
  if (!value) {
    console.error(`could not read ${name} from 1Password. Stopped; earlier secrets in this run were set`);
    process.exit(1);
  }
  if (!putSecret(found.rule, name, value, creds)) {
    console.error(`could not set ${name}. Stopped`);
    process.exit(1);
  }
  console.log(`set ${name}`);
}
