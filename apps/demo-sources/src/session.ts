import { createHmac, timingSafeEqual } from "node:crypto";
import { PERSONA_IDS, type PersonaId } from "@lokartha/shared";
import { z } from "zod";

export const SESSION_TTL_MS = 30 * 60 * 1000;

export interface SessionClaims {
  persona: PersonaId;
  /** Service prefix the cookie is valid for, such as "bank". */
  svc: string;
  nowMs: number;
}

const Payload = z.object({
  persona: z.enum(PERSONA_IDS),
  svc: z.string(),
  exp: z.number().int(),
});

function mac(secret: string, body: string): Buffer {
  return createHmac("sha256", secret).update(body).digest();
}

/** Cookie value: `base64url(JSON{persona, svc, exp}).base64url(hmac)`. */
export function signSession(secret: string, claims: SessionClaims): string {
  const body = Buffer.from(
    JSON.stringify({
      persona: claims.persona,
      svc: claims.svc,
      exp: claims.nowMs + SESSION_TTL_MS,
    }),
  ).toString("base64url");
  return `${body}.${mac(secret, body).toString("base64url")}`;
}

/** The persona of a valid, unexpired session for `svc`, else undefined. */
export function readSession(
  secret: string,
  token: string,
  svc: string,
  nowMs: number,
): PersonaId | undefined {
  const parts = token.split(".");
  if (parts.length !== 2) {
    return undefined;
  }
  const [body, signature] = parts as [string, string];
  const given = Buffer.from(signature, "base64url");
  const expected = mac(secret, body);
  if (
    given.toString("base64url") !== signature ||
    given.length !== expected.length ||
    !timingSafeEqual(given, expected)
  ) {
    return undefined;
  }
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  const payload = Payload.safeParse(json);
  if (!payload.success) {
    return undefined;
  }
  const { persona, svc: issuedFor, exp } = payload.data;
  return issuedFor === svc && nowMs < exp ? persona : undefined;
}
