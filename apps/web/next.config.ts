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

// The dev server refuses its own assets to other hosts; allow the public (tunnel) one.
const publicUrl = process.env.PUBLIC_APP_URL?.trim();

const config: NextConfig = {
  reactStrictMode: true,
  allowedDevOrigins: publicUrl ? [new URL(publicUrl).hostname] : [],
  transpilePackages: ["@lokartha/shared", "@lokartha/server"],
  // The Reclaim clients ship native code, data files and optional modules the bundler cannot pack;
  // they only load from node_modules.
  serverExternalPackages: [
    "postgres",
    "@electric-sql/pglite",
    "@reclaimprotocol/client",
    "@reclaimprotocol/zk-fetch",
  ],
  // The API reads the contract addresses from contracts/deployments at runtime (DEPLOYMENTS_FILE),
  // outside this app, so file tracing must be told to ship them.
  outputFileTracingIncludes: {
    "/api/**": ["../../contracts/deployments/*.json"],
  },
  // Old addresses still in reminders and bookmarks, each to the page that holds it now.
  redirects: async () => [
    { source: "/apply", destination: "/beranda", permanent: true },
  ],
  // In demo mode the mock bank, QRIS, payroll and iDeb sites are served through this origin, so one
  // public URL reaches them too: a Reclaim provider must be able to open them from outside.
  rewrites: async () => {
    // The pitch deck is one static page in public/pitch; serve it at /pitch too.
    const pitch = { source: "/pitch", destination: "/pitch/index.html" };
    const pitchEn = { source: "/pitch/en", destination: "/pitch/en.html" };
    const sources = process.env.DEMO_SOURCES_URL?.replace(/\/+$/, "");
    if (!sources || process.env.LENDING_DEMO_TOOLS !== "true")
      return [pitch, pitchEn];
    return [
      pitch,
      pitchEn,
      {
        source: "/:service(bank|qris|hr|ideb)/:path*",
        destination: `${sources}/:service/:path*`,
      },
    ];
  },
};

export default config;
