export interface Seen {
  label: string | null;
  place: string | null;
}

// What to show the person about where a request came from. Approximate, and never used to decide anything.
export function describeRequest(request: Request): Seen {
  const cf = ((request as { cf?: unknown }).cf ?? {}) as Record<string, unknown>;
  const place = ["city", "region", "country"].map((key) => cf[key]).filter((v): v is string => typeof v === "string" && v !== "").join(", ");
  return { label: request.headers.get("user-agent"), place: place || null };
}

export async function signInId(client: string, grant: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${client}|${grant}`));
  return [...new Uint8Array(digest)].slice(0, 16).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const newSignInId = () => crypto.randomUUID().replaceAll("-", "");
