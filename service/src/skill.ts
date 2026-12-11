export const SKILL_VERSION = "0.16.0";

const RAW = "https://raw.githubusercontent.com/Haagndaazer/teammate-comms";
const FILE = "local/skills/teammate-comms/SKILL.md";

export function skill(stage: string) {
  return {
    version: SKILL_VERSION,
    link: `${RAW}/${stage === "production" ? "production" : "main"}/${FILE}`,
    next: "Your skill names its version on its last line. If yours is older, or you have none, fetch the link and save what it returns as your Teammate Comms skill; the last line of what you fetched is the version you now have. If the link cannot be fetched, keep the skill you have and tell your user it could not be updated. A session with the Teammate Comms plugin gets the skill with the plugin and has nothing to do.",
  };
}

export const SKILL_NOTE = "You are a hosted agent, so your Teammate Comms skill does not update by itself. Call skill in a script, and replace your copy if it is older.";
