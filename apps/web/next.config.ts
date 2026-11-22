import { isAbsolute, resolve } from "node:path";
import type { NextConfig } from "next";

const ROOT = resolve(import.meta.dirname, "../..");

// Secrets live in the repository root (.env.local, then .env), not in this app. loadEnvFile never
// overrides a variable that is already set, so the first file wins.
for (const file of [".env.local", ".env"]) {
  try {
    process.loadEnvFile(resolve(ROOT, file));
  } catch {
    // The file is optional.
  }
}
// Paths in the environment are relative to the repository root, not to this app.
const deployments = process.env.DEPLOYMENTS_FILE;
if (deployments && !isAbsolute(deployments)) {
  process.env.DEPLOYMENTS_FILE = resolve(ROOT, deployments);
}

const config: NextConfig = {
  reactStrictMode: true,
  transpilePackages: ["@lokartha/shared", "@lokartha/server"],
  serverExternalPackages: ["postgres", "@electric-sql/pglite"],
};

export default config;
