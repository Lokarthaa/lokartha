import { describe, expect, it } from "vitest";
import type { BankTransaction } from "../evidence";
import { categorize } from "./categorize";
import { MOCK_LENDERS, MOCK_SUPPLIERS, QRIS_AGGREGATORS } from "./lists";

const ctx = { holderName: "Siti Aminah", employerName: "PT Maju Bersama" };

function tx(over: Partial<BankTransaction>): BankTransaction {
  return {
    date: "2026-01-05",
    amount: 150_000,
    direction: "in",
    counterpartyName: "PEMBELI A",
    description: "transfer masuk",
    balanceAfter: 1_000_000,
    ...over,
  };
}

describe("lists", () => {
  it("has enough synthetic entries", () => {
    expect(MOCK_LENDERS.length).toBeGreaterThanOrEqual(6);
    expect(MOCK_SUPPLIERS.length).toBeGreaterThanOrEqual(6);
    expect(QRIS_AGGREGATORS.length).toBeGreaterThanOrEqual(2);
  });
});

describe("categorize", () => {
  it("pinjaman: installment to a listed lender (debit)", () => {
    const r = categorize(
      tx({
        direction: "out",
        description: "ANGSURAN PINJAM KILAT TIRUAN",
        counterpartyName: "PINJAM KILAT TIRUAN",
      }),
      ctx,
    );
    expect(r.category).toBe("pinjaman");
    expect(r.confidence).toBe(0.95);
  });

  it("pinjaman: disbursement from a listed lender (credit)", () => {
    const r = categorize(
      tx({
        amount: 5_000_000,
        counterpartyName: "PT Pinjam Cepat Nusantara",
        description: "transfer",
      }),
      ctx,
    );
    expect(r.category).toBe("pinjaman");
    expect(r.confidence).toBe(0.95);
  });

  it.each(["angsuran", "cicilan", "pinjaman", "kredit", "paylater"])(
    "pinjaman: debit keyword %s",
    (kw) => {
      expect(
        categorize(
          tx({ direction: "out", description: `bayar ${kw} bulan ini` }),
          ctx,
        ).category,
      ).toBe("pinjaman");
    },
  );

  it.each(["pinjaman", "paylater", "pencairan pinjaman"])(
    "pinjaman: credit keyword %s",
    (kw) => {
      expect(
        categorize(tx({ description: `${kw} bulan ini` }), ctx).category,
      ).toBe("pinjaman");
    },
  );

  it("pinjaman: debit CICILAN MOTOR", () => {
    expect(
      categorize(tx({ direction: "out", description: "CICILAN MOTOR" }), ctx)
        .category,
    ).toBe("pinjaman");
  });

  it("pinjaman: credit PENCAIRAN PINJAMAN", () => {
    expect(
      categorize(tx({ description: "PENCAIRAN PINJAMAN" }), ctx).category,
    ).toBe("pinjaman");
  });

  it.each([
    "PEMBAYARAN KARTU KREDIT PELANGGAN",
    "CICILAN BARANG DAGANGAN",
    "PENCAIRAN SALDO PENJUALAN",
  ])("credit %s is a sale, not a loan", (description) => {
    const r = categorize(tx({ description }), ctx);
    expect(r.category).toBe("penjualan");
    expect(r.confidence).toBe(0.8);
  });

  it("lender in description with neutral counterparty is pinjaman", () => {
    expect(
      categorize(
        tx({
          description: "transfer dari UANG CAIR TIRUAN",
          counterpartyName: "PT PERANTARA",
        }),
        ctx,
      ).category,
    ).toBe("pinjaman");
  });

  it("lender names match on whole words only", () => {
    expect(
      categorize(
        tx({
          counterpartyName: "XPINJAM KILAT TIRUANN",
          description: "transfer",
        }),
        ctx,
      ).category,
    ).toBe("penjualan");
    expect(
      categorize(
        tx({ counterpartyName: "UANG CAIR TIRUANKU", description: "transfer" }),
        ctx,
      ).category,
    ).toBe("penjualan");
  });

  it("pinjaman: keyword in counterparty name, case-insensitive", () => {
    expect(
      categorize(tx({ counterpartyName: "Paylater Tiruan" }), ctx).category,
    ).toBe("pinjaman");
  });

  it("gaji: credit from the employer", () => {
    const r = categorize(
      tx({
        amount: 4_000_000,
        counterpartyName: "PT. Maju Bersama",
        description: "transfer",
      }),
      ctx,
    );
    expect(r.category).toBe("gaji");
    expect(r.confidence).toBe(0.95);
  });

  it("gaji: keyword gaji or payroll on a credit", () => {
    expect(categorize(tx({ description: "GAJI JANUARI" }), ctx).category).toBe(
      "gaji",
    );
    expect(categorize(tx({ description: "Payroll 01" }), ctx).category).toBe(
      "gaji",
    );
  });

  it("gaji requires a credit", () => {
    expect(
      categorize(
        tx({ direction: "out", description: "bayar gaji karyawan" }),
        ctx,
      ).category,
    ).toBe("lainnya");
  });

  it("tarik_tunai: debit with ATM keywords", () => {
    for (const description of [
      "TARIK TUNAI",
      "ATM TIRUAN",
      "Cash Withdrawal",
    ]) {
      const r = categorize(tx({ direction: "out", description }), ctx);
      expect(r.category).toBe("tarik_tunai");
      expect(r.confidence).toBe(0.95);
    }
  });

  it("tarik_tunai only applies to debits", () => {
    expect(categorize(tx({ description: "ATM setoran" }), ctx).category).toBe(
      "penjualan",
    );
  });

  it("atm keyword needs a word boundary", () => {
    expect(
      categorize(tx({ direction: "out", description: "SATMAN" }), ctx).category,
    ).toBe("lainnya");
  });

  it("transfer_pribadi: own name, titles ignored", () => {
    const r = categorize(
      tx({
        direction: "out",
        counterpartyName: "Hj. Siti Aminah, S.E.",
        description: "transfer",
      }),
      ctx,
    );
    expect(r.category).toBe("transfer_pribadi");
    expect(r.confidence).toBe(0.9);
  });

  it("transfer_pribadi: own e-wallet top-up", () => {
    const r = categorize(
      tx({ direction: "out", description: "TOP UP E-WALLET" }),
      ctx,
    );
    expect(r.category).toBe("transfer_pribadi");
    expect(r.confidence).toBe(0.9);
  });

  it("penjualan: QRIS keyword or aggregator, 0.95", () => {
    const a = categorize(
      tx({
        amount: 900_000,
        counterpartyName: "QRIS SETTLEMENT",
        description: "settlement",
      }),
      ctx,
    );
    expect(a.category).toBe("penjualan");
    expect(a.confidence).toBe(0.95);
    const b = categorize(
      tx({ amount: 3_000_000, description: "settlement qris harian" }),
      ctx,
    );
    expect(b.category).toBe("penjualan");
    expect(b.confidence).toBe(0.95);
    const c = categorize(
      tx({
        counterpartyName: "AGREGATOR QR TIRUAN",
        description: "settlement",
      }),
      ctx,
    );
    expect(c.confidence).toBe(0.95);
  });

  it("penjualan: setor tunai credit, 0.7 (even above Rp2 juta)", () => {
    const a = categorize(
      tx({ description: "SETOR TUNAI", counterpartyName: "" }),
      ctx,
    );
    expect(a.category).toBe("penjualan");
    expect(a.confidence).toBe(0.7);
    const b = categorize(
      tx({ amount: 5_000_000, description: "Setoran Tunai" }),
      ctx,
    );
    expect(b.category).toBe("penjualan");
    expect(b.confidence).toBe(0.7);
  });

  it("setor tunai debit is not a sale", () => {
    expect(
      categorize(tx({ direction: "out", description: "SETOR TUNAI" }), ctx)
        .category,
    ).toBe("lainnya");
  });

  it("penjualan: small credit up to Rp2 juta, 0.8", () => {
    const r = categorize(tx({ amount: 2_000_000 }), ctx);
    expect(r.category).toBe("penjualan");
    expect(r.confidence).toBe(0.8);
  });

  it("credit above Rp2 juta with no other signal is lainnya", () => {
    const r = categorize(tx({ amount: 2_000_001 }), ctx);
    expect(r.category).toBe("lainnya");
    expect(r.confidence).toBe(0.5);
  });

  it("belanja_usaha: debit to a listed supplier or with keyword, 0.85", () => {
    const a = categorize(
      tx({
        direction: "out",
        counterpartyName: "TOKO GROSIR MAKMUR",
        description: "bayar",
      }),
      ctx,
    );
    expect(a.category).toBe("belanja_usaha");
    expect(a.confidence).toBe(0.85);
    const b = categorize(
      tx({
        direction: "out",
        counterpartyName: "X",
        description: "belanja di pasar",
      }),
      ctx,
    );
    expect(b.category).toBe("belanja_usaha");
    const first = MOCK_SUPPLIERS[0] ?? "";
    expect(
      categorize(
        tx({ direction: "out", counterpartyName: first, description: "x" }),
        ctx,
      ).category,
    ).toBe("belanja_usaha");
  });

  it("belanja keywords only apply to debits", () => {
    expect(
      categorize(tx({ amount: 3_000_000, description: "toko grosir" }), ctx)
        .category,
    ).toBe("lainnya");
  });

  it("lainnya: unknown debit", () => {
    const d = categorize(
      tx({ direction: "out", description: "xyz", counterpartyName: "ABC" }),
      ctx,
    );
    expect(d.category).toBe("lainnya");
    expect(d.confidence).toBe(0.5);
  });

  it("rule order: pinjaman beats own name", () => {
    const r = categorize(
      tx({
        direction: "out",
        counterpartyName: "Siti Aminah",
        description: "ANGSURAN PINJAMAN",
      }),
      ctx,
    );
    expect(r.category).toBe("pinjaman");
  });

  it("rule order: gaji beats transfer_pribadi and QRIS", () => {
    expect(
      categorize(
        tx({ counterpartyName: "Siti Aminah", description: "gaji qris" }),
        ctx,
      ).category,
    ).toBe("gaji");
  });

  it("rule order: QRIS beats setor tunai and small credit", () => {
    expect(
      categorize(tx({ description: "qris setor tunai" }), ctx).confidence,
    ).toBe(0.95);
  });

  it("works without employerName and returns a non-empty reason", () => {
    const r = categorize(tx({ description: "transfer" }), {
      holderName: "Siti Aminah",
    });
    expect(r.category).toBe("penjualan");
    expect(r.reason.length).toBeGreaterThan(0);
  });

  it("empty counterparty never matches an empty holder name", () => {
    const r = categorize(
      tx({ direction: "out", counterpartyName: "", description: "xyz" }),
      {
        holderName: "",
      },
    );
    expect(r.category).toBe("lainnya");
  });
});
