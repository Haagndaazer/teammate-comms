import { describe, expect, it } from "vitest";
import { plan, refusal } from "../scripts/lib/deploy-plan.mjs";

const clean = { branch: "main", dirty: false, head: "abc", remoteHead: "abc" };

describe("deploy refusal", () => {
  it("allows a clean, pushed staging deploy from any branch", () => {
    expect(refusal({ ...clean, args: ["staging"] })).toBeNull();
    expect(refusal({ ...clean, branch: "wp/anything", args: ["staging"] })).toBeNull();
  });

  it.each([
    [[]],
    [["prod"]],
    [["--staging"]],
    [["constructor"]],
    [["staging", "--confirm-production"]],
    [["staging", "production"]],
    [["production"]],
    [["production", "--confirm-production", "--force"]],
  ])("refuses arguments %j", (args) => {
    expect(refusal({ ...clean, branch: "production", args })).toMatch(/Nothing was deployed/);
  });

  it("deploys production only from the production branch with the confirm flag", () => {
    const args = ["production", "--confirm-production"];
    expect(refusal({ ...clean, branch: "production", args })).toBeNull();
    expect(refusal({ ...clean, branch: "main", args })).toMatch(/production branch/);
  });

  it("refuses a dirty, unpushed or diverged tree", () => {
    const args = ["staging"];
    expect(refusal({ ...clean, dirty: true, args })).toMatch(/uncommitted/);
    expect(refusal({ ...clean, remoteHead: "", args })).toMatch(/no pushed copy/);
    expect(refusal({ ...clean, remoteHead: "def", args })).toMatch(/differs/);
  });
});

describe("deploy plan", () => {
  it("always names the stage's own config", () => {
    expect(plan("staging")).toEqual({ stage: "staging", worker: "teammate-comms-staging", wrangler: ["deploy", "--config", "wrangler.staging.jsonc"] });
    expect(plan("production").wrangler).toEqual(["deploy", "--config", "wrangler.production.jsonc"]);
  });
});
