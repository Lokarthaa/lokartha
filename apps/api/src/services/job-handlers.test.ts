import { eq } from "drizzle-orm";
import { type Address, getAddress, type Hex, keccak256 } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loanIdOf } from "../chain/ids";
import { applications, attestations, auditLog } from "../db/schema";
import { enqueue, type JobReceipt, type JobRow } from "../relayer/jobs";
import { type TestDb, testDb } from "../test/db";
import { seedApplication } from "../test/seed";
import { submitConfirmed } from "./applications";
import { recordConfirmed } from "./attestations";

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

const POOL = getAddress("0x00000000000000000000000000000000000000a1");
const REGISTRY = getAddress("0x00000000000000000000000000000000000000b1");
const FORGER = getAddress("0x00000000000000000000000000000000000000c1");
/** The block time of every receipt in these tests (epoch seconds). */
const BLOCK_TIME_S = 1_790_000_000;
const word = (label: string): Hex =>
  keccak256(`0x${Buffer.from(label).toString("hex")}`);

const receiptOf = (
  logs: { address: Address; eventName: string; args: Record<string, string> }[],
): JobReceipt => ({
  blockNumber: 1,
  blockTimestamp: BLOCK_TIME_S,
  status: "success",
  logs,
});

async function refOf(applicationId: string): Promise<string> {
  const [row] = await t.db
    .select({ ref: applications.applicationRef })
    .from(applications)
    .where(eq(applications.id, applicationId));
  return row?.ref ?? "";
}

describe("submitConfirmed", () => {
  async function submitJob(applicationId: string): Promise<JobRow> {
    return enqueue(t.db, {
      kind: "submit",
      idempotencyKey: `submit:${applicationId}`,
      sender: "relayer",
      address: POOL,
      abi: "koperasiPool",
      functionName: "submit",
      args: [loanIdOf(await refOf(applicationId)), word("a"), word("c")],
      applicationId,
    });
  }
  const loanSubmitted = (address: Address, loanId: Hex) => ({
    address,
    eventName: "LoanSubmitted",
    args: { loanId },
  });

  it("audits the pool's own LoanSubmitted event for this loan and keeps the status", async () => {
    const { applicationId } = await seedApplication(t.db);
    const job = await submitJob(applicationId);
    const loanId = loanIdOf(await refOf(applicationId));
    await t.db.transaction((tx) =>
      submitConfirmed(tx, job, receiptOf([loanSubmitted(POOL, loanId)])),
    );
    const audits = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "application.onchain_submitted"));
    expect(audits).toHaveLength(1);
    const [row] = await t.db.select().from(applications);
    expect(row?.status).toBe("submitted");
  });

  it("throws for the same event from another contract, or for another loan", async () => {
    const { applicationId } = await seedApplication(t.db);
    const job = await submitJob(applicationId);
    const loanId = loanIdOf(await refOf(applicationId));
    for (const receipt of [
      receiptOf([loanSubmitted(FORGER, loanId)]),
      receiptOf([loanSubmitted(POOL, word("other loan"))]),
      receiptOf([]),
    ]) {
      await expect(
        t.db.transaction((tx) => submitConfirmed(tx, job, receipt)),
      ).rejects.toThrow(/LoanSubmitted/);
    }
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });
});

describe("recordConfirmed", () => {
  const nullifier = word("nullifier");

  async function recordJob(applicationId: string): Promise<JobRow> {
    const input = {
      applicationRef: loanIdOf(await refOf(applicationId)),
      commitment: word("commitment"),
      periodEnd: 1n,
      nullifier,
      verifierKind: 0,
      deadline: 2n,
    };
    const job = await enqueue(t.db, {
      kind: "record",
      idempotencyKey: `record:${applicationId}:bank:${nullifier}`,
      sender: "relayer",
      address: REGISTRY,
      abi: "attestationRegistry",
      functionName: "record",
      args: [input, "0x00"],
      applicationId,
    });
    await t.db.insert(attestations).values({
      applicationId,
      kind: "bank",
      commitment: input.commitment,
      saltEnc: "v1:x",
      periodEnd: 1,
      nullifier,
      relayerJobId: job.id,
    });
    return job;
  }
  const recorded = (address: Address, id: Hex, applicationRef: Hex) => ({
    address,
    eventName: "AttestationRecorded",
    args: { id, applicationRef },
  });

  it("keeps the id of the registry's own event for this attestation and loan", async () => {
    const { applicationId } = await seedApplication(t.db);
    const job = await recordJob(applicationId);
    const loanId = loanIdOf(await refOf(applicationId));
    await t.db.transaction((tx) =>
      recordConfirmed(REGISTRY)(
        tx,
        job,
        receiptOf([recorded(REGISTRY, nullifier, loanId)]),
      ),
    );
    const [row] = await t.db.select().from(attestations);
    expect(row?.attestationId).toBe(nullifier);
    expect(row?.recordedAt?.getTime()).toBe(BLOCK_TIME_S * 1000);
  });

  it("throws for a forged emitter, another nullifier or another loan", async () => {
    const { applicationId } = await seedApplication(t.db);
    const job = await recordJob(applicationId);
    const loanId = loanIdOf(await refOf(applicationId));
    for (const receipt of [
      receiptOf([recorded(FORGER, nullifier, loanId)]),
      receiptOf([recorded(REGISTRY, word("another"), loanId)]),
      receiptOf([recorded(REGISTRY, nullifier, word("another loan"))]),
    ]) {
      await expect(
        t.db.transaction((tx) => recordConfirmed(REGISTRY)(tx, job, receipt)),
      ).rejects.toThrow(/AttestationRecorded/);
    }
    const [row] = await t.db.select().from(attestations);
    expect(row?.attestationId).toBeNull();
  });
});
