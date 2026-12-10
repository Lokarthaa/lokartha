import { createTestIndexer } from "envio";
import { describe, expect, it } from "vitest";
import {
  bytes32,
  DAY,
  dayWib,
  FEE,
  type Item,
  LOAN,
  loanKey,
  OFFRAMP,
  POOL,
  poolCreated,
  poolEvent,
  poolId,
  run,
  T0,
  transfer,
  ZERO,
} from "./helpers.ts";

const APP = bytes32(0xa1);
const CONSENT = bytes32(0xa2);
const DECISION = bytes32(0xa3);
const TERMS = bytes32(0xa4);
const REASON = bytes32(0xa5);

const PRINCIPAL = 1_000_000n;
const TOTAL_DUE = 1_100_000n;

const submit = (o = {}): Item =>
  poolEvent(
    "LoanSubmitted",
    { loanId: LOAN, applicationCommitment: APP, consentCommitment: CONSENT },
    o,
  );
const review = (o = {}): Item =>
  poolEvent("ReviewStarted", { loanId: LOAN }, o);
const approve = (o = {}): Item =>
  poolEvent(
    "LoanApproved",
    {
      loanId: LOAN,
      principal: PRINCIPAL,
      termMonths: 6n,
      aprBps: 2400n,
      isOverride: true,
    },
    o,
  );
const disburse = (o = {}): Item[] => [
  poolEvent(
    "LoanDisbursed",
    {
      loanId: LOAN,
      principal: PRINCIPAL,
      totalDue: TOTAL_DUE,
      offRampRef: bytes32(0xb1),
    },
    o,
  ),
  transfer(POOL, OFFRAMP, PRINCIPAL, o),
];
const repay = (
  amount: bigint,
  principalPart: bigint,
  interestPart: bigint,
  fee: bigint,
  ref: number,
  o = {},
): Item[] => [
  transfer(ZERO, POOL, amount, o),
  poolEvent(
    "LoanRepaid",
    {
      loanId: LOAN,
      amount,
      principalPart,
      interestPart,
      fee,
      paymentRef: bytes32(ref),
    },
    o,
  ),
  ...(fee > 0n ? [transfer(POOL, FEE, fee, o)] : []),
];
const deposit = (amount: bigint, o = {}): Item[] => [
  transfer(ZERO, POOL, amount, o),
  poolEvent("Funded", { amount, ref: bytes32(0xf0) }, o),
];

const start = async () => {
  const indexer = createTestIndexer();
  await run(indexer, [poolCreated(), ...deposit(5_000_000n)]);
  return indexer;
};

