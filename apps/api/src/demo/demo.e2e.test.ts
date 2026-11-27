import { describe, expect, it } from "vitest";
import { ensureGlobalInvariants } from "./invariants";
import { runDemo } from "./run";
import { SCENARIOS } from "./scenarios";
import { startDemoStack } from "./stack";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const JARGON = /\b(wallet|token|gas|seed phrase|blockchain)\b/i;

/**
 * The demo, as `bun run demo` runs it: its own chain, database and app, then
 * the six scenarios in order on the same stack. The narration is collected,
 * not printed.
 */
describe.skipIf(skip)("the demo", { timeout: 600_000 }, () => {
  it("runs all six scenarios to the end and leaves the books consistent", async () => {
    const lines: string[] = [];
    const stack = await startDemoStack({ write: (text) => lines.push(text) });
    try {
      const results = await runDemo(stack, SCENARIOS);
      expect(results.map(({ error }) => error)).toEqual(
        results.map(() => undefined),
      );
      expect(results.map(({ ok }) => ok)).toEqual(results.map(() => true));
      expect(results).toHaveLength(6);

      const [happy, rejected, defaulted, rogue, withdrawal, held] = results;
      // The warung paid part of its installments by hand and the rest was cut from its QRIS sales.
      expect(happy?.figures["Dibayar sendiri"]).not.toBe("Rp0");
      expect(happy?.figures["Dipotong dari QRIS"]).not.toBe("Rp0");
      // A good cash flow grade, and still no loan: the credit history flags collectibility 3.
      expect(rejected?.figures["Nilai kelayakan arus kas"]).toMatch(/^[AB] /);
      expect(rejected?.figures["Kolektibilitas riwayat kredit"]).toMatch(/^3 /);
      expect(rejected?.figures["Keputusan petugas"]).toBe("Ditolak");
      // Past due for more than 90 days, then defaulted, partly written off, and a payment still recorded.
      expect(
        Number.parseInt(
          defaulted?.figures["Hari terlambat saat ditetapkan gagal bayar"] ??
            "0",
          10,
        ),
      ).toBeGreaterThan(90);
      expect(defaulted?.figures["Pokok yang dihapuskan sebagian"]).not.toBe(
        "Rp0",
      );
      expect(defaulted?.figures["Dibayar setelah penghapusan"]).not.toBe("Rp0");
      expect(rogue?.figures["Percobaan ditolak kontrak"]).toBe("5 dari 5");
      expect(withdrawal?.figures["Status penarikan"]).toBe(
        "ditarik kembali sebelum dikirim",
      );
      expect(withdrawal?.figures["Kas yang berpindah"]).toBe("Rp0");
      expect(withdrawal?.figures["Penolakan kontrak"]).toMatch(
        /ApprovalCountMismatch/,
      );
      expect(held?.figures["Peringatan setelah dua hari"]).toMatch(
        /deposit_held/,
      );
      expect(held?.figures["Peringatan setelah setoran selesai"]).toBe(
        "tertutup sendiri",
      );

      // Every line the demo said, the summary included, is plain Indonesian.
      expect(lines.length).toBeGreaterThan(50);
      expect(lines.filter((line) => JARGON.test(line))).toEqual([]);

      // Whatever the scenarios did, the ledger adds up and each escrow matches its pool's cash.
      await ensureGlobalInvariants(stack);
    } finally {
      await stack.stop();
    }
  });
});
