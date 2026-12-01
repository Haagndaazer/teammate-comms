import { execFileSync } from "node:child_process";
import { deployCredsFor } from "./secrets-manifest.mjs";

// Reads each deploy credential with `op read`. Values go only into the returned object, never to output.
export function resolveCreds(stage, read = opRead) {
  const resolved = {};
  for (const [name, reference] of Object.entries(deployCredsFor(stage))) {
    const value = read(reference);
    if (typeof value !== "string" || !value.trim()) {
      throw new Error(`1Password returned nothing for ${name}. Nothing was deployed`);
    }
    resolved[name] = value.trim();
  }
  return resolved;
}

function opRead(reference) {
  try {
    return execFileSync("op", ["read", reference], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
  } catch {
    throw new Error("could not read a deploy credential from 1Password. Nothing was deployed");
  }
}
