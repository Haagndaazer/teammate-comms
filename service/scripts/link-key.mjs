import { randomBytes } from "node:crypto";
import { putSecret, stageFrom } from "./lib/put-secret.mjs";
import { resolveCreds } from "./lib/resolve-creds.mjs";

// Sets a fresh random signing key on one stage: LINK_KEY by default, or SESSION_KEY when named.
// The value is never printed or stored anywhere else.
const NAMES = ["LINK_KEY", "SESSION_KEY"];
const args = process.argv.slice(2);
const name = NAMES.includes(args[args.length - 1]) ? args.pop() : "LINK_KEY";
const found = stageFrom(args);
if (!found) {
  console.error("usage: node scripts/link-key.mjs <staging|production> [--confirm-production] [LINK_KEY|SESSION_KEY]. Nothing was changed");
  process.exit(1);
}
let creds;
try {
  creds = resolveCreds(found.stage);
} catch (e) {
  console.error(e.message.replace("deployed", "changed"));
  process.exit(1);
}
process.exit(putSecret(found.rule, name, randomBytes(48).toString("base64url"), creds) ? 0 : 1);
