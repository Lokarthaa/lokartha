import type { Hono } from "hono";
import { loadConfig } from "./config";
import { createApp } from "./create-app";

/**
 * Builds the app for a serverless host (Vercel). Cookies are always `Secure`,
 * and the public url must be configured: without it the signed proof urls
 * would point at localhost. Throws on any problem, so a bad deploy fails
 * instead of running with defaults.
 */
export function createServerlessApp(
  env: Record<string, string | undefined>,
): Hono {
  if (!env.DEMO_SOURCES_PUBLIC_URL?.trim()) {
    throw new Error(
      "Missing required environment variables: DEMO_SOURCES_PUBLIC_URL",
    );
  }
  // The sample statements end on a fixed date; roll them forward so a
  // deployment never serves data older than the lenders' freshness limit.
  return createApp({
    ...loadConfig({ ...env, NODE_ENV: "production" }),
    rollToToday: true,
    sixMonths: true,
  });
}
