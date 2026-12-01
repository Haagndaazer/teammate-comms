import { describe, expect, it } from "vitest";
import { resolveCreds } from "../scripts/lib/resolve-creds.mjs";

describe("deploy credentials", () => {
  it("reads each reference of the stage once and returns trimmed values by name", () => {
    const asked: string[] = [];
    const creds = resolveCreds("staging", (reference: string) => {
      asked.push(reference);
      return ` value-of-${reference.split("/").pop()}\n`;
    });
    expect(asked).toEqual([
      "op://teammate-comms-staging/cloudflare/api-token",
      "op://teammate-comms-staging/cloudflare/account-id",
    ]);
    expect(creds).toEqual({ CLOUDFLARE_API_TOKEN: "value-of-api-token", CLOUDFLARE_ACCOUNT_ID: "value-of-account-id" });
  });

  it("refuses an empty value and an unknown stage", () => {
    expect(() => resolveCreds("staging", () => "  ")).toThrow("returned nothing");
    expect(() => resolveCreds("dev", () => "x")).toThrow();
  });
});
