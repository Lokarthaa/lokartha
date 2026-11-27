import type { ContentfulStatusCode } from "hono/utils/http-status";

/** An error that maps to a JSON `{ error: code }` response. */
export class ApiError extends Error {
  constructor(
    readonly status: ContentfulStatusCode,
    readonly code: string,
  ) {
    super(code);
    this.name = "ApiError";
  }
}

/**
 * The object does not exist or the caller may not see it. Authorization
 * failures use this too, so a response never confirms that an object exists.
 */
export class NotFound extends ApiError {
  constructor() {
    super(404, "NOT_FOUND");
    this.name = "NotFound";
  }
}

/** The request body or a parameter is malformed. */
export class InvalidRequest extends ApiError {
  constructor() {
    super(400, "INVALID_REQUEST");
    this.name = "InvalidRequest";
  }
}

export type { ApiErrorCode } from "@lokartha/shared";
