import type { BookLoan } from "envio";
import { indexer } from "envio";
import { type Context, logId, lower } from "../lib/state.ts";

// Level 1 lending: DirectLoanBook (cash-flow loans) and InvoiceBook (invoice
// advances). Both books share most events, so one set of helpers serves both.

type Book = "direct" | "invoice";

// A direct loan's term is whole months of 30 days, as in the contract.
const DAYS_PER_MONTH = 30;

export const bookLoanId = (
  chainId: number,
  book: string,
  loanId: string,
): string => `${chainId}-${lower(book)}-${loanId}`;

interface Base {
  chainId: number;
  srcAddress: string;
  logIndex: number;
  block: { number: number; timestamp: number };
}

async function record(
  context: Context,
  event: Base,
  book: Book,
  loanId: string,
  kind: string,
  extra: { account?: string; amount?: bigint; tokenId?: bigint } = {},
): Promise<void> {
  context.BookEvent.set({
    id: logId(event.chainId, event.block.number, event.logIndex),
    chainId: event.chainId,
    book,
    loan_id: loanId,
    kind,
    account: extra.account === undefined ? undefined : lower(extra.account),
    amount: extra.amount,
    tokenId: extra.tokenId,
    blockNumber: BigInt(event.block.number),
    timestamp: BigInt(event.block.timestamp),
  });
}

/** Applies `change` to a loan the book created; events for unknown ids are kept as history only. */
async function update(
  context: Context,
  event: Base,
  id: string,
  change: (loan: BookLoan) => Partial<BookLoan>,
): Promise<void> {
  const key = bookLoanId(event.chainId, event.srcAddress, id);
  const loan = await context.BookLoan.get(key);
  if (!loan) return;
  context.BookLoan.set({
    ...loan,
    ...change(loan),
    updatedAt: BigInt(event.block.timestamp),
  });
}

function created(
  event: Base,
  book: Book,
  p: {
    id: string;
    borrower: string;
    principal: bigint;
    /** Undefined for a direct loan until its first funding sets the rate. */
    totalDue?: bigint;
    aprBps?: bigint | number;
    termDays: number;
    fundingEnds: bigint;
  },
): BookLoan {
  return {
    id: bookLoanId(event.chainId, event.srcAddress, p.id),
    chainId: event.chainId,
    book,
    bookAddress: lower(event.srcAddress),
    loanId: p.id,
    borrower: lower(p.borrower),
    status: "open",
    principal: p.principal,
    totalDue: p.totalDue,
    aprBps: p.aprBps === undefined ? undefined : Number(p.aprBps),
    rateSetBy: undefined,
    termDays: p.termDays,
    fundingEnds: p.fundingEnds,
    funded: 0n,
    repaid: 0n,
    lenderCount: 0,
    dueAt: undefined,
    createdAtBlock: BigInt(event.block.number),
    createdAtTimestamp: BigInt(event.block.timestamp),
    updatedAt: BigInt(event.block.timestamp),
  };
}

const key = (event: Base, id: string) =>
  bookLoanId(event.chainId, event.srcAddress, id);

// ------------------------------------------------------------ DirectLoanBook

indexer.onEvent(
  { contract: "DirectLoanBook", event: "LoanCreated" },
  async ({ event, context }) => {
    const p = event.params;
    context.BookLoan.set(
      created(event, "direct", {
        id: p.id,
        borrower: p.borrower,
        principal: p.principal,
        termDays: Number(p.termMonths) * DAYS_PER_MONTH,
        fundingEnds: p.fundingEnds,
      }),
    );
    await record(context, event, "direct", key(event, p.id), "created", {
      account: p.borrower,
      amount: p.principal,
    });
  },
);

