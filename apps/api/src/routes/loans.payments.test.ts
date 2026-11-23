import { randomUUID } from "node:crypto";
import { fromUnits, mockIdrxAbi, toUnits } from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import { zeroHash } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { loanIdOf } from "../chain/ids";
import {
  auditLog,
  fiatAccounts,
  fiatLedger,
  relayerJobs,
  repayments,
} from "../db/schema";
import { MockFiatBridge, repaymentRefOf } from "../fiat/bridge";
import { assertLedgerConsistent, postEntry } from "../fiat/ledger";
import { enqueue } from "../relayer/jobs";
import { ADMIN_DID } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { errorChain } from "../test/db";
import {
  type Applied,
  CHAIN_STATUS,
  createLoanFlow,
  json,
  type LoanFlow,
} from "../test/loan-flow";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

interface Queued {
  repaymentId: string;
  jobId: string;
}

describe.skipIf(skip)("manual repayments", () => {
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

  /** An active loan: the borrower agreed to the terms and was paid out. */
  async function activeLoan(
    slug: string,
  ): Promise<{ applied: Applied; principal: number }> {
    const loan = await flow.approvedLoan(slug);
    const agreed = await flow.t.call(
      loan.applied.did,
      "POST",
      flow.appPath(loan.applied, "/terms"),
      {
        agree: true,
        askedForOtherFees: false,
      },
    );
    expect(agreed.status).toBe(202);
    await flow.drainAll();
    expect((await flow.loanOf(loan.applied)).status).toBe(CHAIN_STATUS.Active);
    return loan;
  }

  const payPath = (applied: Applied): string =>
    `/loans/${applied.applicationId}/payments`;
  const pay = (applied: Applied, amount: unknown, did = applied.did) =>
    flow.t.call(did, "POST", payPath(applied), { amount });
  const balanceOf = async (applied: Applied): Promise<number> =>
    (
      await json<{ balance: number }>(
        await flow.t.call(applied.did, "GET", "/fiat/me"),
      )
    ).balance;
  const escrowOf = async (applied: Applied): Promise<number | undefined> =>
    (
      await flow.t.db
        .select()
        .from(fiatAccounts)
        .where(
          and(
            eq(fiatAccounts.ownerKind, "koperasi_escrow"),
            eq(fiatAccounts.koperasiId, applied.koperasiId),
          ),
        )
    )[0]?.balance;

  it("pays one installment from the borrower's account into the escrow", async () => {
    const { applied, principal } = await activeLoan("pay-one");
    const loan = await flow.loanOf(applied);
    const installment = fromUnits(loan.weeklyInstallment);

    const response = await pay(applied, installment);
    expect(response.status).toBe(202);
    const { repaymentId, jobId } = await json<Queued>(response);

    const [job] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    expect(job).toMatchObject({
      kind: "mintToPool",
      sender: "bridge",
      functionName: "mintToPool",
      idempotencyKey: `repay:${repaymentId}`,
      applicationId: applied.applicationId,
    });
    // No Rupiah moves before the chain confirms.
    expect(await balanceOf(applied)).toBe(principal);
    const [queued] = await flow.t.db.select().from(repayments);
    expect(queued).toMatchObject({
      id: repaymentId,
      source: "va_manual",
      amount: installment,
      status: "minting",
      relayerJobId: jobId,
    });

    await flow.drainAll();

    expect((await flow.loanOf(applied)).paid).toBe(toUnits(installment));
    expect(await balanceOf(applied)).toBe(principal - installment);
    expect(await escrowOf(applied)).toBe(
      fromUnits(await flow.idleCash(applied.pool)),
    );
    const [settled] = await flow.t.db.select().from(repayments);
    expect(settled?.status).toBe("settled");
    const legs = (await flow.t.db.select().from(fiatLedger)).filter(
      (row) => row.kind === "repayment_va",
    );
    expect(legs.map((row) => row.amount).sort((a, b) => a - b)).toEqual([
      -installment,
      installment,
    ]);
    await assertLedgerConsistent(flow.t.db);
    expect(await flow.dbStatus(applied)).toBe("active");

    const audits = await flow.t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "repayment.requested"));
    expect(audits).toHaveLength(1);
    // Nothing is left to do, and a drain again moves nothing.
    expect(await flow.drainRaw()).toMatchObject({ confirmed: 0 });
    expect(await balanceOf(applied)).toBe(principal - installment);
  });

  it("refuses more than the loan still owes", async () => {
    const { applied } = await activeLoan("pay-over");
    const loan = await flow.loanOf(applied);
    const response = await pay(applied, fromUnits(loan.totalDue) + 1);
    expect(response.status).toBe(422);
    expect(await json(response)).toEqual({ error: "REPAYMENT_EXCEEDS_DUE" });
    expect(await flow.t.db.select().from(repayments)).toHaveLength(0);
  });

  it("is the borrower's own route only, and takes a whole positive amount", async () => {
    const { applied } = await activeLoan("pay-own");
    for (const did of [applied.officerDid, applied.managerDid, ADMIN_DID]) {
      expect((await pay(applied, 1_000, did)).status, did).toBe(404);
    }
    for (const amount of [0, -5, 1.5, "100", null]) {
      expect((await pay(applied, amount)).status, String(amount)).toBe(400);
    }
    expect(
      (await flow.t.call(null, "POST", payPath(applied), { amount: 1_000 }))
        .status,
    ).toBe(401);
    expect(await flow.t.db.select().from(repayments)).toHaveLength(0);
  });

  it("takes no payment before the loan is paid out", async () => {
    const { applied } = await flow.approvedLoan("pay-approved");
    const response = await pay(applied, 1_000);
    expect(response.status).toBe(409);
    expect(await json(response)).toEqual({ error: "INVALID_STATUS" });
    expect(await flow.t.db.select().from(repayments)).toHaveLength(0);
  });

  it("holds the amount of a payment on its way against the next one", async () => {
    const { applied, principal } = await activeLoan("pay-race");
    // Each fits the balance, both together do not, and both fit what is owed.
    const amount = Math.floor(principal / 2) + 1_000;
    const results = await Promise.all([
      pay(applied, amount),
      pay(applied, amount),
    ]);
    expect(results.map((response) => response.status).sort()).toEqual([
      202, 409,
    ]);
    const refused = results.find((response) => response.status === 409);
    expect(refused && (await json(refused))).toEqual({
      error: "INSUFFICIENT_BALANCE",
    });
    expect(await flow.t.db.select().from(repayments)).toHaveLength(1);
    await flow.drainAll();
    expect(await balanceOf(applied)).toBe(principal - amount);
    await assertLedgerConsistent(flow.t.db);
  });

  it("counts payments on their way against what the loan owes", async () => {
    const { applied, principal } = await activeLoan("pay-pending-due");
    const loan = await flow.loanOf(applied);
    const due = fromUnits(loan.totalDue);
    const first = principal - 1_000;
    expect((await pay(applied, first)).status).toBe(202);
    const response = await pay(applied, due - first + 1);
    expect(response.status).toBe(422);
    expect(await json(response)).toEqual({ error: "REPAYMENT_EXCEEDS_DUE" });
  });

  it("rejects a payment whose mint the token reverted, and frees what it held", async () => {
    const { applied, principal } = await activeLoan("pay-revert");
    const amount = Math.floor(principal * 0.6);
    const { repaymentId } = await json<Queued>(await pay(applied, amount));
    const [row] = await flow.t.db.select().from(repayments);
    // Its reference was used on the token already, outside the API.
    const hash = await flow.clients.wallets.bridge.writeContract({
      address: chain.deployments.mockIdrx,
      abi: mockIdrxAbi,
      functionName: "mintToPool",
      args: [applied.pool, 1n, 0, row?.paymentRef as `0x${string}`, zeroHash],
    });
    await flow.clients.public.waitForTransactionReceipt({ hash });
    expect(await flow.drainRaw()).toMatchObject({ reverted: 1 });
    expect(
      await flow.t.db
        .select()
        .from(fiatLedger)
        .where(eq(fiatLedger.kind, "repayment_va")),
    ).toHaveLength(0);

    // Still held until something looks at it; looking at it frees it.
    const read = await flow.t.call(
      applied.did,
      "GET",
      `${payPath(applied)}/${repaymentId}`,
    );
    expect(read.status).toBe(200);
    expect(await json(read)).toMatchObject({
      id: repaymentId,
      status: "rejected",
      amount,
    });
    expect(await balanceOf(applied)).toBe(principal);
    expect((await pay(applied, amount)).status).toBe(202);
    await flow.drainAll();
    expect(await balanceOf(applied)).toBe(principal - amount);
  });

  it("marks a reverted payment rejected when the next payment is asked for", async () => {
    const { applied, principal } = await activeLoan("pay-revert-next");
    const amount = Math.floor(principal * 0.6);
    await pay(applied, amount);
    const [row] = await flow.t.db.select().from(repayments);
    const hash = await flow.clients.wallets.bridge.writeContract({
      address: chain.deployments.mockIdrx,
      abi: mockIdrxAbi,
      functionName: "mintToPool",
      args: [applied.pool, 1n, 0, row?.paymentRef as `0x${string}`, zeroHash],
    });
    await flow.clients.public.waitForTransactionReceipt({ hash });
    expect(await flow.drainRaw()).toMatchObject({ reverted: 1 });
    expect((await pay(applied, amount)).status).toBe(202);
    const rows = await flow.t.db.select().from(repayments);
    expect(rows.map((item) => item.status).sort()).toEqual([
      "minting",
      "rejected",
    ]);
  });

  it("credits a QRIS split to the escrow alone, and a repayment only once", async () => {
    const { applied, principal } = await activeLoan("pay-qris");
    const loan = await flow.loanOf(applied);
    const amount = 50_000;
    const id = randomUUID();
    await flow.t.admin.insert(repayments).values({
      id,
      applicationId: applied.applicationId,
      source: "qris_split",
      simDay: 1,
      amount,
      paymentRef: repaymentRefOf(id),
      status: "minting",
    });
    const job = await flow.t.db.transaction((tx) =>
      enqueue(tx, {
        kind: "mintToPool",
        idempotencyKey: `repay:${id}`,
        sender: "bridge",
        address: chain.deployments.mockIdrx,
        abi: "mockIdrx",
        functionName: "mintToPool",
        args: [
          applied.pool,
          toUnits(amount),
          1,
          repaymentRefOf(id),
          loanIdOf(applied.applicationRef),
        ],
        applicationId: applied.applicationId,
      }),
    );
    await flow.t.admin
      .update(repayments)
      .set({ relayerJobId: job.id })
      .where(eq(repayments.id, id));
    await flow.drainAll();

    expect((await flow.loanOf(applied)).paid).toBe(toUnits(amount));
    const rows = (await flow.t.db.select().from(fiatLedger)).filter(
      (row) => row.kind === "repayment_qris",
    );
    expect(rows.map((row) => row.amount)).toEqual([amount]);
    // The borrower's account is not touched; the escrow mirrors the pool.
    expect(await balanceOf(applied)).toBe(principal);
    expect(await escrowOf(applied)).toBe(
      fromUnits(await flow.idleCash(applied.pool)),
    );
    expect((await flow.loanOf(applied)).totalDue).toBe(loan.totalDue);
    await assertLedgerConsistent(flow.t.db);

    // Crediting the same job again returns its rows and moves nothing.
    const bridge = new MockFiatBridge(chain.deployments.mockIdrx);
    const again = await flow.t.db.transaction((tx) =>
      bridge.creditRepayment(tx, job.id),
    );
    expect(again.ledger.map((row) => row.id)).toEqual(
      rows.map((row) => row.id),
    );
    expect(await escrowOf(applied)).toBe(
      fromUnits(await flow.idleCash(applied.pool)),
    );

    // One split per loan and simulated day.
    const other = randomUUID();
    await expect(
      flow.t.admin.insert(repayments).values({
        id: other,
        applicationId: applied.applicationId,
        source: "qris_split",
        simDay: 1,
        amount,
        paymentRef: repaymentRefOf(other),
        status: "minting",
      }),
    ).rejects.toThrow();
  });

  it("credits nothing for a payment the job does not match", async () => {
    const { applied, principal } = await activeLoan("pay-mismatch");
    const loan = await flow.loanOf(applied);
    const { jobId, repaymentId } = await json<Queued>(
      await pay(applied, fromUnits(loan.weeklyInstallment)),
    );
    await flow.drainAll();
    const bridge = new MockFiatBridge(chain.deployments.mockIdrx);
    // The row says another amount than the one that was minted.
    await flow.t.admin
      .update(repayments)
      .set({ amount: 1_000 })
      .where(eq(repayments.id, repaymentId));
    await expect(
      flow.t.db.transaction((tx) => bridge.creditRepayment(tx, jobId)),
    ).rejects.toMatchObject({
      status: 422,
      code: "NO_MATCHING_ONCHAIN_EVENT",
    });
    // A job that is not a repayment mint (the deposit's) is no proof either.
    const [deposit] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.kind, "mintToPool"));
    if (!deposit) throw new Error("no deposit job");
    await expect(
      flow.t.db.transaction((tx) => bridge.creditRepayment(tx, deposit.id)),
    ).rejects.toMatchObject({
      status: 422,
      code: "NO_MATCHING_ONCHAIN_EVENT",
    });
    expect(await balanceOf(applied)).toBe(
      principal - fromUnits(loan.weeklyInstallment),
    );
  });

  it("credits nothing for a payment that carries a service fee", async () => {
    const { applied } = await activeLoan("pay-fee");
    const loan = await flow.loanOf(applied);
    const { jobId } = await json<Queued>(
      await pay(applied, fromUnits(loan.weeklyInstallment)),
    );
    await flow.drainAll();
    const [job] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    const receipt = job?.receipt as {
      logs: { eventName: string; args: Record<string, unknown> }[];
    };
    // The pool kept a fee out of the payment: a ledger leg of its own is needed for that.
    const doctored = {
      ...receipt,
      logs: receipt.logs.map((log) =>
        log.eventName === "LoanRepaid"
          ? { ...log, args: { ...log.args, fee: "1" } }
          : log,
      ),
    };
    await flow.t.admin
      .update(relayerJobs)
      .set({ receipt: doctored })
      .where(eq(relayerJobs.id, jobId));
    const bridge = new MockFiatBridge(chain.deployments.mockIdrx);
    await expect(
      flow.t.db.transaction((tx) => bridge.creditRepayment(tx, jobId)),
    ).rejects.toMatchObject({
      status: 422,
      code: "NO_MATCHING_ONCHAIN_EVENT",
    });
  });

  it("refuses the single-credit kinds on any account but an escrow", async () => {
    const { applied } = await activeLoan("pay-kinds");
    const [deposit] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.kind, "mintToPool"));
    const [account] = await flow.t.db
      .select()
      .from(fiatAccounts)
      .where(eq(fiatAccounts.ownerKind, "borrower"));
    if (!deposit || !account?.borrowerId) throw new Error("no loan to pay");
    for (const kind of ["koperasi_deposit", "repayment_qris"] as const) {
      const message = await flow.t.db
        .transaction((tx) =>
          postEntry(tx, {
            owner: {
              kind: "borrower",
              borrowerId: account.borrowerId as string,
            },
            kind,
            amount: 1_000,
            relayerJobId: deposit.id,
            idempotencyKey: `test:${kind}`,
          }),
        )
        .then(
          () => "accepted",
          (error: unknown) => errorChain(error),
        );
      expect(message, kind).toContain(
        `an entry of kind ${kind} must credit a koperasi_escrow account`,
      );
    }
    expect(await balanceOf(applied)).toBeGreaterThan(0);
    await assertLedgerConsistent(flow.t.db);
  });
});
