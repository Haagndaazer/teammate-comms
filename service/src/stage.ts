export const STAGES = ["staging", "production"] as const;
export type StageName = (typeof STAGES)[number];

export interface StageEnv {
  STAGE?: string;
  PUBLIC_ORIGIN?: string;
  MCP_RESOURCE?: string;
  AUTH_ISSUER?: string;
  LINK?: string;
  LINK_KEY?: string;
  LINK_KEY_PREVIOUS?: string;
  SESSION_KEY?: string;
  SESSION_KEY_PREVIOUS?: string;
  WORKOS_CLIENT_ID?: string;
  WORKOS_API_KEY?: string;
  MAIL_DOMAIN?: string;
  MCP_MODE?: string;
  SIGNIN_RULES?: string;
}

export interface Stage {
  name: StageName;
  origin: string;
  mcpResource: string;
  issuer: string | null;
  link: boolean;
}

function httpsOrigin(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === "https:" && url.origin === value ? value : null;
}

export function readStage(env: StageEnv): Stage | { error: string } {
  const name = STAGES.find((s) => s === env.STAGE);
  if (!name) return { error: "STAGE must be staging or production" };
  const origin = httpsOrigin(env.PUBLIC_ORIGIN);
  if (!origin) return { error: "PUBLIC_ORIGIN must be an https origin" };
  if (env.MCP_RESOURCE !== `${origin}/mcp`) return { error: "MCP_RESOURCE must be PUBLIC_ORIGIN/mcp" };
  const raw = env.AUTH_ISSUER ?? "";
  const issuer = raw === "" ? null : httpsOrigin(raw);
  if (raw !== "" && !issuer) return { error: "AUTH_ISSUER must be empty or an https origin" };
  if (env.LINK !== "on" && env.LINK !== "off") return { error: "LINK must be on or off" };
  return { name, origin, mcpResource: `${origin}/mcp`, issuer, link: env.LINK === "on" };
}
