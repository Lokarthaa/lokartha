import {
  addDays,
  externalCheckOf,
  generatePersona,
  INVOICE_SAMPLES,
  type PersonaId,
  RuleBasedExtractor,
  sampleInvoice,
  scoreDirect,
  scoreInvoice,
} from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import {
  borrowerStage,
  contributionProblem,
  DEMO_INVOICES,
  DEMO_SHOPS,
  type DirectLoan,
  defaultContribution,
  directQuote,
  fundedStatus,
  INVOICE_SHOP,
  lendingTotals,
  pendingTopup,
  RATES,
  received,
  showWallet,
  WEEKS,
} from "./direct";

function loan(patch: Partial<DirectLoan>): DirectLoan {
  return {
    id: "l1",
    product: "cashflow",
    invoice: null,
    status: "open",
    businessName: "Warung Bu Sari",
    purpose: "Stok",
    amount: 5_000_000,
    aprBps: 1_200,
    tenorDays: 28,
    totalDue: 5_060_000,
    outstanding: 0,
    monthlyIncome: null,
    requested: 5_000_000,
    funded: 0,
    myShare: 0,
    received: 0,
    grade: null,
    score: null,
    dscr: null,
    rejectReason: null,
    daysLate: 0,
    createdAt: "2026-11-27T00:00:00.000Z",
    installments: [],
    ...patch,
  };
}

describe("borrowerStage", () => {
  it("asks for a loan when there is none", () => {
    expect(borrowerStage([], null)).toEqual({ stage: "apply" });
  });

  it("asks for proof of income right after applying", () => {
    const fresh = loan({ status: "verifying" });
    expect(borrowerStage([fresh], null)).toEqual({
      stage: "verify",
      loan: fresh,
    });
  });

  it("waits for a lender while the request is open", () => {
    const open = loan({ status: "open" });
    expect(borrowerStage([open], null)).toEqual({
      stage: "waiting",
      loan: open,
    });
  });

  it("shows repayments once funded", () => {
    const active = loan({ status: "active" });
    expect(borrowerStage([active], null)).toEqual({
      stage: "repaying",
      loan: active,
    });
  });

  it("celebrates the newest repaid loan until the borrower moves on", () => {
    const repaid = loan({ id: "r", status: "repaid" });
    expect(borrowerStage([repaid], null)).toEqual({
      stage: "repaid",
      loan: repaid,
    });
    expect(borrowerStage([repaid], "r")).toEqual({ stage: "apply" });
  });

  it("explains a refusal until the borrower moves on", () => {
    const refused = loan({
      id: "x",
      status: "rejected",
      rejectReason: "GRADE_D",
    });
    expect(borrowerStage([refused], null)).toEqual({
      stage: "rejected",
      loan: refused,
    });
    expect(borrowerStage([refused], "x")).toEqual({ stage: "apply" });
  });

  it("asks again after the borrower withdrew a request", () => {
    expect(borrowerStage([loan({ status: "cancelled" })], null)).toEqual({
      stage: "apply",
    });
  });

  it("prefers the unfinished loan over older ones", () => {
    const active = loan({ id: "a", status: "active" });
    const old = loan({ id: "o", status: "repaid" });
    expect(borrowerStage([old, active], null)).toEqual({
      stage: "repaying",
      loan: active,
    });
  });
});

describe("directQuote", () => {
  it("quotes equal weekly payments that cover the amount at a rate", () => {
    const quote = directQuote(5_000_000, 4, 1_200);
    expect(quote.tenorDays).toBe(28);
    expect(quote.weekly).toBeGreaterThan(5_000_000 / 4);
    expect(quote.total).toBeGreaterThan(5_000_000);
    expect(directQuote(5_000_000, 4, 900).total).toBeLessThan(quote.total);
  });

  it("allows 2 to 12 weeks, inside the 14 to 90 days the server accepts", () => {
    expect(WEEKS).toEqual({ min: 2, max: 12 });
    expect(directQuote(2_000_000, WEEKS.min, 900).tenorDays).toBe(14);
    expect(directQuote(2_000_000, WEEKS.max, 900).tenorDays).toBe(84);
  });

  it("ranges from the best grade's rate to the worst", () => {
    expect(RATES).toEqual({ best: 900, worst: 1_200 });
  });
});

describe("received", () => {
  it("adds up what the borrower has paid back", () => {
    const row = (paid: number) => ({
      seq: 1,
      dueDate: "2026-12-04",
      principal: 1_000,
      interest: 10,
      paid,
      status: "due" as const,
    });
    expect(received(loan({ installments: [row(1_010), row(500)] }))).toBe(
      1_510,
    );
  });
});

describe("showing the score once", () => {
  it("shows the result right after the request was scored in this visit", () => {
    const open = loan({ id: "n", status: "open" });
    expect(borrowerStage([open], null, "n")).toEqual({
      stage: "result",
      loan: open,
    });
  });

  it("waits for lenders once the result is read, or on a later visit", () => {
    const open = loan({ id: "n", status: "open" });
    expect(borrowerStage([open], null, null).stage).toBe("waiting");
  });

  it("still asks for proof while it has not been scored", () => {
    const fresh = loan({ id: "n", status: "verifying" });
    expect(borrowerStage([fresh], null, "n").stage).toBe("verify");
  });
});

