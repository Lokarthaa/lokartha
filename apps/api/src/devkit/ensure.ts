/**
 * Checks that throw plain errors, so the helpers shared by the tests and the
 * demo need no test framework: a failed check stops a test the way an
 * `expect` does, and stops a demo with a message that names the step.
 */

/** Throws unless `response` has status `status`; the error names `what` and quotes the body. */
export async function ensureStatus(
  response: Response,
  status: number,
  what: string,
): Promise<void> {
  if (response.status === status) return;
  const body = await response.clone().text();
  throw new Error(
    `${what}: expected status ${status}, got ${response.status} ${body.slice(0, 300)}`,
  );
}

/** Throws unless `condition` holds. */
export function ensure(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Throws unless `actual` is `expected` (compared with `===`). */
export function ensureEqual<T>(actual: T, expected: T, what: string): void {
  if (actual !== expected) {
    throw new Error(
      `${what}: expected ${String(expected)}, got ${String(actual)}`,
    );
  }
}
