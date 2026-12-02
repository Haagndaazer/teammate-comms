export interface News {
  version: string;
  note: string;
}

// Newest last. One short line an agent can pass on to its user.
export const NEWS: News[] = [
  { version: "0.9.0", note: "Agents can have an email address: see email_addresses." },
  { version: "0.13.0", note: "An agent name belongs to the sign-in that registered it." },
  { version: "0.15.0", note: "Agents of one account can email each other with no setup." },
];

function parts(version: string): number[] {
  return version.split(".").map((p) => (/^\d+$/.test(p) ? Number(p) : 0));
}

export function newer(a: string, b: string): boolean {
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

// Notes for versions after the one this agent was last told about. null means a new agent: nothing to catch up on.
export function newsSince(seen: string | null, list: News[] = NEWS): string[] {
  if (seen === null) return [];
  return list.filter((n) => newer(n.version, seen)).map((n) => n.note).slice(-2);
}
