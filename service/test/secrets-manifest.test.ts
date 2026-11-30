import { describe, expect, it } from "vitest";
import { deployCredsFor, secretsFor, VAULTS } from "../scripts/lib/secrets-manifest.mjs";
import { STAGES } from "../src/stage";

describe("secrets manifest", () => {
  it("has a vault of its own for every stage", () => {
    expect(Object.keys(VAULTS).sort()).toEqual([...STAGES].sort());
    expect(new Set(Object.values(VAULTS)).size).toBe(STAGES.length);
  });

  it.each(STAGES)("%s reads only its own vault", (stage) => {
    for (const ref of [...Object.values(secretsFor(stage)), ...Object.values(deployCredsFor(stage))]) {
      expect(ref.startsWith(`op://${VAULTS[stage]}/`)).toBe(true);
    }
  });

  it("names the same secrets on both stages and shares no reference", () => {
    const staging = secretsFor("staging");
    const production = secretsFor("production");
    expect(Object.keys(staging)).toEqual(Object.keys(production));
    expect(Object.values(staging).filter((ref) => Object.values(production).includes(ref))).toEqual([]);
  });

  it("refuses an unknown stage", () => {
    expect(() => secretsFor("constructor")).toThrow();
    expect(() => secretsFor("dev")).toThrow();
    expect(() => deployCredsFor("dev")).toThrow();
  });
});
