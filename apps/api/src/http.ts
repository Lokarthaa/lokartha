import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import type { z } from "zod";
import { ApiError, InvalidRequest } from "./errors";
import { logger } from "./logger";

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
): Promise<Record<string, string | File | (string | File)[]>> {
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
export function limitBody(maxBytes: number = DEFAULT_BODY_LIMIT_BYTES) {
  return bodyLimit({
    maxSize: maxBytes,
    onError: (c) => c.json({ error: "PAYLOAD_TOO_LARGE" }, 413),
  });
}
