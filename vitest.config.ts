import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Spies are put back before each test, so none leaks into the next.
    restoreMocks: true,
    // PGlite migrations per test file are slow under parallel load.
    testTimeout: 30_000,
    // The same allowance for beforeAll hooks, which start PGlite and the chain.
    hookTimeout: 30_000,
    // Deploys the contracts once for the API chain tests; set LOKARTHA_SKIP_CHAIN=1 to skip it.
    globalSetup: ["apps/api/test/global-setup.ts"],
    include: [
      "packages/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.ts",
      "tooling/**/*.test.ts",
    ],
  },
});
