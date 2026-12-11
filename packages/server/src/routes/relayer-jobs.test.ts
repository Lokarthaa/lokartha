import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { applications, borrowers, relayerJobs } from "../db/schema";
import { newRef } from "../refs";
import { enqueue, type JobRow } from "../relayer/jobs";
import {
  ADMIN_DID,
  type SeededKoperasi,
  seedBorrowerMember,
  seedKoperasi,
  type TestApp,
  testApp,
} from "../test/app";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

const WARUNG = "did:privy:warung";
const OTHER_WARUNG = "did:privy:other-warung";
const STRANGER = "did:privy:stranger";
const TARGET = "0x1111111111111111111111111111111111111111";

interface World {
  koperasi: SeededKoperasi;
  other: SeededKoperasi;
  applicationId: string;
}

/** A koperasi with a borrower and one application, and a second koperasi. */
async function world(): Promise<World> {
  const koperasi = await seedKoperasi(t, "alpha");
  const other = await seedKoperasi(t, "beta");
  await seedBorrowerMember(t, koperasi.koperasiId, koperasi.managerDid, WARUNG);
  await seedBorrowerMember(t, other.koperasiId, other.managerDid, OTHER_WARUNG);
  const [borrower] = await t.admin
    .select({ id: borrowers.id })
    .from(borrowers)
    .where(eq(borrowers.koperasiId, koperasi.koperasiId));
  if (!borrower) throw new Error("no borrower");
  const [application] = await t.admin
    .insert(applications)
    .values({
      borrowerId: borrower.id,
      koperasiId: koperasi.koperasiId,
      applicationRef: newRef(),
      amount: 2_000_000,
      tenorMonths: 3,
      purpose: "stok barang",
      applicationDate: "2026-11-01",
      status: "submitted",
    })
    .returning({ id: applications.id });
  if (!application) throw new Error("no application");
  return { koperasi, other, applicationId: application.id };
}

function job(scope: {
  applicationId?: string;
  koperasiId?: string;
}): Promise<JobRow> {
  return enqueue(t.admin, {
    kind: "record",
    idempotencyKey: newRef(),
    sender: "relayer",
    address: TARGET,
    abi: "mockIdrx",
    functionName: "approve",
    args: [TARGET, 123n],
    ...scope,
  });
}

const get = (did: string | null, id: string): Promise<Response> =>
  t.call(did, "GET", `/relayer-jobs/${id}`);

describe("GET /relayer-jobs/:id", () => {
  it("shows the borrower who owns the application only what a client needs", async () => {
    const w = await world();
    const row = await job({ applicationId: w.applicationId });
    await t.admin
      .update(relayerJobs)
      .set({
        status: "reverted",
        txHash: `0x${"ab".repeat(32)}`,
        lastError: "InvalidSigner",
        receipt: { status: "success", logs: [] },
      })
      .where(eq(relayerJobs.id, row.id));

    const response = await get(WARUNG, row.id);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      id: row.id,
      kind: "record",
      status: "reverted",
      txHash: `0x${"ab".repeat(32)}`,
      lastError: "InvalidSigner",
    });
  });

  it("shows staff of the application's koperasi", async () => {
    const w = await world();
    const row = await job({ applicationId: w.applicationId });
    for (const did of [
      w.koperasi.officerDid,
      w.koperasi.managerDid,
      w.koperasi.supervisorDid,
    ]) {
      expect((await get(did, row.id)).status).toBe(200);
    }
  });

  it("shows a koperasi-scoped job to that koperasi's staff, not to its borrowers", async () => {
    const w = await world();
    const row = await job({ koperasiId: w.koperasi.koperasiId });
    expect((await get(w.koperasi.managerDid, row.id)).status).toBe(200);
    expect((await get(w.koperasi.officerDid, row.id)).status).toBe(200);
    expect((await get(WARUNG, row.id)).status).toBe(404);
    expect((await get(w.other.managerDid, row.id)).status).toBe(404);
  });

  it("shows an admin every job", async () => {
    const w = await world();
    const scoped = await job({ applicationId: w.applicationId });
    const unscoped = await job({});
    expect((await get(ADMIN_DID, scoped.id)).status).toBe(200);
    expect((await get(ADMIN_DID, unscoped.id)).status).toBe(200);
  });

  it("answers 404 to a stranger, another borrower and another koperasi's staff", async () => {
    const w = await world();
    const row = await job({ applicationId: w.applicationId });
    await t.userId(STRANGER);
    for (const did of [
      STRANGER,
      OTHER_WARUNG,
      w.other.officerDid,
      w.other.managerDid,
    ]) {
      const response = await get(did, row.id);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "NOT_FOUND" });
    }
  });

  it("answers 404 to everyone but an admin for a job with no scope", async () => {
    const w = await world();
    const row = await job({});
    expect((await get(w.koperasi.managerDid, row.id)).status).toBe(404);
    expect((await get(WARUNG, row.id)).status).toBe(404);
  });

  it("answers the same 404 for a missing or malformed id", async () => {
    await world();
    const missing = await get(ADMIN_DID, crypto.randomUUID());
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "NOT_FOUND" });
    expect((await get(ADMIN_DID, "not-a-uuid")).status).toBe(404);
  });

  it("needs a token", async () => {
    const w = await world();
    const row = await job({ applicationId: w.applicationId });
    expect((await get(null, row.id)).status).toBe(401);
  });
});
