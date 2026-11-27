import { describe, expect, it } from "vitest";
import { runDemo } from "./run";
import { happyPath } from "./scenarios/happy-path";
import { startDemoStack } from "./stack";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

/**
 * The demo, as `bun run demo` runs it: its own chain, database and app, then
 * the scenarios in order. Quiet, so the test output stays clean.
 */
describe.skipIf(skip)("the demo", { timeout: 300_000 }, () => {
  it("takes Mas Josjis from a pool deposit to a repaid loan", async () => {
    const stack = await startDemoStack({ quiet: true });
    try {
      const results = await runDemo(stack, [happyPath]);
      expect(
        results.map(({ name, ok, error }) => ({ name, ok, error })),
      ).toEqual([{ name: happyPath.name, ok: true, error: undefined }]);
    } finally {
      await stack.stop();
    }
  });
});
