import type { Hono } from "hono";
import { createServerlessApp } from "./vercel";

/**
 * Vercel entry. `bun run build:vercel` bundles this file, with the
 * `@lokartha/shared` workspace package inlined, into `index.js`, which Vercel
 * serves. The default export is the Hono app, built once per instance.
 */
const app: Hono = createServerlessApp(process.env);

export default app;
