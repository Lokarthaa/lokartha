import { and, count, eq, isNotNull, sql, sum } from "drizzle-orm";
import type { Db } from "../db/client";
import {
  koperasi,
  koperasiCapital,
  loanInstallments,
  loanPayments,
  loans,
} from "../db/schema";

/** What the database holds for one koperasi, in rupiah. Totals only, never a row per loan. */
export interface PoolBook {
  /** The koperasi's capital ledger: the cash it should hold. The Senior Pool is shared and not in it. */
  cash: number;
  /** Principal still unpaid on running loans, both tranches. */
  outstandingPrincipal: number;
  disbursedPrincipal: number;
  repaidAmount: number;
  loans: {
    awaitingFunding: number;
    active: number;
    repaid: number;
    defaulted: number;
  };
}

const LOAN_COUNT: Record<string, keyof PoolBook["loans"]> = {
  awaiting_funding: "awaitingFunding",
  active: "active",
  repaid: "repaid",
  defaulted: "defaulted",
};

const emptyBook = (): PoolBook => ({
  cash: 0,
  outstandingPrincipal: 0,
  disbursedPrincipal: 0,
  repaidAmount: 0,
  loans: { awaitingFunding: 0, active: 0, repaid: 0, defaulted: 0 },
});

/** The book of every koperasi, by koperasi id, read from one view of the database. */
export function poolBooks(db: Db): Promise<Map<string, PoolBook>> {
  return db.transaction(
    async (tx) => {
      const books = new Map<string, PoolBook>(
        (await tx.select({ id: koperasi.id }).from(koperasi)).map((row) => [
          row.id,
          emptyBook(),
        ]),
      );
      const each = <R extends { id: string }>(
        rows: R[],
        apply: (book: PoolBook, row: R) => void,
      ) => {
        for (const row of rows) {
          const book = books.get(row.id);
          if (book) apply(book, row);
        }
      };

      each(
        await tx
          .select({
            id: koperasiCapital.koperasiId,
            total: sum(koperasiCapital.amount),
          })
          .from(koperasiCapital)
          .groupBy(koperasiCapital.koperasiId),
        (book, row) => {
          book.cash = Number(row.total ?? 0);
        },
      );
      each(
        await tx
          .select({
            id: loans.koperasiId,
            status: loans.status,
            total: count(),
          })
          .from(loans)
          .groupBy(loans.koperasiId, loans.status),
        (book, row) => {
          const key = LOAN_COUNT[row.status];
          if (key) book.loans[key] = row.total;
        },
      );
      each(
        await tx
          .select({ id: loans.koperasiId, total: sum(loans.principal) })
          .from(loans)
          .where(isNotNull(loans.disbursedAt))
          .groupBy(loans.koperasiId),
        (book, row) => {
          book.disbursedPrincipal = Number(row.total ?? 0);
        },
      );
      each(
        await tx
          .select({ id: loans.koperasiId, total: sum(loanPayments.amount) })
          .from(loanPayments)
          .innerJoin(loans, eq(loans.id, loanPayments.loanId))
          .groupBy(loans.koperasiId),
        (book, row) => {
          book.repaidAmount = Number(row.total ?? 0);
        },
      );
      each(
        await tx
          .select({
            id: loans.koperasiId,
            // A payment covers an installment's interest before its principal.
            total: sum(
              sql<number>`${loanInstallments.principal} - greatest(0, ${loanInstallments.paid} - ${loanInstallments.interest})`,
            ),
          })
          .from(loanInstallments)
          .innerJoin(loans, eq(loans.id, loanInstallments.loanId))
          .where(
            and(eq(loans.status, "active"), eq(loanInstallments.status, "due")),
          )
          .groupBy(loans.koperasiId),
        (book, row) => {
          book.outstandingPrincipal = Number(row.total ?? 0);
        },
      );
      return books;
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
