import { z } from "zod";
import { isoDate, rupiah } from "../money";

/** No single transaction is above Rp1 triliun; larger values are data errors. */
export const MAX_TRANSACTION_AMOUNT = 1e12;

export const BankTransaction = z.object({
  date: isoDate,
  amount: rupiah.positive().max(MAX_TRANSACTION_AMOUNT),
  direction: z.enum(["in", "out"]),
  counterpartyName: z.string(),
  description: z.string(),
  balanceAfter: z.number().int().safe(),
});
export type BankTransaction = z.infer<typeof BankTransaction>;

export const BankStatement = z
  .object({
    accountHolderName: z.string(),
    accountFingerprint: z.string(),
    accountOpenedAt: isoDate.optional(),
    periodStart: isoDate,
    periodEnd: isoDate,
    openingBalance: z.number().int().safe(),
    transactions: z.array(BankTransaction),
  })
  .superRefine((st, ctx) => {
    // ISO dates compare correctly as plain strings.
    if (st.periodStart > st.periodEnd) {
      ctx.addIssue({
        code: "custom",
        path: ["periodStart"],
        message: "periodStart is after periodEnd",
      });
    }
    let previous = "";
    st.transactions.forEach((tx, i) => {
      if (tx.date < st.periodStart || tx.date > st.periodEnd) {
        ctx.addIssue({
          code: "custom",
          path: ["transactions", i, "date"],
          message: "transaction date is outside the statement period",
        });
      }
      if (tx.date < previous) {
        ctx.addIssue({
          code: "custom",
          path: ["transactions", i, "date"],
          message: "transactions are not in date order",
        });
      }
      previous = tx.date;
    });
  });
export type BankStatement = z.infer<typeof BankStatement>;

export const QrisSettlement = z.object({
  date: isoDate,
  grossAmount: rupiah,
  netAmount: rupiah,
  transactionCount: z.number().int().nonnegative(),
  uniquePayers: z.number().int().nonnegative().optional(),
});
export type QrisSettlement = z.infer<typeof QrisSettlement>;

export const QrisSettlements = z.object({
  merchantName: z.string(),
  settlements: z.array(QrisSettlement),
});
export type QrisSettlements = z.infer<typeof QrisSettlements>;

export const PayrollSlip = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
  netSalary: rupiah,
});
export type PayrollSlip = z.infer<typeof PayrollSlip>;

export const PayrollSlips = z.object({
  employerName: z.string(),
  slips: z.array(PayrollSlip),
});
export type PayrollSlips = z.infer<typeof PayrollSlips>;

export const ApplicantContext = z.object({
  ekycName: z.string(),
  applicationDate: isoDate,
  accountReusedByOtherApplicant: z.boolean(),
});
export type ApplicantContext = z.infer<typeof ApplicantContext>;
