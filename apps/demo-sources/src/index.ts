import { createServerlessApp } from "./vercel";

/** Vercel entry: the default export is the Hono app, built once per instance. */
export default createServerlessApp(process.env);
