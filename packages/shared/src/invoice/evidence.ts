import { z } from "zod";

const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const Rupiah = z.number().int().nonnegative().max(1_000_000_000_000);
const Party = z.object({
  name: z.string().min(1).max(120),
  npwp: z.string().min(1).max(40),
});

/**
 * What a proof of one e-Faktur carries (PRD §6.2): the invoice from the tax
 * portal, and what its buyer has paid the seller before, from the bank.
 */
export const InvoiceEvidence = z.object({
  seller: Party,
  buyer: Party,
  number: z.string().min(1).max(40),
  issueDate: IsoDate,
  dueDate: IsoDate,
  amount: Rupiah.positive(),
  status: z.enum(["BELUM_DIBAYAR", "SUDAH_DIBAYAR"]),
  buyerPayments: z.array(z.object({ date: IsoDate, amount: Rupiah })).max(200),
});
export type InvoiceEvidence = z.infer<typeof InvoiceEvidence>;