// The first lender's funding sets the rate and, with it, what the borrower
// owes. The contract emits this just before that Funded and never again.
indexer.onEvent(
  { contract: "DirectLoanBook", event: "RateSet" },
  async ({ event, context }) => {
    const p = event.params;
    await update(context, event, p.id, (loan) =>
      loan.aprBps === undefined
        ? {
            aprBps: Number(p.aprBps),
            totalDue: p.totalDue,
            rateSetBy: lower(p.lender),
          }
        : {},
    );
    await record(context, event, "direct", key(event, p.id), "rate", {
      account: p.lender,
      amount: p.totalDue,
    });
  },
);

indexer.onEvent(
  { contract: "DirectLoanBook", event: "Funded" },
  async ({ event, context }) => {
    const p = event.params;
    await update(context, event, p.id, (loan) => ({
      funded: p.funded,
      lenderCount: loan.lenderCount + 1,
    }));
    await record(context, event, "direct", key(event, p.id), "funded", {
      account: p.lender,
      amount: p.amount,
    });
  },
);

indexer.onEvent(
  { contract: "DirectLoanBook", event: "Activated" },
  async ({ event, context }) => {
    const p = event.params;
    await update(context, event, p.id, () => ({ status: "active" }));
    await record(context, event, "direct", key(event, p.id), "activated", {
      account: p.borrower,
      amount: p.principal,
    });
  },
);

indexer.onEvent(
  { contract: "DirectLoanBook", event: "Repaid" },
  async ({ event, context }) => {
    const p = event.params;
    await update(context, event, p.id, () => ({ repaid: p.repaid }));
    await record(context, event, "direct", key(event, p.id), "repaid", {
      account: p.payer,
      amount: p.amount,
    });
  },
);

indexer.onEvent(
  { contract: "DirectLoanBook", event: "Closed" },
  async ({ event, context }) => {
    const id = event.params.id;
    await update(context, event, id, () => ({ status: "closed" }));
    await record(context, event, "direct", key(event, id), "closed");
  },
);

indexer.onEvent(
  { contract: "DirectLoanBook", event: "Defaulted" },
  async ({ event, context }) => {
    const p = event.params;
    await update(context, event, p.id, () => ({
      status: "defaulted",
      repaid: p.repaid,
    }));
    await record(context, event, "direct", key(event, p.id), "defaulted", {
      amount: p.totalDue - p.repaid,
    });
  },
);

indexer.onEvent(
  { contract: "DirectLoanBook", event: "Cancelled" },
  async ({ event, context }) => {
    const id = event.params.id;
    await update(context, event, id, () => ({ status: "cancelled" }));
    await record(context, event, "direct", key(event, id), "cancelled");
  },
);

indexer.onEvent(
  { contract: "DirectLoanBook", event: "Refunded" },
  async ({ event, context }) => {
    const p = event.params;
    await record(context, event, "direct", key(event, p.id), "refunded", {
      account: p.lender,
      amount: p.amount,
    });
  },
);

indexer.onEvent(
  { contract: "DirectLoanBook", event: "Claimed" },
  async ({ event, context }) => {
    const p = event.params;
    await record(context, event, "direct", key(event, p.id), "claimed", {
      account: p.lender,
      amount: p.amount,
    });
  },
);

indexer.onEvent(
  { contract: "DirectLoanBook", event: "PlatformClaimed" },
  async ({ event, context }) => {
    const p = event.params;
    await record(context, event, "direct", key(event, p.id), "platform", {
      account: p.to,
      amount: p.amount,
    });
  },
);

// --------------------------------------------------------------- InvoiceBook

const positionId = (event: Base, tokenId: bigint) =>
  `${event.chainId}-${lower(event.srcAddress)}-${tokenId}`;

indexer.onEvent(
  { contract: "InvoiceBook", event: "InvoiceCreated" },
  async ({ event, context }) => {
    const p = event.params;
    context.BookLoan.set(
      created(event, "invoice", {
        id: p.id,
        borrower: p.borrower,
        principal: p.advance,
        totalDue: p.totalDue,
        aprBps: p.aprBps,
        termDays: Number(p.termDays),
        fundingEnds: p.fundingEnds,
      }),
    );
    await record(context, event, "invoice", key(event, p.id), "created", {
      account: p.borrower,
      amount: p.advance,
    });
  },
);

