import { describe, expect, it } from "vitest";
import { externalCheckOf } from "../credit/external-check";
import { addDays, extractHistory, RuleBasedExtractor } from "../features";
import { type InvoiceSampleId, sampleInvoice } from "../invoice/samples";
import { generatePersona, sixMonthHistory } from "../personas";
import { INVOICE_RULES, scoreInvoice } from "./invoice";

const persona = sixMonthHistory(generatePersona("warung_qris_lancar", 1));
const { statement } = persona;
const features = extractHistory(new RuleBasedExtractor(), {
  statement,
  applicant: {
    ekycName: statement.accountHolderName,
    applicationDate: addDays(statement.periodEnd, 1),
    accountReusedByOtherApplicant: false,
  },
});
const today = addDays(statement.periodEnd, 1);
const invoiceFor = (sample: InvoiceSampleId) =>
  sampleInvoice({
    sample,
    sellerName: statement.accountHolderName,
    today,
    serial: "serial",
  });
const score = (
  change: Partial<Parameters<typeof scoreInvoice>[0]> = {},
  sample: InvoiceSampleId = "faktur_lancar",
) =>
  scoreInvoice({
    statement,
    features,
    invoice: invoiceFor(sample),
    today,
    defaultedBefore: false,
    externalCheck: externalCheckOf(persona.ideb),
    ...change,
  });

describe("scoreInvoice", () => {
  it("advances 70% of a sound invoice until its due date", () => {
    const result = score();
    expect(result.rejectReason).toBeNull();
    expect(["A", "B"]).toContain(result.grade);
    expect(result.principal).toBe(56_000_000);
    expect(result.termDays).toBe(45);
    // The invoice must cover what falls due 1.3 times (PRD §4.1).
    expect(result.dscr).toBeGreaterThanOrEqual(1.3);
    expect(result.rulesVersion).toBe(INVOICE_RULES.version);
  });

  it("never advances more than the small segment allows", () => {
    const invoice = { ...invoiceFor("faktur_lancar"), amount: 400_000_000 };
    expect(score({ invoice }).principal).toBe(150_000_000);
  });

  it.each([
    ["faktur_lunas", "INVOICE_PAID"],
    ["faktur_pembeli_baru", "BUYER_UNPROVEN"],
    ["faktur_mepet", "INVOICE_TERM"],
    ["faktur_kecil", "BELOW_MINIMUM"],
  ] as const)("refuses %s", (sample, reason) => {
    expect(score({}, sample)).toMatchObject({
      rejectReason: reason,
      principal: 0,
    });
  });

  it("refuses a business without six months of QRIS sales", () => {
    expect(score({ qrisMonths: 5 }).rejectReason).toBe("QRIS_REQUIRED");
    expect(score({ qrisMonths: 6 }).rejectReason).toBeNull();
  });

  it("refuses a term longer than 180 days", () => {
    const invoice = {
      ...invoiceFor("faktur_lancar"),
      dueDate: addDays(today, 181),
    };
    expect(score({ invoice }).rejectReason).toBe("INVOICE_TERM");
  });

  it("refuses an invoice issued by someone else", () => {
    const invoice = {
      ...invoiceFor("faktur_lancar"),
      seller: { name: "Orang Lain", npwp: "1" },
    };
    expect(score({ invoice }).rejectReason).toBe("SELLER_MISMATCH");
  });

  it("matches the seller's name regardless of case and spacing", () => {
    const invoice = invoiceFor("faktur_lancar");
    invoice.seller.name = `  ${invoice.seller.name.toUpperCase()}  `;
    expect(score({ invoice }).rejectReason).toBeNull();
  });

  it("refuses arrears elsewhere and an earlier default", () => {
    expect(score({ externalCheck: "arrears" })).toMatchObject({
      grade: "D",
      rejectReason: "ARREARS",
    });
    expect(score({ defaultedBefore: true }).rejectReason).toBe("DEFAULTED");
  });
});
