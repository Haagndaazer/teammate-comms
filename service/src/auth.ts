import { jwtVerify, type JWTVerifyGetKey } from "jose";
import { signInId } from "./signin";

export interface AuthConfig {
  issuer: string;
  audience: string;
  keys: JWTVerifyGetKey;
}

export interface Identity {
  accountId: string;
  subject: string;
  // One grant of one app: the same for every session using it, different for any other sign-in.
  signIn: string;
  client: string;
}

const ACCOUNT_NAMESPACE = "6f0d0d4e-6b0b-5d0f-9a36-0c6d0f8b7a11";

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function uuidv5(name: string, namespace = ACCOUNT_NAMESPACE): Promise<string> {
  const ns = Uint8Array.from(namespace.replaceAll("-", "").match(/../g)!.map((b) => parseInt(b, 16)));
  const text = new TextEncoder().encode(name);
  const input = new Uint8Array(ns.length + text.length);
  input.set(ns);
  input.set(text, ns.length);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-1", input)).slice(0, 16);
  hash[6] = (hash[6]! & 0x0f) | 0x50;
  hash[8] = (hash[8]! & 0x3f) | 0x80;
  const h = hex(hash);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function bearer(header: string | null): string | null {
  const match = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/.exec((header ?? "").trim());
  return match ? match[1]! : null;
}

// The sign-in provider's keys could not be fetched: nothing is wrong with the caller's token.
export class ProviderDown extends Error {}

// null means refused; the caller answers 401 without saying why.
export async function identify(token: string, config: AuthConfig): Promise<Identity | null> {
  if (!config.issuer || !config.audience || !config.keys) return null;
  try {
    const { payload } = await jwtVerify(token, config.keys, {
      issuer: config.issuer,
      audience: config.audience,
      algorithms: ["RS256"],
      clockTolerance: 5,
      requiredClaims: ["exp", "sub"],
    });
    if (Array.isArray(payload.aud) && payload.aud.length !== 1) return null;
    if (typeof payload.sub !== "string" || !payload.sub) return null;
    const client = typeof payload.client_id === "string" ? payload.client_id.slice(0, 200) : "";
    const grant = typeof payload.sid === "string" ? payload.sid.slice(0, 200) : "";
    return { accountId: await uuidv5(`${config.issuer}|${payload.sub}`), subject: payload.sub, signIn: await signInId(client, grant), client };
  } catch (e) {
    const code = (e as { code?: unknown })?.code;
    if (code === "ERR_JWKS_TIMEOUT" || code === "ERR_JOSE_GENERIC" || e instanceof TypeError) throw new ProviderDown();
    return null;
  }
}