indexer.onEvent(
  { contract: "InvoiceBook", event: "Funded" },
  async ({ event, context }) => {
    const p = event.params;
    await update(context, event, p.id, (loan) => ({
      funded: p.funded,
      lenderCount: loan.lenderCount + 1,
    }));
    context.BookPosition.set({
      id: positionId(event, p.tokenId),
      chainId: event.chainId,
      loan_id: key(event, p.id),
      holder: lower(p.lender),
      amount: p.amount,
    });
    await record(context, event, "invoice", key(event, p.id), "funded", {
      account: p.lender,
      amount: p.amount,
      tokenId: p.tokenId,
    });
  },
);

indexer.onEvent(
  { contract: "InvoiceBook", event: "Activated" },
  async ({ event, context }) => {
    const p = event.params;
    await update(context, event, p.id, () => ({
      status: "active",
      dueAt: p.dueAt,
    }));
    await record(context, event, "invoice", key(event, p.id), "activated", {
      account: p.borrower,
      amount: p.advance,
    });
  },
);

indexer.onEvent(
  { contract: "InvoiceBook", event: "Repaid" },
  async ({ event, context }) => {
    const p = event.params;
    await update(context, event, p.id, () => ({ repaid: p.repaid }));
    await record(context, event, "invoice", key(event, p.id), "repaid", {
      account: p.payer,
      amount: p.amount,
    });
  },
);

indexer.onEvent(
  { contract: "InvoiceBook", event: "Closed" },
  async ({ event, context }) => {
    const id = event.params.id;
    await update(context, event, id, () => ({ status: "closed" }));
    await record(context, event, "invoice", key(event, id), "closed");
  },
);

indexer.onEvent(
  { contract: "InvoiceBook", event: "Defaulted" },
  async ({ event, context }) => {
    const p = event.params;
    await update(context, event, p.id, () => ({
      status: "defaulted",
      repaid: p.repaid,
    }));
    await record(context, event, "invoice", key(event, p.id), "defaulted", {
      amount: p.totalDue - p.repaid,
    });
  },
);

indexer.onEvent(
  { contract: "InvoiceBook", event: "Cancelled" },
  async ({ event, context }) => {
    const id = event.params.id;
    await update(context, event, id, () => ({ status: "cancelled" }));
    await record(context, event, "invoice", key(event, id), "cancelled");
  },
);

indexer.onEvent(
  { contract: "InvoiceBook", event: "Expired" },
  async ({ event, context }) => {
    const id = event.params.id;
    await update(context, event, id, () => ({ status: "expired" }));
    await record(context, event, "invoice", key(event, id), "expired");
  },
);

indexer.onEvent(
  { contract: "InvoiceBook", event: "Refunded" },
  async ({ event, context }) => {
    const p = event.params;
    await record(context, event, "invoice", key(event, p.id), "refunded", {
      account: p.holder,
      amount: p.amount,
      tokenId: p.tokenId,
    });
  },
);

indexer.onEvent(
  { contract: "InvoiceBook", event: "Claimed" },
  async ({ event, context }) => {
    const p = event.params;
    const position = await context.BookPosition.get(
      positionId(event, p.tokenId),
    );
    await record(
      context,
      event,
      "invoice",
      position?.loan_id ?? "",
      "claimed",
      { account: p.holder, amount: p.amount, tokenId: p.tokenId },
    );
  },
);

indexer.onEvent(
  { contract: "InvoiceBook", event: "PlatformClaimed" },
  async ({ event, context }) => {
    const p = event.params;
    await record(context, event, "invoice", key(event, p.id), "platform", {
      account: p.to,
      amount: p.amount,
    });
  },
);
