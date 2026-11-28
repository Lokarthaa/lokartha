import type { z } from "zod";
import type { Clock } from "./clock";
import { ApiError, InvalidRequest } from "./errors";
import { logger } from "./logger";
import type { Context, Middleware } from "./router";

/** Parse the JSON body with `schema`; any failure is a generic 400. */
export async function parseBody<S extends z.ZodType>(
  c: Context,
  schema: S,
): Promise<z.infer<S>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new InvalidRequest();
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw new InvalidRequest();
  return parsed.data;
}

/** Parse a multipart/form-data body; any failure, including a malformed one, is a generic 400. */
export async function parseForm(
  c: Context,
): Promise<Record<string, string | File>> {
  try {
    return await c.req.parseBody();
  } catch {
    throw new InvalidRequest();
  }
}

/** The app-wide error handler: `ApiError` maps to its code, anything else is a 500. */
export function handleError(error: Error, c: Context): Response {
  if (error instanceof ApiError) {
    return c.json({ error: error.code }, error.status);
  }
  // Name only: messages can carry request data.
  logger.info("unhandled_error", { name: error.name });
  return c.json({ error: "INTERNAL" }, 500);
}

/** Default request body limit; upload and proof routes pick their own. */
export const DEFAULT_BODY_LIMIT_BYTES = 64 * 1024;

/**
 * Per-route request body limit (413 `PAYLOAD_TOO_LARGE`). Put it after
 * `requireAuth` so an unauthenticated caller gets 401, not a size verdict.
 */
export function limitBody(
  maxBytes: number = DEFAULT_BODY_LIMIT_BYTES,
): Middleware {
  const tooLarge = (c: Context): Response =>
    c.json({ error: "PAYLOAD_TOO_LARGE" }, 413);
  // The function name is the marker the route-table test looks for.
  return async function bodyLimitGuard(c, next) {
    const declared = Number(c.req.header("content-length") ?? Number.NaN);
    if (Number.isFinite(declared) && declared > maxBytes) return tooLarge(c);
    if (c.req.raw.body !== null && (await c.req.bytes()).length > maxBytes) {
      return tooLarge(c);
    }
    await next();
  };
}

/** `Function.name` of the middleware `limitBody` returns. */
export const BODY_LIMIT_MARKER = "bodyLimitGuard";

export interface RateLimitOptions {
  /** Who is being limited, for example the user id. */
  key: (c: Context) => string;
  /** Requests allowed per window. */
  max: number;
  windowMs: number;
  clock: Clock;
}

/**
 * Fixed-window in-memory limiter (429 `RATE_LIMITED`). The counters live in
 * the closure, so each call gets its own: per app instance, never shared.
 * Put it after `requireAuth` so the key is a verified user.
 */
export function rateLimit(options: RateLimitOptions): Middleware {
  const { key, max, windowMs, clock } = options;
  const windows = new Map<string, { startMs: number; count: number }>();
  return async (c, next) => {
    const nowMs = clock.nowMs();
    // Drop expired windows so the map stays bounded by active keys.
    for (const [k, w] of windows) {
      if (nowMs - w.startMs >= windowMs) windows.delete(k);
    }
    const k = key(c);
    const current = windows.get(k) ?? { startMs: nowMs, count: 0 };
    if (current.count >= max) {
      return c.json({ error: "RATE_LIMITED" }, 429);
    }
    current.count += 1;
    windows.set(k, current);
    await next();
  };
}

/**
 * A page a third party may send the user back to: one of ours, either the
 * configured app or the origin the request came from.
 */
export function ownReturnUrl(
  publicAppUrl: string | null,
  requestOrigin: string | undefined,
  returnUrl: string,
): string {
  const allowed = new Set<string>();
  for (const candidate of [publicAppUrl, requestOrigin]) {
    if (!candidate) continue;
    try {
      allowed.add(new URL(candidate).origin);
    } catch {
      // A malformed header cannot widen the allow list.
    }
  }
  const target = new URL(returnUrl);
  if (!allowed.has(target.origin)) throw new InvalidRequest();
  return target.toString();
}
