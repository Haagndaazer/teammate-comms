export const VAULTS = {
  staging: "teammate-comms-staging",
  production: "teammate-comms-production",
};

const ITEMS = {
  WORKOS_CLIENT_ID: "workos/client-id",
  WORKOS_API_KEY: "workos/api-key",
};

export function secretsFor(stage) {
  if (!Object.hasOwn(VAULTS, stage)) throw new Error("unknown stage");
  return Object.fromEntries(Object.entries(ITEMS).map(([name, item]) => [name, `op://${VAULTS[stage]}/${item}`]));
}
