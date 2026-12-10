import { indexer } from "envio";
import {
  getLoan,
  getPool,
  getWithdrawal,
  LIVE_STATUSES,
  logId,
  lower,
  savePool,
  withdrawalId,
} from "../lib/state.ts";

// Loan statuses follow the contract's LoanStatus. ReverificationRequested and
// TermsConfirmed do not change it on-chain, so they only fill fields.

indexer.onEvent(
  { contract: "KoperasiPool", event: "Funded" },
  async ({ event, context }) => {
    const pool = await getPool(
      context,
      event.chainId,
      event.srcAddress,
      event.block,
    );
    // Cash itself follows the token's Transfer events.
    await savePool(
      context,
      { ...pool, totalFunded: pool.totalFunded + event.params.amount },
      event.block.timestamp,
    );
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "PoolPaused" },
  async ({ event, context }) => {
    const pool = await getPool(
      context,
      event.chainId,
      event.srcAddress,
      event.block,
    );
    context.Pool.set({ ...pool, paused: true });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "PoolUnpaused" },
  async ({ event, context }) => {
    const pool = await getPool(
      context,
      event.chainId,
      event.srcAddress,
      event.block,
    );
    context.Pool.set({ ...pool, paused: false });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanSubmitted" },
  async ({ event, context }) => {
    const { chainId, srcAddress, block } = event;
    const loan = await getLoan(
      context,
      chainId,
      srcAddress,
      event.params.loanId,
      block.timestamp,
    );
    // Make sure the pool row exists even when PoolCreated comes later.
    await getPool(context, chainId, srcAddress, block);
    context.Loan.set({
      ...loan,
      status: "submitted",
      applicationCommitment: event.params.applicationCommitment,
      consentCommitment: event.params.consentCommitment,
      submittedAt: BigInt(block.timestamp),
      updatedAt: BigInt(block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "ReviewStarted" },
  async ({ event, context }) => {
    const loan = await getLoan(
      context,
      event.chainId,
      event.srcAddress,
      event.params.loanId,
      event.block.timestamp,
    );
    context.Loan.set({
      ...loan,
      status: "in_review",
      updatedAt: BigInt(event.block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanApproved" },
  async ({ event, context }) => {
    const { params, block } = event;
    const loan = await getLoan(
      context,
      event.chainId,
      event.srcAddress,
      params.loanId,
      block.timestamp,
    );
    context.Loan.set({
      ...loan,
      status: "approved",
      principal: params.principal,
      termMonths: Number(params.termMonths),
      aprBps: Number(params.aprBps),
      isOverride: params.isOverride,
      approvedAt: BigInt(block.timestamp),
      updatedAt: BigInt(block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanRejected" },
  async ({ event, context }) => {
    const loan = await getLoan(
      context,
      event.chainId,
      event.srcAddress,
      event.params.loanId,
      event.block.timestamp,
    );
    context.Loan.set({
      ...loan,
      status: "rejected",
      decisionCommitment: event.params.decisionCommitment,
      updatedAt: BigInt(event.block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "ReverificationRequested" },
  async ({ event, context }) => {
    const loan = await getLoan(
      context,
      event.chainId,
      event.srcAddress,
      event.params.loanId,
      event.block.timestamp,
    );
    context.Loan.set({
      ...loan,
      reverificationCommitment: event.params.reasonCommitment,
      reverificationCount: loan.reverificationCount + 1,
      updatedAt: BigInt(event.block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "TermsConfirmed" },
  async ({ event, context }) => {
    const loan = await getLoan(
      context,
      event.chainId,
      event.srcAddress,
      event.params.loanId,
      event.block.timestamp,
    );
    context.Loan.set({
      ...loan,
      termsCommitment: event.params.termsCommitment,
      updatedAt: BigInt(event.block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanCancelled" },
  async ({ event, context }) => {
    const loan = await getLoan(
      context,
      event.chainId,
      event.srcAddress,
      event.params.loanId,
      event.block.timestamp,
    );
    context.Loan.set({
      ...loan,
      status: "cancelled",
      updatedAt: BigInt(event.block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanDisbursed" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const loan = await getLoan(
      context,
      chainId,
      srcAddress,
      params.loanId,
      block.timestamp,
    );
    const pool = await getPool(context, chainId, srcAddress, block);
    context.Loan.set({
      ...loan,
      status: "active",
      principal: params.principal,
      totalDue: params.totalDue,
      outstanding: params.totalDue - loan.totalPaid,
      outstandingPrincipal:
        params.principal - loan.principalRepaid - loan.writtenDown,
      scheduleMonths: loan.termMonths,
      scheduleDue: params.totalDue,
      offRampRef: params.offRampRef,
      disbursedAt: BigInt(block.timestamp),
      updatedAt: BigInt(block.timestamp),
    });
    // The contract adds the principal to its outstanding principal here.
    await savePool(
      context,
      {
        ...pool,
        activeLoans: pool.activeLoans + 1,
        outstandingPrincipal: pool.outstandingPrincipal + params.principal,
      },
      block.timestamp,
    );
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanRepaid" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const loan = await getLoan(
      context,
      chainId,
      srcAddress,
      params.loanId,
      block.timestamp,
    );
    const pool = await getPool(context, chainId, srcAddress, block);

    const totalPaid = loan.totalPaid + params.amount;
    const principalRepaid = loan.principalRepaid + params.principalPart;
    context.Loan.set({
      ...loan,
      totalPaid,
      outstanding: loan.totalDue - totalPaid,
      principalRepaid,
      outstandingPrincipal: loan.principal - principalRepaid - loan.writtenDown,
      updatedAt: BigInt(block.timestamp),
    });
    context.Payment.set({
      id: logId(chainId, block.number, event.logIndex),
      chainId,
      loan_id: loan.id,
      pool_id: pool.id,
      amount: params.amount,
      principalPart: params.principalPart,
      interestPart: params.interestPart,
      fee: params.fee,
      paymentRef: params.paymentRef,
      blockNumber: BigInt(block.number),
      timestamp: BigInt(block.timestamp),
    });
    await savePool(
      context,
      {
        ...pool,
        outstandingPrincipal: pool.outstandingPrincipal - params.principalPart,
      },
      block.timestamp,
      params.amount,
    );
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanFullyRepaid" },
  async ({ event, context }) => {
    const { chainId, srcAddress, block } = event;
    const loan = await getLoan(
      context,
      chainId,
      srcAddress,
      event.params.loanId,
      block.timestamp,
    );
    const pool = await getPool(context, chainId, srcAddress, block);
    context.Loan.set({
      ...loan,
      status: "repaid",
      updatedAt: BigInt(block.timestamp),
    });
    // Only a live loan can settle, so it leaves the active count here.
    if (LIVE_STATUSES.has(loan.status)) {
      await savePool(
        context,
        { ...pool, activeLoans: pool.activeLoans - 1 },
        block.timestamp,
      );
    }
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanRestructured" },
  async ({ event, context }) => {
    const { params, block } = event;
    const loan = await getLoan(
      context,
      event.chainId,
      event.srcAddress,
      params.loanId,
      block.timestamp,
    );
    context.Loan.set({
      ...loan,
      status: "restructured",
      restructureCount: loan.restructureCount + 1,
      scheduleMonths: Number(params.newMonths),
      scheduleDue: params.scheduleDue,
      updatedAt: BigInt(block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanDefaulted" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const loan = await getLoan(
      context,
      chainId,
      srcAddress,
      params.loanId,
      block.timestamp,
    );
    const pool = await getPool(context, chainId, srcAddress, block);
    context.Loan.set({
      ...loan,
      status: "defaulted",
      daysPastDue: params.daysPastDue,
      updatedAt: BigInt(block.timestamp),
    });
    // A defaulted loan is no longer live; its principal stays outstanding
    // until it is written down or repaid.
    if (LIVE_STATUSES.has(loan.status)) {
      await savePool(
        context,
        { ...pool, activeLoans: pool.activeLoans - 1 },
        block.timestamp,
      );
    }
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "LoanWrittenDown" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const loan = await getLoan(
      context,
      chainId,
      srcAddress,
      params.loanId,
      block.timestamp,
    );
    const pool = await getPool(context, chainId, srcAddress, block);
    const writtenDown = loan.writtenDown + params.amount;
    context.Loan.set({
      ...loan,
      status: "written_off",
      writtenDown,
      outstandingPrincipal: loan.principal - loan.principalRepaid - writtenDown,
      updatedAt: BigInt(block.timestamp),
    });
    await savePool(
      context,
      {
        ...pool,
        outstandingPrincipal: pool.outstandingPrincipal - params.amount,
      },
      block.timestamp,
    );
  },
);

// Withdrawals are emitted by the pool. Cash only moves with the Transfer on
// execution, so the amounts here only maintain `pendingWithdrawals`.
indexer.onEvent(
  { contract: "KoperasiPool", event: "WithdrawalRequested" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const pool = await getPool(context, chainId, srcAddress, block);
    context.Withdrawal.set({
      id: withdrawalId(chainId, srcAddress, params.requestId),
      chainId,
      pool_id: pool.id,
      requestId: params.requestId,
      status: "requested",
      amount: params.amount,
      accountRef: params.accountRef,
      executableAt: params.executableAt,
      // The contract fixes the off-ramp registered at request time.
      offRamp: pool.offRamp,
      cancelledBy: undefined,
      requestedAt: BigInt(block.timestamp),
      updatedAt: BigInt(block.timestamp),
    });
    await savePool(
      context,
      { ...pool, pendingWithdrawals: pool.pendingWithdrawals + params.amount },
      block.timestamp,
    );
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "WithdrawalExecuted" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const pool = await getPool(context, chainId, srcAddress, block);
    const withdrawal = await getWithdrawal(
      context,
      chainId,
      srcAddress,
      params.requestId,
      block.timestamp,
    );
    context.Withdrawal.set({
      ...withdrawal,
      status: "executed",
      amount: params.amount,
      offRamp: lower(params.offRamp),
      updatedAt: BigInt(block.timestamp),
    });
    await savePool(
      context,
      { ...pool, pendingWithdrawals: pool.pendingWithdrawals - params.amount },
      block.timestamp,
    );
  },
);

indexer.onEvent(
  { contract: "KoperasiPool", event: "WithdrawalCancelled" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const pool = await getPool(context, chainId, srcAddress, block);
    const withdrawal = await getWithdrawal(
      context,
      chainId,
      srcAddress,
      params.requestId,
      block.timestamp,
    );
    context.Withdrawal.set({
      ...withdrawal,
      status: "cancelled",
      cancelledBy: lower(params.signer),
      updatedAt: BigInt(block.timestamp),
    });
    await savePool(
      context,
      {
        ...pool,
        pendingWithdrawals: pool.pendingWithdrawals - withdrawal.amount,
      },
      block.timestamp,
    );
  },
);
