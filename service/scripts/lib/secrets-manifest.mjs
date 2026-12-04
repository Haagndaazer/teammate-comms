export const VAULTS = {
  staging: "teammate-comms-staging",
  production: "teammate-comms-production",
};

const ITEMS = {
  WORKOS_CLIENT_ID: "workos/client-id",
  WORKOS_API_KEY: "workos/api-key",
  WORKOS_WEBHOOK_SECRET: "workos/webhook-secret",
};

export function secretsFor(stage) {
  if (!Object.hasOwn(VAULTS, stage)) throw new Error("unknown stage");
  return Object.fromEntries(Object.entries(ITEMS).map(([name, item]) => [name, `op://${VAULTS[stage]}/${item}`]));
}

const DEPLOY_ITEMS = {
  CLOUDFLARE_API_TOKEN: "cloudflare/api-token",
  CLOUDFLARE_ACCOUNT_ID: "cloudflare/account-id",
};

export function deployCredsFor(stage) {
  if (!Object.hasOwn(VAULTS, stage)) throw new Error("unknown stage");
  return Object.fromEntries(Object.entries(DEPLOY_ITEMS).map(([name, item]) => [name, `op://${VAULTS[stage]}/${item}`]));
}
