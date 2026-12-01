export interface Seen {
  label: string | null;
  place: string | null;
}

// What to show the person about where a request came from. Approximate, and never used to decide anything.
export function describeRequest(request: Request): Seen {
  const cf = ((request as { cf?: unknown }).cf ?? {}) as Record<string, unknown>;
  const place = ["city", "region", "country"].map((key) => cf[key]).filter((v): v is string => typeof v === "string" && v !== "").join(", ");
  return { label: appName(request.headers.get("user-agent")), place: place || null };
}

const BROWSERS: [RegExp, string][] = [[/Edg\//, "Edge"], [/OPR\//, "Opera"], [/Firefox\//, "Firefox"], [/Chrome\//, "Chrome"], [/Safari\//, "Safari"]];
const SYSTEMS: [RegExp, string][] = [[/Windows/, "Windows"], [/Android/, "Android"], [/iPhone|iPad/, "iOS"], [/Mac OS X/, "macOS"], [/Linux/, "Linux"]];

// A browser's long identification line as "Chrome on Windows"; any other client's is kept as sent.
export function appName(agent: string | null): string | null {
  if (!agent || !agent.startsWith("Mozilla/")) return agent;
  const browser = BROWSERS.find(([mark]) => mark.test(agent))?.[1] ?? "A browser";
  const system = SYSTEMS.find(([mark]) => mark.test(agent))?.[1];
  return system ? `${browser} on ${system}` : browser;
}

export async function signInId(client: string, grant: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${client}|${grant}`));
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const newSignInId = () => crypto.randomUUID().replaceAll("-", "");
