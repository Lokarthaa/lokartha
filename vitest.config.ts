import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // The web app's screens are rendered in tests: same path alias and JSX runtime as Next.
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./apps/web/src", import.meta.url)),
    },
  },
  oxc: { jsx: { runtime: "automatic" } },
  test: {
    // PGlite migrations per test file are slow under parallel load.
    testTimeout: 30_000,
    hookTimeout: 60_000,
    // Deploys the contracts once for the API chain tests; set LOKARTHA_SKIP_CHAIN=1 to skip it.
    globalSetup: ["packages/server/test/global-setup.ts"],
    include: [
      "packages/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.ts",
      "tooling/**/*.test.ts",
    ],
    // apps/api is kept from origin/main as a reference; this branch runs packages/server.
    exclude: ["apps/api/**", "**/node_modules/**", "**/dist/**", "**/.next/**"],
  },
});
