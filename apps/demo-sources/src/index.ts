import type { Hono } from "hono";
import { createServerlessApp } from "./vercel";

/** Vercel entry: the default export is the Hono app, built once per instance. */
const app: Hono = createServerlessApp(process.env);

export default app;