describe("sample shops offered in demo mode", () => {
  it.each(DEMO_SHOPS)("$label is scored the way its label says", (shop) => {
    const { statement } = generatePersona(shop.id as PersonaId, 1);
    const features = new RuleBasedExtractor().extract({
      statement,
      applicant: {
        ekycName: statement.accountHolderName,
        applicationDate: addDays(statement.periodEnd, 1),
        accountReusedByOtherApplicant: false,
      },
    });
    const result = scoreDirect({
      statement,
      features,
      requested: 5_000_000,
      tenorDays: 28,
      defaultedBefore: false,
      externalCheck: externalCheckOf(
        generatePersona(shop.id as PersonaId, 1).ideb,
      ),
    });
    expect(result.rejectReason === null).toBe(shop.passes);
    expect(result.grade).toBe(shop.grade);
    expect(shop.label).toMatch(shop.passes ? /lolos/ : /ditolak/);
  });
});

describe("sample shops cover every outcome", () => {
  it("includes one refused for a bad loan elsewhere", () => {
    expect(DEMO_SHOPS.map((shop) => shop.id)).toContain(
      "warung_kol3_arus_kas_bagus",
    );
  });
});

describe("funding amount", () => {
  it("suggests what is still needed, or the whole saldo if smaller", () => {
    expect(defaultContribution(5_000_000, 9_000_000)).toBe(5_000_000);
    expect(defaultContribution(5_000_000, 750_000)).toBe(750_000);
    expect(defaultContribution(5_000_000, 0)).toBe(0);
  });

  it.each([
    [0, 5_000_000, 1_000_000, "empty"],
    [99_999, 5_000_000, 1_000_000, "too_small"],
    [5_000_001, 5_000_000, 9_000_000, "too_much"],
    [2_000_000, 5_000_000, 1_000_000, "short_saldo"],
    [1_000_000, 5_000_000, 1_000_000, null],
    [50_000, 50_000, 60_000, null],
  ] as const)(
    "%i of %i with saldo %i is %s",
    (amount, left, saldo, problem) => {
      expect(contributionProblem(amount, left, saldo)).toBe(problem);
    },
  );
});

describe("what a lender sees", () => {
  it("counts only money still lent or repaid, not refunded requests", () => {
    expect(
      lendingTotals([
        loan({ status: "active", myShare: 1_000_000, received: 200_000 }),
        loan({ status: "cancelled", myShare: 3_000_000 }),
        loan({ status: "open", myShare: 500_000 }),
      ]),
    ).toEqual({ lent: 1_500_000, back: 200_000 });
  });

  it.each([
    ["open", "Menunggu terkumpul"],
    ["active", "Berjalan"],
    ["repaid", "Lunas"],
    ["defaulted", "Gagal bayar"],
    ["cancelled", "Batal, uang kembali"],
  ] as const)("calls a %s loan %s", (status, label) => {
    expect(fundedStatus(status)).toBe(label);
  });
});

describe("saldo", () => {
  const transfer = (id: string, status: "pending" | "succeeded") => ({
    id,
    kind: "topup" as const,
    status,
    amount: 10_000,
    qrString: "x",
    bank: null,
    accountHolder: null,
    accountLast4: null,
    failureCode: null,
    createdAt: "2026-11-27T00:00:00.000Z",
  });
  const wallet = (
    balance: number,
    transfers: ReturnType<typeof transfer>[],
  ) => ({
    balance,
    topupAvailable: true,
    entries: [],
    transfers,
  });

  it("stays out of the way of a borrower with no money yet", () => {
    expect(showWallet(wallet(0, []), "apply")).toBe(false);
    expect(showWallet(null, "repaying")).toBe(false);
  });

  it("appears once there is money, a movement, or a bill to pay", () => {
    expect(showWallet(wallet(1, []), "apply")).toBe(true);
    expect(showWallet(wallet(0, [transfer("a", "pending")]), "apply")).toBe(
      true,
    );
    expect(showWallet(wallet(0, []), "repaying")).toBe(true);
    expect(showWallet(wallet(0, []), "defaulted")).toBe(true);
  });

  it("keeps a QR code only until that top-up is paid", () => {
    expect(pendingTopup(wallet(0, [transfer("a", "pending")]), "a")).toBe(true);
    expect(pendingTopup(wallet(9, [transfer("a", "succeeded")]), "a")).toBe(
      false,
    );
    // Just created: the list may not have it yet.
    expect(pendingTopup(wallet(0, []), "a")).toBe(true);
  });
});

describe("sample invoices offered in demo mode", () => {
  const { statement, ideb } = generatePersona(INVOICE_SHOP, 1);
  const today = addDays(statement.periodEnd, 1);
  const features = new RuleBasedExtractor().extract({
    statement,
    applicant: {
      ekycName: statement.accountHolderName,
      applicationDate: today,
      accountReusedByOtherApplicant: false,
    },
  });

  it.each(DEMO_INVOICES)("$label is decided the way its label says", (row) => {
    const result = scoreInvoice({
      statement,
      features,
      invoice: sampleInvoice({
        sample: row.id,
        sellerName: statement.accountHolderName,
        today,
        serial: "s",
      }),
      today,
      defaultedBefore: false,
      externalCheck: externalCheckOf(ideb),
    });
    expect(result.rejectReason === null).toBe(row.passes);
    expect(row.label).toMatch(row.passes ? /lolos/ : /ditolak/);
  });

  it("offers every sample", () => {
    expect(DEMO_INVOICES.map((row) => row.id)).toEqual([...INVOICE_SAMPLES]);
  });
});