describe("loan lifecycle", () => {
  it("indexes a full happy path with payments and a snapshot", async () => {
    const indexer = await start();
    await run(indexer, [
      submit({ block: 2 }),
      review({ block: 2 }),
      approve({ block: 2 }),
      poolEvent(
        "TermsConfirmed",
        { loanId: LOAN, termsCommitment: TERMS },
        { block: 2 },
      ),
      ...disburse({ block: 3 }),
      ...repay(550_000n, 500_000n, 50_000n, 10_000n, 1, { block: 4 }),
      ...repay(550_000n, 500_000n, 50_000n, 10_000n, 2, { block: 5 }),
      poolEvent("LoanFullyRepaid", { loanId: LOAN }, { block: 5 }),
    ]);

    const loan = await indexer.Loan.getOrThrow(loanKey());
    expect(loan).toMatchObject({
      chainId: 31337,
      pool_id: poolId(),
      poolAddress: POOL,
      loanId: LOAN,
      status: "repaid",
      applicationCommitment: APP,
      consentCommitment: CONSENT,
      termsCommitment: TERMS,
      principal: PRINCIPAL,
      termMonths: 6,
      aprBps: 2400,
      isOverride: true,
      totalDue: TOTAL_DUE,
      totalPaid: TOTAL_DUE,
      outstanding: 0n,
      principalRepaid: PRINCIPAL,
      outstandingPrincipal: 0n,
      offRampRef: bytes32(0xb1),
    });

    const payments = await indexer.Payment.getAll();
    expect(payments).toHaveLength(2);
    expect(payments.map((p) => p.paymentRef).sort()).toEqual([
      bytes32(1),
      bytes32(2),
    ]);
    expect(payments[0]).toMatchObject({
      loan_id: loanKey(),
      pool_id: poolId(),
      amount: 550_000n,
      principalPart: 500_000n,
      interestPart: 50_000n,
      fee: 10_000n,
    });

    const pool = await indexer.Pool.getOrThrow(poolId());
    expect(pool).toMatchObject({
      cash: 5_000_000n - PRINCIPAL + 2n * 540_000n,
      activeLoans: 0,
      outstandingPrincipal: 0n,
    });

    const snap = await indexer.PoolDailySnapshot.getOrThrow(
      `31337-${POOL}-${dayWib(T0)}`,
    );
    expect(snap).toMatchObject({
      pool_id: poolId(),
      dayWIB: dayWib(T0),
      cash: pool.cash,
      activeLoans: 0,
      outstanding: 0n,
      repaid: 1_100_000n,
    });
  });

  it("keeps one snapshot per WIB day with closing values and daily repayments", async () => {
    const indexer = await start();
    const next = T0 + DAY;
    await run(indexer, [
      submit({ block: 2 }),
      review({ block: 2 }),
      approve({ block: 2 }),
      ...disburse({ block: 3 }),
      ...repay(550_000n, 500_000n, 50_000n, 10_000n, 1, { block: 4, ts: next }),
    ]);

    const day0 = await indexer.PoolDailySnapshot.getOrThrow(
      `31337-${POOL}-${dayWib(T0)}`,
    );
    const day1 = await indexer.PoolDailySnapshot.getOrThrow(
      `31337-${POOL}-${dayWib(next)}`,
    );
    expect(day0).toMatchObject({
      cash: 4_000_000n,
      activeLoans: 1,
      outstanding: PRINCIPAL,
      repaid: 0n,
    });
    expect(day1).toMatchObject({
      cash: 4_540_000n,
      activeLoans: 1,
      outstanding: 500_000n,
      repaid: 550_000n,
    });
  });

  it("rolls the WIB day over at 17:00 UTC", async () => {
    const indexer = createTestIndexer();
    const before = 1_700_000_000 - (1_700_000_000 % DAY) + 16 * 3600 + 3599;
    await run(indexer, [
      poolCreated({ ts: before }),
      ...deposit(10n, { block: 2, ts: before + 1 }),
    ]);
    const days = (await indexer.PoolDailySnapshot.getAll()).map(
      (s) => s.dayWIB,
    );
    expect(new Set(days)).toEqual(
      new Set([dayWib(before), dayWib(before + 1)]),
    );
    expect(dayWib(before + 1)).toBe(dayWib(before) + 1);
  });

  it("covers reject, cancel and reverification without changing the contract status", async () => {
    const indexer = await start();
    await run(indexer, [
      submit({ block: 2 }),
      poolEvent(
        "LoanRejected",
        { loanId: LOAN, decisionCommitment: DECISION },
        { block: 2 },
      ),
    ]);
    expect(await indexer.Loan.getOrThrow(loanKey())).toMatchObject({
      status: "rejected",
      decisionCommitment: DECISION,
    });

    const other = bytes32(0x22);
    await run(indexer, [
      poolEvent(
        "LoanSubmitted",
        {
          loanId: other,
          applicationCommitment: APP,
          consentCommitment: CONSENT,
        },
        { block: 3 },
      ),
      poolEvent("ReviewStarted", { loanId: other }, { block: 3 }),
      poolEvent(
        "ReverificationRequested",
        { loanId: other, reasonCommitment: REASON },
        { block: 3 },
      ),
    ]);
    expect(
      await indexer.Loan.getOrThrow(loanKey(31337, POOL, other)),
    ).toMatchObject({
      status: "in_review",
      reverificationCommitment: REASON,
      reverificationCount: 1,
    });

    await run(indexer, [
      poolEvent(
        "LoanRejected",
        { loanId: other, decisionCommitment: DECISION },
        { block: 4 },
      ),
    ]);
    expect(
      (await indexer.Loan.getOrThrow(loanKey(31337, POOL, other))).status,
    ).toBe("rejected");

    const third = bytes32(0x23);
    await run(indexer, [
      poolEvent(
        "LoanSubmitted",
        {
          loanId: third,
          applicationCommitment: APP,
          consentCommitment: CONSENT,
        },
        { block: 5 },
      ),
      poolEvent("ReviewStarted", { loanId: third }, { block: 5 }),
      poolEvent(
        "LoanApproved",
        {
          loanId: third,
          principal: PRINCIPAL,
          termMonths: 6n,
          aprBps: 1800n,
          isOverride: false,
        },
        { block: 5 },
      ),
      poolEvent("LoanCancelled", { loanId: third }, { block: 5 }),
    ]);
    expect(
      await indexer.Loan.getOrThrow(loanKey(31337, POOL, third)),
    ).toMatchObject({
      status: "cancelled",
      isOverride: false,
      aprBps: 1800,
    });
    expect((await indexer.Pool.getOrThrow(poolId())).activeLoans).toBe(0);
  });

  it("terms confirmation leaves an approved loan approved", async () => {
    const indexer = await start();
    await run(indexer, [
      submit({ block: 2 }),
      review({ block: 2 }),
      approve({ block: 2 }),
      poolEvent(
        "TermsConfirmed",
        { loanId: LOAN, termsCommitment: TERMS },
        { block: 2 },
      ),
    ]);
    expect(await indexer.Loan.getOrThrow(loanKey())).toMatchObject({
      status: "approved",
      termsCommitment: TERMS,
    });
  });

  it("restructures a late loan without ending it", async () => {
    const indexer = await start();
    await run(indexer, [
      submit({ block: 2 }),
      review({ block: 2 }),
      approve({ block: 2 }),
      ...disburse({ block: 3 }),
      ...repay(275_000n, 250_000n, 25_000n, 5_000n, 1, { block: 4 }),
      poolEvent(
        "LoanRestructured",
        {
          loanId: LOAN,
          newMonths: 12n,
          scheduleDue: 825_000n,
          reasonCommitment: REASON,
        },
        { block: 5 },
      ),
    ]);
    expect(await indexer.Loan.getOrThrow(loanKey())).toMatchObject({
      status: "restructured",
      restructureCount: 1,
      scheduleMonths: 12,
      scheduleDue: 825_000n,
      totalDue: TOTAL_DUE,
      outstanding: 825_000n,
    });
    expect((await indexer.Pool.getOrThrow(poolId())).activeLoans).toBe(1);

    // A repayment on a restructured loan still counts as live and can settle it.
    await run(indexer, [
      ...repay(825_000n, 750_000n, 75_000n, 15_000n, 2, { block: 6 }),
      poolEvent("LoanFullyRepaid", { loanId: LOAN }, { block: 6 }),
    ]);
    expect((await indexer.Loan.getOrThrow(loanKey())).status).toBe("repaid");
    expect((await indexer.Pool.getOrThrow(poolId())).activeLoans).toBe(0);
  });

  it("handles default, partial write-down and a later payment", async () => {
    const indexer = await start();
    await run(indexer, [
      submit({ block: 2 }),
      review({ block: 2 }),
      approve({ block: 2 }),
      ...disburse({ block: 3 }),
      ...repay(275_000n, 250_000n, 25_000n, 5_000n, 1, { block: 4 }),
      poolEvent(
        "LoanDefaulted",
        { loanId: LOAN, daysPastDue: 91n },
        { block: 5 },
      ),
    ]);
    let loan = await indexer.Loan.getOrThrow(loanKey());
    let pool = await indexer.Pool.getOrThrow(poolId());
    expect(loan).toMatchObject({ status: "defaulted", daysPastDue: 91n });
    // A defaulted loan is no longer live, but its principal is still outstanding.
    expect(pool).toMatchObject({
      activeLoans: 0,
      outstandingPrincipal: 750_000n,
    });

    await run(indexer, [
      poolEvent(
        "LoanWrittenDown",
        { loanId: LOAN, amount: 300_000n, remainingPrincipal: 450_000n },
        { block: 6 },
      ),
    ]);
    loan = await indexer.Loan.getOrThrow(loanKey());
    pool = await indexer.Pool.getOrThrow(poolId());
    expect(loan).toMatchObject({
      status: "written_off",
      writtenDown: 300_000n,
      outstandingPrincipal: 450_000n,
    });
    expect(pool.outstandingPrincipal).toBe(450_000n);

    const cashBefore = pool.cash;
    await run(indexer, [...repay(100_000n, 100_000n, 0n, 0n, 2, { block: 7 })]);
    loan = await indexer.Loan.getOrThrow(loanKey());
    pool = await indexer.Pool.getOrThrow(poolId());
    expect(loan).toMatchObject({
      status: "written_off",
      totalPaid: 375_000n,
      outstanding: 725_000n,
      principalRepaid: 350_000n,
      outstandingPrincipal: 350_000n,
    });
    expect(pool).toMatchObject({
      activeLoans: 0,
      outstandingPrincipal: 350_000n,
      cash: cashBefore + 100_000n,
    });
    expect(await indexer.Payment.getAll()).toHaveLength(2);
  });

  it("counts several live loans in the pool", async () => {
    const indexer = await start();
    const second = bytes32(0x22);
    await run(indexer, [
      submit({ block: 2 }),
      review({ block: 2 }),
      approve({ block: 2 }),
      ...disburse({ block: 3 }),
      poolEvent(
        "LoanSubmitted",
        {
          loanId: second,
          applicationCommitment: APP,
          consentCommitment: CONSENT,
        },
        { block: 4 },
      ),
      poolEvent(
        "LoanApproved",
        {
          loanId: second,
          principal: 400_000n,
          termMonths: 6n,
          aprBps: 1800n,
          isOverride: false,
        },
        { block: 4 },
      ),
      poolEvent(
        "LoanDisbursed",
        {
          loanId: second,
          principal: 400_000n,
          totalDue: 430_000n,
          offRampRef: bytes32(0xb2),
        },
        { block: 5 },
      ),
    ]);
    expect(await indexer.Pool.getOrThrow(poolId())).toMatchObject({
      activeLoans: 2,
      outstandingPrincipal: 1_400_000n,
    });
  });
});
