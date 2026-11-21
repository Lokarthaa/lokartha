import type { Context } from "hono";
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

/** The app-wide error handler: `ApiError` maps to its code, anything else is a 500. */
export function handleError(error: Error, c: Context): Response {
  if (error instanceof ApiError) {
    return c.json({ error: error.code }, error.status);
  }
  // Name only: messages can carry request data.
  logger.info("unhandled_error", { name: error.name });
  return c.json({ error: "INTERNAL" }, 500);
}
