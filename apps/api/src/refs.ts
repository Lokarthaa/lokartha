import { randomBytes } from "node:crypto";

const REF_BYTES = 16;

/** A random, unguessable reference: 22 base64url characters (16 random bytes). */
export function newRef(): string {
  return randomBytes(REF_BYTES).toString("base64url");
}
