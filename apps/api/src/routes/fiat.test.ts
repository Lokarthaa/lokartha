import { toUnits } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  fiatAccounts,
  fiatDeposits,
  fiatLedger,
  relayerJobs,
} from "../db/schema";
import { assertLedgerConsistent } from "../fiat/ledger";
import { ADMIN_DID, seedBorrowerMember, seedKoperasi } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  createLoanFlow,
  json,
  type LoanFlow,
  type PoolSetup,
} from "../test/loan-flow";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

interface Recorded {
  id: string;
  koperasiId: string;
  amount: number;
  ref: string;
  status: string;
}

describe.skipIf(skip)("koperasi cash deposits", () => {
  let chain: TestChain;
  let flow: LoanFlow;

  beforeAll(async () => {
    chain = await testChain();
    flow = await createLoanFlow(chain);
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), flow.t.close()]);
  });
  beforeEach(async () => {
    await flow.t.reset();
  });
  afterEach(async () => {
    await assertLedgerConsistent(flow.t.db);
  });

  const record = (setup: PoolSetup, body: unknown, did = setup.managerDid) =>
    flow.t.call(
      did,
      "POST",
      `/fiat/koperasi/${setup.koperasiId}/deposits`,
      body,
    );
  const settle = (id: string, did = ADMIN_DID) =>
    flow.t.call(did, "POST", `/fiat/deposits/${id}/settle`);

  it("records a deposit, settles it as the admin and fills the pool and the escrow ledger", async () => {
    const setup = await flow.provision("dep-ok");
    expect(await flow.idleCash(setup.pool)).toBe(0n);

    const recorded = await record(setup, {
      amount: 50_000_000,
      ref: "BANK-0001",
    });
    expect(recorded.status).toBe(201);
    const deposit = await json<Recorded>(recorded);
    expect(deposit).toMatchObject({
      koperasiId: setup.koperasiId,
      amount: 50_000_000,
      ref: "BANK-0001",
      status: "pending",
    });
    // Recording moves nothing: no job, no money, no ledger row.
    expect(await flow.t.db.select().from(relayerJobs)).toHaveLength(0);
    expect(await flow.idleCash(setup.pool)).toBe(0n);
    expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(0);

    const settling = await settle(deposit.id);
    expect(settling.status).toBe(202);
    const { jobId } = await json<{ jobId: string }>(settling);
    const [job] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    expect(job).toMatchObject({
      kind: "mintToPool",
      status: "queued",
      sender: "bridge",
      idempotencyKey: `deposit:${deposit.id}`,
      koperasiId: setup.koperasiId,
    });
    // Still nothing until the mint is confirmed.
    expect(await flow.idleCash(setup.pool)).toBe(0n);
    expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(0);

    await flow.drainAll();
    expect(await flow.idleCash(setup.pool)).toBe(toUnits(50_000_000));
    const [row] = await flow.t.db.select().from(fiatLedger);
    expect(row).toMatchObject({
      kind: "koperasi_deposit",
      amount: 50_000_000,
      balanceAfter: 50_000_000,
      relayerJobId: jobId,
      idempotencyKey: `deposit:${deposit.id}`,
    });
    const [account] = await flow.t.db.select().from(fiatAccounts);
    expect(account).toMatchObject({
      ownerKind: "koperasi_escrow",
      koperasiId: setup.koperasiId,
      balance: 50_000_000,
    });
    const [settled] = await flow.t.db.select().from(fiatDeposits);
    expect(settled?.status).toBe("settled");
    expect(settled?.settledAt).toBeInstanceOf(Date);
  });

  it("moves no Rupiah until the mint has its confirmations", async () => {
    flow.setConfirmations(3);
    try {
      const setup = await flow.provision("dep-deep");
      const { id } = await json<Recorded>(
        await record(setup, { amount: 4_000_000, ref: "DEEP-1" }),
      );
      expect((await settle(id)).status).toBe(202);

      // Mined, with one confirmation: the pool has the tokens, the ledger nothing.
      await flow.drainRaw();
      expect(await flow.idleCash(setup.pool)).toBe(toUnits(4_000_000));
      expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(0);
      await flow.mine(1);
      await flow.drainRaw();
      expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(0);

      await flow.mine(1);
      await flow.drainAll();
      const [row] = await flow.t.db.select().from(fiatLedger);
      expect(row).toMatchObject({
        kind: "koperasi_deposit",
        amount: 4_000_000,
      });
      const [deposit] = await flow.t.db.select().from(fiatDeposits);
      expect(deposit?.status).toBe("settled");
    } finally {
      flow.setConfirmations(1);
    }
  });

  it("adds up the deposits of one koperasi in its ledger", async () => {
    const setup = await flow.provision("dep-sum");
    for (const [ref, amount] of [
      ["A-1", 10_000_000],
      ["A-2", 5_000_000],
    ] as const) {
      const { id } = await json<Recorded>(await record(setup, { amount, ref }));
      expect((await settle(id)).status).toBe(202);
    }
    await flow.drainAll();
    const rows = await flow.t.db.select().from(fiatLedger);
    expect(rows.map((row) => row.balanceAfter).sort((a, b) => a - b)).toEqual([
      10_000_000, 15_000_000,
    ]);
    expect(await flow.idleCash(setup.pool)).toBe(toUnits(15_000_000));
  });

  it("refuses the same reference again", async () => {
    const setup = await flow.provision("dep-dup");
    const body = { amount: 1_000_000, ref: "SAME-REF" };
    expect((await record(setup, body)).status).toBe(201);
    const again = await record(setup, body);
    expect(again.status).toBe(409);
    expect(await json(again)).toEqual({ error: "DEPOSIT_DUPLICATE" });
    // Another koperasi cannot reuse it either: the token takes a reference once.
    const other = await flow.provision("dep-dup-2");
    const crossed = await record(other, body);
    expect(crossed.status).toBe(409);
    expect(await flow.t.db.select().from(fiatDeposits)).toHaveLength(1);
  });

  it("keeps the reference as the bank writes it, trimmed and in capitals", async () => {
    const setup = await flow.provision("dep-norm");
    const first = await record(setup, { amount: 1_000_000, ref: " bank-a1 " });
    expect(first.status).toBe(201);
    expect((await json<Recorded>(first)).ref).toBe("BANK-A1");
    for (const ref of ["BANK-A1", "bank-a1", "Bank-A1  "]) {
      const again = await record(setup, { amount: 1_000_000, ref });
      expect(again.status, ref).toBe(409);
      expect(await json(again)).toEqual({ error: "DEPOSIT_DUPLICATE" });
    }
  });

  it("does not settle the same deposit twice", async () => {
    const setup = await flow.provision("dep-twice");
    const { id } = await json<Recorded>(
      await record(setup, { amount: 2_000_000, ref: "TWICE" }),
    );
    const first = await json<{ jobId: string }>(await settle(id));
    // While the job is on its way, settling again is the same job.
    const second = await json<{ jobId: string }>(await settle(id));
    expect(second.jobId).toBe(first.jobId);
    await flow.drainAll();
    const late = await settle(id);
    expect(late.status).toBe(409);
    expect(await json(late)).toEqual({ error: "INVALID_STATUS" });
    expect(await flow.idleCash(setup.pool)).toBe(toUnits(2_000_000));
    expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(1);
  });

  it("rejects a deposit whose mint the token reverted, and settles it no more", async () => {
    const setup = await flow.provision("dep-onchain");
    // The reference was minted under already, outside the API.
    await flow.fund(setup.pool, 1_000, "TAKEN");
    const { id } = await json<Recorded>(
      await record(setup, { amount: 3_000_000, ref: "TAKEN" }),
    );
    expect((await settle(id)).status).toBe(202);
    expect(await flow.drainRaw()).toMatchObject({ reverted: 1 });
    expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(0);
    // The reverted job is not a settlement: the deposit is still pending...
    const [pending] = await flow.t.db.select().from(fiatDeposits);
    expect(pending?.status).toBe("pending");
    // ...until the next settlement finds out, and refuses from then on.
    for (let attempt = 0; attempt < 2; attempt++) {
      const again = await settle(id);
      expect(again.status).toBe(409);
      expect(await json(again)).toEqual({ error: "INVALID_STATUS" });
      const [row] = await flow.t.db.select().from(fiatDeposits);
      expect(row?.status).toBe("rejected");
    }
    expect(await flow.t.db.select().from(fiatLedger)).toHaveLength(0);
  });

  it("is for the manager to record and the admin to settle", async () => {
    const setup = await flow.provision("dep-roles");
    const body = { amount: 1_000_000, ref: "ROLES" };
    for (const did of [setup.officerDid, setup.supervisorDid]) {
      expect((await record(setup, body, did)).status, did).toBe(404);
    }
    const stranger = await seedKoperasi(flow.t, "dep-roles-other");
    expect((await record(setup, body, stranger.managerDid)).status).toBe(404);
    expect(
      (
        await flow.t.call(
          null,
          "POST",
          `/fiat/koperasi/${setup.koperasiId}/deposits`,
          body,
        )
      ).status,
    ).toBe(401);
    expect(await flow.t.db.select().from(fiatDeposits)).toHaveLength(0);

    const { id } = await json<Recorded>(await record(setup, body));
    for (const did of [setup.managerDid, setup.officerDid]) {
      expect((await settle(id, did)).status, did).toBe(404);
    }
    expect((await settle("not-a-uuid")).status).toBe(404);
    expect((await settle("00000000-0000-4000-8000-000000000000")).status).toBe(
      404,
    );
    expect(await flow.t.db.select().from(relayerJobs)).toHaveLength(0);
  });

  it("keeps the amount and reference within bounds", async () => {
    const setup = await flow.provision("dep-bounds");
    for (const body of [
      { amount: 0, ref: "X" },
      { amount: -5, ref: "X" },
      { amount: 1.5, ref: "X" },
      { amount: 1_000_000_000_001, ref: "X" },
      { amount: "100", ref: "X" },
      { amount: 100, ref: "" },
      { amount: 100, ref: "   " },
      { amount: 100, ref: "has space" },
      { amount: 100, ref: "under_score" },
      { amount: 100, ref: "x".repeat(65) },
      { amount: 100 },
      { ref: "X" },
      { amount: 100, ref: "X", extra: true },
    ]) {
      expect((await record(setup, body)).status, JSON.stringify(body)).toBe(
        400,
      );
    }
    // The limits themselves are fine.
    expect((await record(setup, { amount: 1, ref: "x" })).status).toBe(201);
    expect(
      (await record(setup, { amount: 1_000_000_000_000, ref: "y".repeat(64) }))
        .status,
    ).toBe(201);
  });

  it("refuses to settle for a koperasi without a pool", async () => {
    const { koperasiId, managerDid } = await seedKoperasi(flow.t, "dep-nopool");
    const recorded = await flow.t.call(
      managerDid,
      "POST",
      `/fiat/koperasi/${koperasiId}/deposits`,
      { amount: 1_000_000, ref: "NOPOOL" },
    );
    expect(recorded.status).toBe(201);
    const { id } = await json<Recorded>(recorded);
    const settling = await settle(id);
    expect(settling.status).toBe(409);
    expect(await json(settling)).toEqual({ error: "POOL_NOT_READY" });
  });

  describe("GET /fiat/me", () => {
    it("is empty for a borrower who was paid nothing", async () => {
      const setup = await flow.provision("me-empty");
      await seedBorrowerMember(
        flow.t,
        setup.koperasiId,
        setup.managerDid,
        "did:privy:me-empty-borrower",
      );
      const response = await flow.t.call(
        "did:privy:me-empty-borrower",
        "GET",
        "/fiat/me",
      );
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({ balance: 0, ledger: [] });
    });

    it("refuses a malformed koperasi filter", async () => {
      const setup = await flow.provision("me-filter");
      await seedBorrowerMember(
        flow.t,
        setup.koperasiId,
        setup.managerDid,
        "did:privy:me-filter-borrower",
      );
      const did = "did:privy:me-filter-borrower";
      expect(
        (await flow.t.call(did, "GET", "/fiat/me?koperasiId=nope")).status,
      ).toBe(400);
      expect(
        (
          await flow.t.call(
            did,
            "GET",
            `/fiat/me?koperasiId=${setup.koperasiId}`,
          )
        ).status,
      ).toBe(200);
    });

    it("shows the balance and the ledger of a paid borrower, to that borrower only", async () => {
      const { applied, principal } = await flow.approvedLoan("me-paid");
      expect(
        (
          await flow.t.call(
            applied.did,
            "POST",
            flow.appPath(applied, "/terms"),
            { agree: true, askedForOtherFees: false },
          )
        ).status,
      ).toBe(202);
      await flow.drainAll();
      const response = await flow.t.call(applied.did, "GET", "/fiat/me");
      expect(response.status).toBe(200);
      const body = await json<{
        balance: number;
        ledger: {
          kind: string;
          amount: number;
          balanceAfter: number;
          id: string;
          createdAt: string;
        }[];
      }>(response);
      expect(body.balance).toBe(principal);
      expect(body.ledger).toHaveLength(1);
      expect(body.ledger[0]).toMatchObject({
        kind: "disbursement",
        amount: principal,
        balanceAfter: principal,
      });
      // Staff are not borrowers: they have no account to read.
      expect(
        (await flow.t.call(applied.managerDid, "GET", "/fiat/me")).status,
      ).toBe(404);
      expect((await flow.t.call(null, "GET", "/fiat/me")).status).toBe(401);
    });
  });
});
