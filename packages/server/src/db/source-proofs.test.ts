import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type TestDb, testDb } from "../test/db";
import { seedApplication } from "../test/seed";
import { sourceProofs, type VerifierKind } from "./schema";

describe("source_proofs.verifier_kind", () => {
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

  const proof = (applicationId: string, verifierKind?: VerifierKind) => ({
    applicationId,
    kind: "bank",
    claimIdentifier: `0x${"a".repeat(64)}`,
    nullifier: "n".repeat(64),
    witness: "0x0000000000000000000000000000000000000001",
    proofTimestamp: new Date("2026-11-01T00:00:00Z"),
    ...(verifierKind === undefined ? {} : { verifierKind }),
  });

  it("is 0, the dev verifier, unless a proof says otherwise", async () => {
    const { applicationId } = await seedApplication(t.db);
    await t.db.insert(sourceProofs).values(proof(applicationId));
    const [row] = await t.db.select().from(sourceProofs);
    expect(row?.verifierKind).toBe(0);
  });

  it("keeps 1, the Reclaim verifier", async () => {
    const { applicationId } = await seedApplication(t.db);
    await t.db.insert(sourceProofs).values(proof(applicationId, 1));
    const [row] = await t.db.select().from(sourceProofs);
    expect(row?.verifierKind).toBe(1);
  });

  it("refuses any other kind", async () => {
    const { applicationId } = await seedApplication(t.db);
    await expect(
      t.db.insert(sourceProofs).values(proof(applicationId, 2 as VerifierKind)),
    ).rejects.toThrow();
  });
});
