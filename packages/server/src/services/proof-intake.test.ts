import { ReclaimProofVerifier, ZkFetchProofVerifier } from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import { priorMonths, reclaimVerifier } from "./proof-intake";

describe("priorMonths", () => {
  it("lists the months before the application month, nearest first", () => {
    expect(priorMonths("2026-11-01", 3)).toEqual([
      "2026-10",
      "2026-09",
      "2026-08",
    ]);
  });

  it("crosses the year boundary", () => {
    expect(priorMonths("2027-01-15", 3)).toEqual([
      "2026-12",
      "2026-11",
      "2026-10",
    ]);
    expect(priorMonths("2027-02-28", 2)).toEqual(["2027-01", "2026-12"]);
  });

  it("never includes the application month itself", () => {
    expect(priorMonths("2026-11-30", 2)).not.toContain("2026-11");
  });
});

describe("reclaimVerifier", () => {
  const reclaim = {
    attestors: [],
    origin: "https://demo.example",
    providers: {
      bank: { providerHashes: ["0xAAA"], url: "https://demo.example/b" },
    },
  } as unknown as Parameters<typeof reclaimVerifier>[0];
  const proofWith = (providerHash: string) => ({
    claimData: { provider: "http", context: JSON.stringify({ providerHash }) },
  });

  it("takes a proof that names one of our providers as a portal proof", () => {
    expect(reclaimVerifier(reclaim, proofWith("0xaaa"))).toBeInstanceOf(
      ReclaimProofVerifier,
    );
  });

  it("takes a pasted-link proof as such even when the attestor adds its own provider hash", () => {
    expect(reclaimVerifier(reclaim, proofWith("0xfeed"))).toBeInstanceOf(
      ZkFetchProofVerifier,
    );
  });
});
