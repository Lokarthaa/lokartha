import { describe, expect, it } from "vitest";
import { loadIntegrations } from "./config";

const URL = { PUBLIC_APP_URL: "https://lokartha.test/" };

describe("Reclaim Builder settings", () => {
  it("is off when none of its variables are set", () => {
    expect(loadIntegrations({}).reclaim).toBeNull();
  });

  it("reads the org token, the org id and the providers", () => {
    const { reclaim } = loadIntegrations({
      ...URL,
      RECLAIM_ORG_SECRET: " rorg_abc ",
      RECLAIM_ORG_ID: "org-1",
      RECLAIM_PROVIDER_BANK: "prov-bank",
      RECLAIM_PROVIDER_IDEB: "prov-ideb",
    });
    expect(reclaim).toEqual({
      orgSecret: "rorg_abc",
      orgId: "org-1",
      providers: { bank: "prov-bank", ideb: "prov-ideb" },
    });
  });

  it("is on without providers: every source then stays on demo proofs", () => {
    const { reclaim } = loadIntegrations({
      ...URL,
      RECLAIM_ORG_SECRET: "rorg_abc",
      RECLAIM_ORG_ID: "org-1",
    });
    expect(reclaim?.providers).toEqual({});
  });

  it.each([
    ["the org id", { RECLAIM_ORG_SECRET: "rorg_abc" }, "RECLAIM_ORG_ID"],
    ["the org token", { RECLAIM_ORG_ID: "org-1" }, "RECLAIM_ORG_SECRET"],
  ])("fails when only one half is set (missing %s)", (_name, env, missing) => {
    expect(() => loadIntegrations({ ...URL, ...env })).toThrow(missing);
  });

  it("needs the public URL for the callback", () => {
    expect(() =>
      loadIntegrations({
        RECLAIM_ORG_SECRET: "rorg_abc",
        RECLAIM_ORG_ID: "org-1",
      }),
    ).toThrow("PUBLIC_APP_URL");
  });

  it("no longer reads the old app credentials", () => {
    expect(
      loadIntegrations({
        ...URL,
        RECLAIM_APP_ID: "app",
        RECLAIM_APP_SECRET: "secret",
      }).reclaim,
    ).toBeNull();
  });
});
