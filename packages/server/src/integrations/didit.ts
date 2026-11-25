import { createHmac, timingSafeEqual } from "node:crypto";

const BASE = "https://verification.didit.me/v3";
const TIMEOUT_MS = 10_000;
/** Didit's freshness window for X-Timestamp. */
export const DIDIT_MAX_SKEW_S = 300;

export interface DiditCredentials {
  apiKey: string;
  workflowId: string;
}

async function call<T>(
  apiKey: string,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const response = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok)
    throw new Error(`didit ${path} answered ${response.status}`);
  return (await response.json()) as T;
}

/** Starts a hosted verification (KTP + selfie + liveness per the workflow). */
export function createDiditSession(
  credentials: DiditCredentials,
  input: { vendorData: string; callback: string },
): Promise<{ session_id: string; url: string; status: string }> {
  return call(credentials.apiKey, "/session/", {
    method: "POST",
    body: JSON.stringify({
      workflow_id: credentials.workflowId,
      vendor_data: input.vendorData,
      callback: input.callback,
      language: "id",
    }),
  });
}

export interface DiditIdVerification {
  status?: string;
  full_name?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  personal_number?: string | null;
  document_number?: string | null;
  document_type?: string | null;
}

export interface DiditDecision {
  session_id: string;
  status: string;
  vendor_data?: string | null;
  id_verifications?: DiditIdVerification[];
}

export function getDiditDecision(
  apiKey: string,
  sessionId: string,
): Promise<DiditDecision> {
  return call(apiKey, `/session/${encodeURIComponent(sessionId)}/decision/`);
}

/** The verified name and national id (NIK) of an approved decision, or null. */
export function identityOf(
  decision: Pick<DiditDecision, "id_verifications">,
): { name: string; nik: string } | null {
  const id =
    decision.id_verifications?.find((row) => row.status === "Approved") ??
    decision.id_verifications?.[0];
  const name =
    id?.full_name ?? [id?.first_name, id?.last_name].filter(Boolean).join(" ");
  // KTP's NIK is the document's primary number; `personal_number` is only
  // filled when a country prints a national id distinct from the document
  // number (Didit data models), so document_number comes first.
  const nik = id?.document_number ?? id?.personal_number ?? "";
  return name ? { name, nik } : null;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .map((key) => [key, sortKeys((value as Record<string, unknown>)[key])]),
    );
  }
  return value;
}

/** Didit's V2 canonical form: keys sorted recursively, compact, Unicode kept. */
export function diditCanonicalJson(raw: string): string {
  return JSON.stringify(sortKeys(JSON.parse(raw)));
}

function hmacHex(secret: string, text: string): Buffer {
  return Buffer.from(
    createHmac("sha256", secret).update(text, "utf8").digest("hex"),
  );
}

function same(expected: Buffer, header: string | undefined): boolean {
  if (!header) return false;
  const given = Buffer.from(header.trim().toLowerCase());
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Checks a Didit webhook: X-Timestamp within five minutes, and an HMAC-SHA256
 * (hex) match on X-Signature-V2 (canonical JSON) or X-Signature (raw body).
 */
export function verifyDiditWebhook(input: {
  secret: string;
  rawBody: string;
  header: (name: string) => string | undefined;
  nowS: number;
}): boolean {
  const timestamp = Number(input.header("x-timestamp"));
  if (
    !Number.isFinite(timestamp) ||
    Math.abs(input.nowS - timestamp) > DIDIT_MAX_SKEW_S
  ) {
    return false;
  }
  let canonical: string;
  try {
    canonical = diditCanonicalJson(input.rawBody);
  } catch {
    return false;
  }
  const v2 = hmacHex(input.secret, canonical);
  const raw = hmacHex(input.secret, input.rawBody);
  return (
    same(v2, input.header("x-signature-v2")) ||
    same(raw, input.header("x-signature"))
  );
}
