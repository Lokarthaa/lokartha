import { fromUnits, poolGovernanceAbi, toUnits } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applications, fiatAccounts, fiatLedger } from "../db/schema";
import { assertLedgerConsistent } from "../fiat/ledger";
import { ADMIN_DID } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  CHAIN_STATUS,
  createLoanFlow,
  json,
  type LoanFlow,
  within,
} from "../test/loan-flow";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

const DEPOSIT = 50_000_000;

/**
 * One loan from the pool's provisioning to the day it is paid out, through
 * the public routes and the relayer only: the persona `warung_qris_lancar`.
 */
describe.skipIf(skip)("loan flow, end to end", () => {
  let chain: TestChain;
  let flow: LoanFlow;

  beforeAll(async () => {
    chain = await testChain();
    flow = await createLoanFlow(chain);
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), flow.t.close()]);
  });

  it("takes an application from a deposit to an active, paid-out loan", async () => {
    const { t } = flow;

    // 1. The admin provisions the koperasi's pool.
    const setup = await flow.provision("e2e");
    expect(await flow.idleCash(setup.pool)).toBe(0n);

    // 2. The manager records a cash deposit, the admin settles it and the pool fills.
    const recorded = await t.call(
      setup.managerDid,
      "POST",
      `/fiat/koperasi/${setup.koperasiId}/deposits`,
      { amount: DEPOSIT, ref: "BANK-E2E-0001" },
    );
    expect(recorded.status).toBe(201);
    const { id: depositId } = await json<{ id: string }>(recorded);
    const settled = await t.call(
      ADMIN_DID,
      "POST",
      `/fiat/deposits/${depositId}/settle`,
    );
    expect(settled.status).toBe(202);
    await flow.drainAll();
    expect(await flow.idleCash(setup.pool)).toBe(toUnits(DEPOSIT));

    // 3. The borrower joins (membership, KYC, consents) and applies.
    const applied = await flow.apply(setup, "e2e");
    expect(await flow.dbStatus(applied)).toBe("submitted");
    expect((await flow.loanOf(applied)).status).toBe(CHAIN_STATUS.Submitted);

    // 4. Proofs, features and the signed score.
    const limit = await flow.scored(applied);
    expect(limit).toBeGreaterThanOrEqual(2_000_000);

    // 5. The officer starts the review, signs the credit review and visits the shop.
    await flow.reviewed(applied);
    expect(await flow.dbStatus(applied)).toBe("under_review");
    expect((await flow.loanOf(applied)).status).toBe(CHAIN_STATUS.UnderReview);

    // 6. The decision is signed and the pool approves.
    const principal = within(limit);
    await flow.approve(applied, principal);
    expect((await flow.loanOf(applied)).status).toBe(CHAIN_STATUS.Approved);

    // 7. The borrower reads the terms and agrees; the relayer does the rest.
    const idleBefore = await flow.idleCash(setup.pool);
    const terms = await json<{ principal: number; weeklyInstallment: number }>(
      await t.call(applied.did, "GET", flow.appPath(applied, "/terms")),
    );
    expect(terms.principal).toBe(principal);
    const confirmed = await t.call(
      applied.did,
      "POST",
      flow.appPath(applied, "/terms"),
      { agree: true, askedForOtherFees: false },
    );
    expect(confirmed.status).toBe(202);
    await flow.drainAll();

    // The pool lent the principal, the bridge burned it and the borrower was paid.
    const loan = await flow.loanOf(applied);
    expect(loan.status).toBe(CHAIN_STATUS.Active);
    expect(loan.principal).toBe(toUnits(principal));
    expect(await flow.idleCash(setup.pool)).toBe(
      idleBefore - toUnits(principal),
    );
    const offRamp = await flow.clients.public.readContract({
      address: setup.governance,
      abi: poolGovernanceAbi,
      functionName: "offRamp",
    });
    expect(await flow.tokenBalance(offRamp)).toBe(0n);

    const me = await json<{ balance: number }>(
      await t.call(applied.did, "GET", "/fiat/me"),
    );
    expect(me.balance).toBe(principal);
    const accounts = await t.db.select().from(fiatAccounts);
    // The escrow mirrors the pool's idle cash: the principal sits with the borrower.
    expect(accounts.map((row) => [row.ownerKind, row.balance]).sort()).toEqual([
      ["borrower", principal],
      ["koperasi_escrow", DEPOSIT - principal],
    ]);
    expect(fromUnits(await flow.idleCash(setup.pool))).toBe(
      DEPOSIT - principal,
    );
    // The deposit, then the two legs of the disbursement.
    expect(await t.db.select().from(fiatLedger)).toHaveLength(3);
    const [application] = await t.db
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, applied.applicationId));
    expect(application?.status).toBe("active");
    // The shop's weekly installment is what the pool now expects.
    expect(loan.weeklyInstallment).toBe(toUnits(terms.weeklyInstallment));

    // Every balance is the sum of its ledger.
    await assertLedgerConsistent(t.db);

    // Nothing is left to do.
    expect(await flow.drainRaw()).toMatchObject({
      confirmed: 0,
      reverted: 0,
      failed: 0,
    });
  });
});
