import { describe, expect, it } from "vitest";
import {
  lenderNetBps,
  listingRate,
  type MatchMandate,
  type MatchRequest,
  matchRequest,
} from "./matching";

const JT = 1_000_000;

function mandate(
  over: Partial<MatchMandate> & Pick<MatchMandate, "id">,
): MatchMandate {
  return {
    lenderUserId: `user-${over.id}`,
    minAprBps: 900,
    grades: ["A", "B"],
    maxPerLoan: 20 * JT,
    minTenorDays: 180,
    maxTenorDays: 365,
    room: 100 * JT,
    mode: "auto",
    createdAtMs: 0,
    ...over,
  };
}

const request: MatchRequest = {
  borrowerUserId: "umkm-b",
  grade: "A",
  tenorDays: 270,
  open: 15 * JT,
  maxAprBps: 1_000,
  minShare: 100_000,
};

describe("matchRequest", () => {
  it("matches the brief's example: A fits, B's rate is too high, C wants another grade", () => {
    const result = matchRequest(request, [
      mandate({ id: "A", minAprBps: 900 }),
      mandate({ id: "B", minAprBps: 1_200 }),
      mandate({ id: "C", grades: [] }),
    ]);
    expect(result.allocations).toEqual([
      {
        mandateId: "A",
        lenderUserId: "user-A",
        amount: 15 * JT,
        mode: "auto",
        minAprBps: 900,
      },
    ]);
    expect(result.aprBps).toBe(900);
    expect(result.filled).toBe(15 * JT);
    expect(result.unmatched).toEqual([
      { mandateId: "B", reason: "RATE" },
      { mandateId: "C", reason: "GRADE" },
    ]);
  });

  it("clears at the highest minimum among the lenders used", () => {
    const result = matchRequest({ ...request, open: 30 * JT }, [
      mandate({ id: "C", minAprBps: 950, maxPerLoan: 10 * JT }),
      mandate({ id: "A", minAprBps: 800, maxPerLoan: 10 * JT }),
      mandate({ id: "B", minAprBps: 900, maxPerLoan: 10 * JT }),
    ]);
    expect(result.allocations.map((a) => [a.mandateId, a.amount])).toEqual([
      ["A", 10 * JT],
      ["B", 10 * JT],
      ["C", 10 * JT],
    ]);
    expect(result.aprBps).toBe(950);
    expect(lenderNetBps(result.aprBps ?? 0)).toBe(800);
  });

  it("uses only the cheapest it needs, so the rate stays low", () => {
    const result = matchRequest({ ...request, open: 10 * JT }, [
      mandate({ id: "B", minAprBps: 900 }),
      mandate({ id: "A", minAprBps: 800 }),
    ]);
    expect(result.allocations.map((a) => a.mandateId)).toEqual(["A"]);
    expect(result.aprBps).toBe(800);
    expect(result.unmatched).toEqual([
      { mandateId: "B", reason: "NOT_NEEDED" },
    ]);
  });

  it("keeps to each allocation and the cap per request", () => {
    const result = matchRequest({ ...request, open: 25 * JT }, [
      mandate({ id: "A", minAprBps: 800, room: 4 * JT }),
      mandate({ id: "B", minAprBps: 850, maxPerLoan: 5 * JT }),
    ]);
    expect(result.allocations.map((a) => a.amount)).toEqual([4 * JT, 5 * JT]);
    expect(result.filled).toBe(9 * JT);
  });

  it("leaves out the borrower, tenor misfits, empty mandates and lenders already in", () => {
    const result = matchRequest({ ...request, lenders: ["user-D"] }, [
      mandate({ id: "own", lenderUserId: "umkm-b" }),
      mandate({ id: "short", maxTenorDays: 90 }),
      mandate({ id: "empty", room: 0 }),
      mandate({ id: "D" }),
    ]);
    expect(result.allocations).toEqual([]);
    expect(result.aprBps).toBeNull();
    expect(result.unmatched.map((u) => u.reason)).toEqual([
      "OWN_REQUEST",
      "TENOR",
      "NO_ROOM",
      "ALREADY_IN",
    ]);
  });

  it("skips a share below the minimum unless it completes the request", () => {
    const tiny = mandate({ id: "tiny", minAprBps: 700, room: 50_000 });
    expect(
      matchRequest({ ...request, open: 15 * JT }, [tiny]).unmatched,
    ).toEqual([{ mandateId: "tiny", reason: "NO_ROOM" }]);
    expect(
      matchRequest({ ...request, open: 50_000 }, [tiny]).allocations,
    ).toHaveLength(1);
  });

  it("once the rate is set, takes only mandates that accept it", () => {
    const result = matchRequest({ ...request, fixedAprBps: 850 }, [
      mandate({ id: "A", minAprBps: 900 }),
      mandate({ id: "B", minAprBps: 800 }),
    ]);
    expect(result.aprBps).toBe(850);
    expect(result.allocations.map((a) => a.mandateId)).toEqual(["B"]);
  });
});

describe("listingRate", () => {
  it("is the clearing rate, else the grade's, never above the limit", () => {
    expect(listingRate({ aprBps: 950 }, "A", 1_000)).toBe(950);
    expect(listingRate({ aprBps: null }, "B", 1_200)).toBe(1_050);
    expect(listingRate({ aprBps: null }, "C", 1_000)).toBe(1_000);
  });
});
