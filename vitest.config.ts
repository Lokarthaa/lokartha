import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // PGlite migrations per test file are slow under parallel load.
    testTimeout: 30_000,
    include: [
      "packages/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.ts",
      "tooling/**/*.test.ts",
    ],
  },
});
