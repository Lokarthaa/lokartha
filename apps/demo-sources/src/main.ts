import { Hono } from "hono";

const app = new Hono().get("/", (c) => c.text("TIRUAN — data sintetis"));

const server = Bun.serve({ port: 4100, fetch: app.fetch });
console.log(`demo-sources listening on ${server.url}`);
