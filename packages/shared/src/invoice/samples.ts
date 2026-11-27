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

export function sampleInvoice(input: {
  sample: InvoiceSampleId;
  sellerName: string;
  /** ISO date the invoice is looked at. */
  today: string;
  /** Anything unique to the request, so two requests get two invoices. */
  serial: string;
}): InvoiceEvidence {
  const { sample, today } = input;
  const amount = sample === "faktur_kecil" ? 30_000_000 : 80_000_000;
  const share = (percent: number) => Math.round((amount * percent) / 100);
  return {
    seller: { name: input.sellerName, npwp: "02.345.678.9-012.000" },
    buyer: { name: SAMPLE_BUYER, npwp: "01.234.567.8-901.000" },
    number: numberFor(input.serial),
    issueDate: addDaysIso(today, -15),
    dueDate: addDaysIso(today, sample === "faktur_mepet" ? 10 : 45),
    amount,
    status: sample === "faktur_lunas" ? "SUDAH_DIBAYAR" : "BELUM_DIBAYAR",
    buyerPayments:
      sample === "faktur_pembeli_baru"
        ? []
        : [
            { date: addDaysIso(today, -72), amount: share(18) },
            { date: addDaysIso(today, -41), amount: share(16) },
            { date: addDaysIso(today, -12), amount: share(14) },
          ],
  };
}
