import type { VerifiedSource } from "@lokartha/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hmacHex } from "../crypto";
import { attestations, relayerJobs } from "../db/schema";
import { testConfig } from "../test/app";
import { type TestDb, testDb } from "../test/db";
import { seedApplication } from "../test/seed";
import {
  attestationFresh,
  attestationPeriodEnd,
  enqueueAttestation,
  REGISTRY_MAX_PERIOD_AGE_S,
} from "./attestations";

const DAY_S = 86_400;
const NOV_1 = Date.UTC(2026, 10, 1) / 1000;

const bank = (periodEnd: string): VerifiedSource =>
  ({ kind: "bank", data: { periodEnd } }) as VerifiedSource;
const qris = (dates: string[]): VerifiedSource =>
  ({
    kind: "qris",
    data: { settlements: dates.map((date) => ({ date })) },
  }) as VerifiedSource;
const payroll = (months: string[]): VerifiedSource =>
  ({
    kind: "payroll",
    data: { slips: months.map((month) => ({ month })) },
  }) as VerifiedSource;

describe("attestationPeriodEnd", () => {
  it("is midnight UTC of the day after a bank statement's end", () => {
    expect(attestationPeriodEnd(bank("2026-10-31"))).toBe(NOV_1);
    expect(attestationPeriodEnd(bank("2026-02-28"))).toBe(
      Date.UTC(2026, 2, 1) / 1000,
    );
  });

  it("is midnight UTC of the day after the last QRIS settlement", () => {
    expect(attestationPeriodEnd(qris(["2026-10-31", "2026-10-12"]))).toBe(
      NOV_1,
    );
    expect(attestationPeriodEnd(qris(["2026-10-12", "2026-10-30"]))).toBe(
      NOV_1 - DAY_S,
    );
    expect(attestationPeriodEnd(qris([]))).toBeNull();
  });

  it("is the first day after the last payroll month, across a year end", () => {
    expect(
      attestationPeriodEnd(payroll(["2026-08", "2026-10", "2026-09"])),
    ).toBe(NOV_1);
    expect(attestationPeriodEnd(payroll(["2026-12"]))).toBe(
      Date.UTC(2027, 0, 1) / 1000,
    );
    expect(attestationPeriodEnd(payroll([]))).toBeNull();
  });

  it("is none for iDeb", () => {
    expect(
      attestationPeriodEnd({
        kind: "ideb",
        data: {},
      } as unknown as VerifiedSource),
    ).toBeNull();
  });
});

describe("attestationFresh", () => {
  it("mirrors the registry's 45 days, less a day", () => {
    expect(REGISTRY_MAX_PERIOD_AGE_S).toBe(45 * DAY_S);
    expect(attestationFresh(NOV_1, NOV_1 + 44 * DAY_S)).toBe(true);
    expect(attestationFresh(NOV_1, NOV_1 + 44 * DAY_S + 1)).toBe(false);
  });
});

describe("enqueueAttestation", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await testDb();
  });
  afterAll(async () => {
    await t.close();
  });
  beforeEach(async () => {
    await t.reset();
  });

  const input = (
    applicationId: string,
    over: Partial<Parameters<typeof enqueueAttestation>[2]> = {},
  ) => ({
    application: { id: applicationId, applicationRef: "ref-0123456789" },
    kind: "bank" as const,
    claimIdentifiers: ["0xb", "0xa"],
    periodEnd: NOV_1,
    nowS: NOV_1 + 3_600,
    ...over,
  });

  it("keys the nullifier over the kind and the sorted claim identifiers", async () => {
    const { applicationId } = await seedApplication(t.db);
    await enqueueAttestation(t.db, testConfig, input(applicationId));
    const [row] = await t.db.select().from(attestations);
    expect(row?.nullifier).toBe(
      `0x${hmacHex(testConfig.nullifierKey, "attest:bank:0xa,0xb")}`,
    );
    expect(row?.periodEnd).toBe(NOV_1);
    const [job] = await t.db.select().from(relayerJobs);
    expect(job?.idempotencyKey).toBe(
      `record:${applicationId}:bank:${row?.nullifier}`,
    );
  });

  it("does nothing the second time for the same evidence, in any order", async () => {
    const { applicationId } = await seedApplication(t.db);
    await enqueueAttestation(t.db, testConfig, input(applicationId));
    await enqueueAttestation(
      t.db,
      testConfig,
      input(applicationId, { claimIdentifiers: ["0xa", "0xb"] }),
    );
    expect(await t.db.select().from(attestations)).toHaveLength(1);
    expect(await t.db.select().from(relayerJobs)).toHaveLength(1);
  });

  it("refuses an attestation that names no claim", async () => {
    const { applicationId } = await seedApplication(t.db);
    await expect(
      enqueueAttestation(
        t.db,
        testConfig,
        input(applicationId, { claimIdentifiers: [] }),
      ),
    ).rejects.toThrow(/at least one claim/);
    expect(await t.db.select().from(attestations)).toHaveLength(0);
  });

  it("makes another attestation for another kind or other claims", async () => {
    const { applicationId } = await seedApplication(t.db);
    await enqueueAttestation(t.db, testConfig, input(applicationId));
    await enqueueAttestation(
      t.db,
      testConfig,
      input(applicationId, { kind: "qris" }),
    );
    await enqueueAttestation(
      t.db,
      testConfig,
      input(applicationId, { claimIdentifiers: ["0xa", "0xb", "0xc"] }),
    );
    const rows = await t.db.select().from(attestations);
    expect(new Set(rows.map((row) => row.nullifier)).size).toBe(3);
  });

  it("attests a period that ends later than now as ending five minutes before now", async () => {
    const { applicationId } = await seedApplication(t.db);
    await enqueueAttestation(
      t.db,
      testConfig,
      input(applicationId, { periodEnd: NOV_1 + DAY_S, nowS: NOV_1 + 60 }),
    );
    const [row] = await t.db.select().from(attestations);
    expect(row?.periodEnd).toBe(NOV_1 + 60 - 300);
  });
});
