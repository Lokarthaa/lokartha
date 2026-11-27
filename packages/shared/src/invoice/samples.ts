/**
 * Synthetic invoices for demo mode: the e-Faktur counterpart of the sample
 * bank statements. One passes; each of the others fails for one reason.
 */
import { addDaysIso } from "../lending";
import type { InvoiceEvidence } from "./evidence";

export const INVOICE_SAMPLES = [
  "faktur_lancar",
  "faktur_lunas",
  "faktur_pembeli_baru",
  "faktur_mepet",
  "faktur_kecil",
] as const;
export type InvoiceSampleId = (typeof INVOICE_SAMPLES)[number];

export const SAMPLE_BUYER = "PT Sinar Ritel Nusantara";

/** A number in the e-Faktur shape that differs per `serial`. */
function numberFor(serial: string): string {
  let hash = 7;
  for (const char of serial) {
    hash = (hash * 31 + char.charCodeAt(0)) % 100_000_000;
  }
  return `010.000-26.${String(hash).padStart(8, "0")}`;
}

/** One synthetic invoice from its facts; payments are spread over the last months. */
export function buildInvoice(input: {
  sellerName: string;
  buyerName: string;
  amount: number;
  /** Days from `today` until it is due. */
  termDays: number;
  paid: boolean;
  /** How often the buyer has paid this seller before, at most 3. */
  payments: number;
  /** ISO date the invoice is looked at. */
  today: string;
  /** Anything unique to the request, so two requests get two invoices. */
  serial: string;
}): InvoiceEvidence {
  const { today, amount } = input;
  const history = [
    { daysAgo: 72, percent: 18 },
    { daysAgo: 41, percent: 16 },
    { daysAgo: 12, percent: 14 },
  ];
  return {
    seller: { name: input.sellerName, npwp: "02.345.678.9-012.000" },
    buyer: { name: input.buyerName, npwp: "01.234.567.8-901.000" },
    number: numberFor(input.serial),
    issueDate: addDaysIso(today, -15),
    dueDate: addDaysIso(today, input.termDays),
    amount,
    status: input.paid ? "SUDAH_DIBAYAR" : "BELUM_DIBAYAR",
    buyerPayments: history.slice(0, input.payments).map((row) => ({
      date: addDaysIso(today, -row.daysAgo),
      amount: Math.round((amount * row.percent) / 100),
    })),
  };
}

export function sampleInvoice(input: {
  sample: InvoiceSampleId;
  sellerName: string;
  today: string;
  serial: string;
}): InvoiceEvidence {
  const { sample, ...rest } = input;
  return buildInvoice({
    ...rest,
    buyerName: SAMPLE_BUYER,
    amount: sample === "faktur_kecil" ? 30_000_000 : 80_000_000,
    termDays: sample === "faktur_mepet" ? 10 : 45,
    paid: sample === "faktur_lunas",
    payments: sample === "faktur_pembeli_baru" ? 0 : 3,
  });
}
