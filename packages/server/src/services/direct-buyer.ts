/**
 * The buyer's side of an invoice (PRD §6.2): the seller sends them a link, they
 * sign in and confirm they owe it, and later pay it to a virtual account made
 * for that invoice.
 */
import { randomUUID, timingSafeEqual } from "node:crypto";
import type { VirtualAccountBank } from "@lokartha/shared";
import { and, desc, eq, like } from "drizzle-orm";
import type { ApiConfig } from "../config";
import { hmacHex } from "../crypto";
import type { Db } from "../db/client";
import { directInvoices, directLoans, walletTransfers } from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { audit } from "./audit";
import { directChainOf, mirrorOpened } from "./direct-chain";
import { INVOICE_CLOSES_DAYS, loanOwed, settleTopup } from "./direct-loans";
import { refreshPendingTransfers, simulateTopup, startTopup } from "./wallet";

type BuyerDeps = { db: Db; config: ApiConfig; nowMs: number };

const tokenFor = (config: ApiConfig, loanId: string): string =>
  hmacHex(config.fingerprintKey, `buyer-link:${loanId}`);

const daysUntil = (date: string, nowMs: number): number =>
  Math.round((Date.parse(`${date}T00:00:00Z`) - nowMs) / 86_400_000 + 0.5);

async function invoiceLoan(db: Db, loanId: string) {
  const [row] = await db
    .select({ loan: directLoans, invoice: directInvoices })
    .from(directInvoices)
    .innerJoin(directLoans, eq(directLoans.id, directInvoices.loanId))
    .where(eq(directInvoices.loanId, loanId));
  return row;
}

/** The invoice behind a link that is genuine and was sent for confirmation. */
async function linked(
  deps: BuyerDeps,
  input: { loanId: string; token: string },
) {
  const expected = Buffer.from(tokenFor(deps.config, input.loanId));
  const given = Buffer.from(input.token);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    throw new NotFound();
  }
  const row = await invoiceLoan(deps.db, input.loanId);
  if (!row || row.loan.acceptedAt === null) throw new NotFound();
  return row;
}

/** The path the seller sends to the buyer. Owner only. */
export async function buyerLink(
  deps: BuyerDeps,
  input: { loanId: string; userId: string },
): Promise<{ path: string }> {
  const row = await invoiceLoan(deps.db, input.loanId);
  if (
    !row ||
    row.loan.borrowerUserId !== input.userId ||
    row.loan.acceptedAt === null
  ) {
    throw new NotFound();
  }
  const query = new URLSearchParams({
    loan: input.loanId,
    kode: tokenFor(deps.config, input.loanId),
  });
  return { path: `/confirm?${query}` };
}

/** The newest virtual account still waiting for this invoice's payment. */
async function openAccount(db: Db, loanId: string) {
  const [row] = await db
    .select()
    .from(walletTransfers)
    .where(
      and(
        like(walletTransfers.referenceId, `wt-repay-${loanId}-%`),
        like(walletTransfers.bank, "VA:%"),
        eq(walletTransfers.status, "pending"),
      ),
    )
    .orderBy(desc(walletTransfers.createdAt))
    .limit(1);
  return row;
}

export async function buyerInvoice(
  deps: BuyerDeps,
  input: { loanId: string; token: string; userId: string },
) {
  let row = await linked(deps, input);
  // The buyer may be the only one watching: look the payment up for the seller.
  if (row.loan.status === "active" || row.loan.status === "defaulted") {
    await refreshPendingTransfers(deps.db, deps.config, {
      userId: row.loan.borrowerUserId,
      nowMs: deps.nowMs,
      settleTopup,
    });
    row = await linked(deps, input);
  }
  const { loan, invoice } = row;
  const mine = invoice.buyerUserId === input.userId;
  const status =
    loan.rejectReason === "BUYER_DENIED"
      ? ("denied" as const)
      : invoice.buyerUserId !== null
        ? loan.status === "cancelled"
          ? ("closed" as const)
          : ("confirmed" as const)
        : loan.status === "verifying" &&
            daysUntil(invoice.dueDate, deps.nowMs) >= INVOICE_CLOSES_DAYS
          ? ("waiting" as const)
          : ("closed" as const);
  const owed = await loanOwed(deps.db, loan, deps.nowMs);
  const account = mine ? await openAccount(deps.db, loan.id) : undefined;
  return {
    status,
    mine,
    sellerName: loan.businessName,
    buyerName: invoice.buyerName,
    invoiceAmount: invoice.amount,
    issueDate: invoice.issueDate,
    dueDate: invoice.dueDate,
    /** What the financing still takes out of the buyer's payment. */
    owed,
    paying: loan.status === "active" || loan.status === "defaulted",
    paid: loan.status === "repaid",
    account: account
      ? {
          id: account.id,
          bank: (account.bank as string).slice(3),
          accountNumber: account.qrString as string,
          amount: account.amount,
        }
      : null,
    demo: deps.config.demoTools,
  };
}

