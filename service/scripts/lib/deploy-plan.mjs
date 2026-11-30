export const STAGE_RULES = {
  staging: { config: "wrangler.staging.jsonc", worker: "teammate-comms-staging", branch: null, flags: [] },
  production: { config: "wrangler.production.jsonc", worker: "teammate-comms", branch: "production", flags: ["--confirm-production"] },
};

export function refusal({ args, branch, dirty, head, remoteHead }) {
  const [stage, ...flags] = args;
  const rule = Object.hasOwn(STAGE_RULES, stage ?? "") ? STAGE_RULES[stage] : null;
  if (!rule) return "name the stage: staging or production. Nothing was deployed";
  const unknown = flags.filter((f) => !rule.flags.includes(f));
  if (unknown.length) return `unknown argument for ${stage}: ${unknown.join(" ")}. Nothing was deployed`;
  const missing = rule.flags.filter((f) => !flags.includes(f));
  if (missing.length) return `${stage} needs ${missing.join(" ")}. Nothing was deployed`;
  if (rule.branch && branch !== rule.branch) return `${stage} deploys only from the ${rule.branch} branch, not ${branch}. Nothing was deployed`;
  if (dirty) return "the working tree has uncommitted changes. Nothing was deployed";
  if (!remoteHead) return "this branch has no pushed copy to compare with. Nothing was deployed";
  if (head !== remoteHead) return "this branch differs from its pushed copy. Nothing was deployed";
  return null;
}

export function plan(stage) {
  const rule = STAGE_RULES[stage];
  return { stage, worker: rule.worker, wrangler: ["deploy", "--config", rule.config] };
}
