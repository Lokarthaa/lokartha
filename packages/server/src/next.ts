import { runtime } from "./runtime";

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
    return app.fetch(new Request(url, request));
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
