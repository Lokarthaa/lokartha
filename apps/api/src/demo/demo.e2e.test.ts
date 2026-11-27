import { describe, expect, it } from "vitest";
import { runDemo } from "./run";
import { happyPath } from "./scenarios/happy-path";
import { startDemoStack } from "./stack";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const JARGON = /\b(wallet|token|gas|seed phrase|blockchain)\b/i;

/**
 * The demo, as `bun run demo` runs it: its own chain, database and app, then
 * the scenarios in order. The narration is collected, not printed.
 */
describe.skipIf(skip)("the demo", { timeout: 300_000 }, () => {
  it("takes Mas Josjis from a pool deposit to a repaid loan", async () => {
    const lines: string[] = [];
    const stack = await startDemoStack({ write: (text) => lines.push(text) });
    try {
      const results = await runDemo(stack, [happyPath]);
      expect(results).toHaveLength(1);
      const [result] = results;
      expect(result?.error).toBeUndefined();
      expect(result?.ok).toBe(true);
      // The warung paid part of its installments by hand and the rest was cut from its QRIS sales.
      expect(result?.figures["Dibayar sendiri"]).not.toBe("Rp0");
      expect(result?.figures["Dipotong dari QRIS"]).not.toBe("Rp0");
      expect(lines.some((line) => line.includes("Langkah 1:"))).toBe(true);
      expect(lines.filter((line) => JARGON.test(line))).toEqual([]);
    } finally {
      await stack.stop();
    }
  });
});