export async function answerInvoice(
  deps: BuyerDeps,
  input: { loanId: string; token: string; userId: string; agree: boolean },
) {
  await linked(deps, input);
  await deps.db.transaction(async (tx) => {
    const [loan] = await tx
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, input.loanId))
      .for("update");
    if (!loan) throw new NotFound();
    if (loan.borrowerUserId === input.userId) {
      throw new ApiError(409, "OWN_LOAN");
    }
    const [invoice] = await tx
      .select()
      .from(directInvoices)
      .where(eq(directInvoices.loanId, loan.id));
    if (
      !invoice ||
      loan.status !== "verifying" ||
      daysUntil(invoice.dueDate, deps.nowMs) < INVOICE_CLOSES_DAYS
    ) {
      throw new ApiError(409, "LOAN_NOT_OPEN");
    }
    await tx
      .update(directInvoices)
      .set({ buyerUserId: input.userId })
      .where(eq(directInvoices.loanId, loan.id));
    const [listed] = await tx
      .update(directLoans)
      .set(
        input.agree
          ? { status: "open", listedAt: new Date(deps.nowMs) }
          : {
              status: "rejected",
              rejectReason: "BUYER_DENIED",
              closedAt: new Date(deps.nowMs),
            },
      )
      .where(eq(directLoans.id, loan.id))
      .returning();
    // Listed: put it on InvoiceBook too (stage 3). It never fails the answer.
    if (input.agree && listed) {
      await mirrorOpened(
        tx,
        directChainOf(deps.config),
        listed,
        deps.nowMs,
        invoice,
      );
    }
    await audit(tx, {
      actorUserId: input.userId,
      action: input.agree
        ? "direct_loan.buyer_confirmed"
        : "direct_loan.buyer_denied",
      objectType: "direct_loan",
      objectId: loan.id,
    });
  });
  return buyerInvoice(deps, input);
}

/** The one who confirmed gets a virtual account for the whole invoice. */
export async function payInvoice(
  deps: BuyerDeps,
  input: {
    loanId: string;
    token: string;
    userId: string;
    bank: VirtualAccountBank;
  },
) {
  const { loan, invoice } = await linked(deps, input);
  if (invoice.buyerUserId !== input.userId) throw new NotFound();
  if (loan.status !== "active" && loan.status !== "defaulted") {
    throw new ApiError(409, "LOAN_NOT_ACTIVE");
  }
  const open = await openAccount(deps.db, loan.id);
  if (open) {
    return {
      id: open.id,
      bank: (open.bank as string).slice(3),
      accountNumber: open.qrString as string,
      amount: open.amount,
    };
  }
  // It lands in the seller's saldo, which pays the loan; the rest stays theirs.
  const made = await startTopup(deps.db, deps.config, {
    userId: loan.borrowerUserId,
    amount: invoice.amount,
    bank: input.bank,
    referenceId: `wt-repay-${loan.id}-${randomUUID()}`,
    description: "Pembayaran faktur",
  });
  return {
    id: made.id,
    bank: input.bank,
    accountNumber: made.accountNumber as string,
    amount: made.amount,
  };
}

/** Test mode: pays the open virtual account as the buyer's bank would. */
export async function simulateInvoicePayment(
  deps: BuyerDeps,
  input: { loanId: string; token: string; userId: string },
): Promise<void> {
  const { loan, invoice } = await linked(deps, input);
  if (invoice.buyerUserId !== input.userId) throw new NotFound();
  const open = await openAccount(deps.db, loan.id);
  if (!open) throw new NotFound();
  await simulateTopup(deps.db, deps.config, {
    userId: loan.borrowerUserId,
    transferId: open.id,
  });
}
