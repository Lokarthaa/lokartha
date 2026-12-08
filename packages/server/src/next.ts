import { waitUntil } from "@vercel/functions";
import { RELAY_HEADER } from "./relay-header";
import { runtime } from "./runtime";

/** What one relayer pass after a request may spend. */
const RELAY_AFTER_REQUEST_MS = 120_000;
const READS = new Set(["GET", "HEAD", "OPTIONS"]);
/** A page polls this while it waits for the relayer to send its transaction. */
const RELAY_POLL_PREFIX = "/wallet-relay/";
/** What one drain started by such a poll may spend. */
const RELAY_ON_POLL_MS = 45_000;

/** Path prefix the Next.js app serves the API under. */
export const API_PREFIX = "/api";

/**
 * A Next.js route handler for one API endpoint. The request is passed to the
 * API router with the `/api` prefix removed; params come from the URL.
 */
export function apiRoute(): (request: Request) => Promise<Response> {
  return async (request) => {
    let app: Awaited<ReturnType<typeof runtime>>["app"];
    try {
      ({ app } = await runtime());
    } catch (error) {
      // Configuration problems name variables, never their values.
      console.error(
        "[api] boot failed:",
        error instanceof Error ? error.message : error,
      );
      return Response.json({ error: "API_NOT_CONFIGURED" }, { status: 503 });
    }
    const url = new URL(request.url);
    url.pathname = url.pathname.slice(API_PREFIX.length) || "/";
    const response = await app.fetch(new Request(url, request));
    // Vercel runs no long-lived relayer: send what is queued once the answer
    // is out.
    // A write may have queued a contract call; a read may ask for it too
    // (a top-up found paid while the page polled: its mint is queued then).
    if (
      process.env.VERCEL === "1" &&
      (!READS.has(request.method) || response.headers.has(RELAY_HEADER))
    ) {
      waitUntil(
        import("./relayer/once").then(({ relayOnce }) =>
          relayOnce(RELAY_AFTER_REQUEST_MS),
        ),
      );
    } else if (
      process.env.VERCEL === "1" &&
      url.pathname.startsWith(RELAY_POLL_PREFIX)
    ) {
      // A page waiting on a relayed transaction: make sure the queue moves even
      // when the drain after the write did not get to it.
      waitUntil(
        import("./relayer/once").then(({ drainOnce }) =>
          drainOnce(RELAY_ON_POLL_MS),
        ),
      );
    }
    return response;
  };
}

/** Calls the API in-process with the caller's bearer token, for server-side Next.js code. */
export async function callApi(
  token: string,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<Response> {
  const { app } = await runtime();
  return app.fetch(
    new Request(new URL(path, "http://lokartha.internal"), {
      method: init.method ?? (init.body === undefined ? "GET" : "POST"),
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.body === undefined
          ? {}
          : { "Content-Type": "application/json" }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
  );
}
