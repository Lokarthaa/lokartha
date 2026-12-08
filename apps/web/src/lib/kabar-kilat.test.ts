import { describe, expect, it } from "vitest";
import { JARGON } from "../test/plain-words";
import type { DirectLoan, DirectOverview } from "./direct";
import { kabarBaru } from "./kabar-kilat";

function loan(patch: Partial<DirectLoan>): DirectLoan {
  return {
    id: "l1",
    product: "cashflow",
    invoice: null,
    status: "verifying",
    businessName: "Warung Bu Sari",
    purpose: "Stok",
    amount: 5_000_000,
    aprBps: 1_200,
    tenorDays: 28,
    totalDue: 5_060_000,
    lenderDue: 5_050_000,
    lateFee: 0,
    fundingEndsAt: null,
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
    createdAt: "2026-12-08T00:00:00.000Z",
    installments: [],
    ...patch,
  };
}

const overview = (...borrowing: DirectLoan[]): DirectOverview => ({
  borrowing,
  open: [],
  filled: [],
  lending: [],
});

describe("kabarBaru", () => {
  it("tells nothing on the first read, with nothing to compare with", () => {
    expect(kabarBaru(null, overview(loan({ status: "offered" })))).toEqual([]);
  });

  it("tells when the check is done and an offer is waiting", () => {
    const news = kabarBaru(
      overview(loan({ status: "verifying" })),
      overview(loan({ status: "offered", amount: 4_000_000 })),
    );
    expect(news).toHaveLength(1);
    expect(news[0]?.judul.id).toBe("Hasil penilaianmu sudah keluar");
    expect(news[0]?.isi.id).toContain("Rp4.000.000");
    expect(news[0]?.ke).toBe("/pengajuan");
  });

  it("tells each time a lender puts money in, and when it is paid out", () => {
    const first = kabarBaru(
      overview(loan({ status: "open", funded: 0 })),
      overview(loan({ status: "open", funded: 1_000_000 })),
    );
    expect(first.map((n) => n.judul.id)).toEqual([
      "Ada pendana yang memberi dana",
    ]);
    expect(first[0]?.isi.id).toContain("Rp1.000.000 masuk");

    const full = kabarBaru(
      overview(loan({ status: "open", funded: 1_000_000 })),
      overview(loan({ status: "active", funded: 5_000_000 })),
    );
    expect(full.map((n) => n.judul.id)).toEqual([
      "Ada pendana yang memberi dana",
      "Dana sudah cair",
    ]);
  });

  it("tells nothing when nothing changed", () => {
    const same = overview(loan({ status: "open", funded: 1_000_000 }));
    expect(kabarBaru(same, same)).toEqual([]);
  });

  it("speaks plainly to the business owner", () => {
    const news = [
      ...kabarBaru(
        overview(loan({ status: "verifying" })),
        overview(loan({ status: "offered" })),
      ),
      ...kabarBaru(
        overview(loan({ status: "open", funded: 0 })),
        overview(loan({ status: "active", funded: 5_000_000 })),
      ),
    ];
    const text = news.flatMap((n) => [n.judul.id, n.isi.id]).join(" ");
    expect(text).not.toMatch(JARGON);
  });
});
