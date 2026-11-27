import {
  projectPoolYield,
  SimulatorResult,
  toUnits,
  UNITS_PER_RUPIAH,
} from "@lokartha/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADMIN_DID, type TestApp, testApp } from "../test/app";

const WARUNG = "did:privy:warung";
const VALID = {
  poolValue: "100000000",
  utilizationBps: "6000",
  lossRateBps: "500",
  aprBps: "2400",
  termWeeks: "12",
};

describe("GET /simulator", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await testApp();
  });
  afterAll(async () => {
    await t.close();
  });

  const get = (did: string | null, params: Record<string, string>) =>
    t.call(did, "GET", `/simulator?${new URLSearchParams(params)}`);

  /** Rounds down to whole Rupiah, the way the response does (also for a negative amount). */
  const floorRupiah = (units: bigint): number => {
    const whole = units / UNITS_PER_RUPIAH;
    return Number(units % UNITS_PER_RUPIAH < 0n ? whole - 1n : whole);
  };

  it("returns what projectPoolYield computes, for any signed-in user", async () => {
    for (const did of [WARUNG, ADMIN_DID]) {
      const response = await get(did, VALID);
      expect(response.status).toBe(200);
      const body = SimulatorResult.parse(await response.json());
      const expected = projectPoolYield({
        poolValue: toUnits(100_000_000),
        utilizationBps: 6000,
        lossRateBps: 500,
        aprBps: 2400,
        termWeeks: 12,
        serviceFeeBps: 0,
      });
      expect(body).toEqual({
        interestEarned: floorRupiah(expected.interestEarned),
        interestEarnedUnits: expected.interestEarned.toString(),
        lossWrittenDown: floorRupiah(expected.lossWrittenDown),
        lossWrittenDownUnits: expected.lossWrittenDown.toString(),
        netReturn: floorRupiah(expected.netReturn),
        netReturnUnits: expected.netReturn.toString(),
      });
      expect(body.interestEarned).toBeGreaterThan(0);
      expect(body.lossWrittenDown).toBe(3_000_000);
    }
  });

  it("returns a negative net return when the losses exceed the interest", async () => {
    const response = await get(WARUNG, {
      ...VALID,
      lossRateBps: "10000",
      utilizationBps: "10000",
    });
    expect(response.status).toBe(200);
    const body = SimulatorResult.parse(await response.json());
    expect(body.lossWrittenDown).toBe(100_000_000);
    expect(body.netReturn).toBe(body.interestEarned - 100_000_000);
    expect(body.netReturn).toBeLessThan(0);
    expect(body.netReturnUnits.startsWith("-")).toBe(true);
  });

  it("projects nothing for a pool with nothing lent", async () => {
    const response = await get(WARUNG, { ...VALID, utilizationBps: "0" });
    expect(SimulatorResult.parse(await response.json())).toMatchObject({
      interestEarned: 0,
      lossWrittenDown: 0,
      netReturn: 0,
    });
  });

  it.each([
    ["poolValue", "0"],
    ["poolValue", "1000000000001"],
    ["poolValue", "-5"],
    ["poolValue", "1.5"],
    ["poolValue", "abc"],
    ["utilizationBps", "10001"],
    ["lossRateBps", "10001"],
    ["lossRateBps", ""],
    ["aprBps", "3601"],
    ["termWeeks", "1"],
    ["termWeeks", "13"],
  ])("refuses %s=%s with 400", async (name, value) => {
    const response = await get(WARUNG, { ...VALID, [name]: value });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
  });

  it("refuses a missing or an unknown parameter with 400", async () => {
    const { termWeeks: _omitted, ...missing } = VALID;
    expect((await get(WARUNG, missing)).status).toBe(400);
    expect((await get(WARUNG, { ...VALID, extra: "1" })).status).toBe(400);
  });

  it("answers 401 without a token", async () => {
    expect((await get(null, VALID)).status).toBe(401);
  });
});
