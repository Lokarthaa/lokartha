import { z } from "zod";
import type { ProofRejectReason } from "../proofs";

/**
 * Every `{ error: CODE }` the API can answer with, and the HTTP statuses it
 * answers each with. A test in the API scans its sources, so a new code cannot
 * be thrown without being listed here.
 */
export const API_ERROR_CODES = {
  ALREADY_MEMBER: [409],
  APPROVAL_EXPIRED: [409],
  APPROVAL_SIGNER_MISMATCH: [422],
  APPROVAL_TOO_OLD: [409],
  APPROVAL_USED: [409],
  ATTESTATIONS_PENDING: [409],
  CONSENT_ACTIVE: [409],
  CONSENT_REQUIRED: [409],
  DECISION_OUT_OF_BOUNDS: [422],
  DEPOSIT_DUPLICATE: [409],
  EKYC_FAILED: [422],
  EKYC_REQUIRED: [409],
  FEATURES_CHANGED: [409],
  FEATURES_REQUIRED: [409],
  GRADE_D: [422],
  INCOMPLETE_BANK_EVIDENCE: [422],
  INCOMPLETE_QRIS_EVIDENCE: [422],
  INSUFFICIENT_BALANCE: [409],
  INTERNAL: [500],
  INVALID_REQUEST: [400, 422],
  INVALID_STATUS: [409],
  LOAN_EXCEEDS_POOL_SHARE: [409],
  NOT_FOUND: [404],
  NO_MATCHING_ONCHAIN_EVENT: [422],
  OVERRIDE_REASON_REQUIRED: [422],
  PAUSE_TX_USED: [409],
  PAYLOAD_TOO_LARGE: [413],
  PHOTO_NOT_CAMERA: [422],
  POOL_EXISTS: [409],
  POOL_CASH_INSUFFICIENT: [409],
  POOL_NOT_READY: [409],
  POOL_PAUSED: [409],
  PROOF_REUSED: [409],
  RATE_LIMITED: [429],
  RECONCILIATION_ALARM_RESOLVED: [409],
  RECOVERY_COOLDOWN: [409],
  RECOVERY_PENDING: [409],
  RECOVERY_TX_USED: [409],
  REPAYMENT_EXCEEDS_DUE: [422],
  SCENARIO_DISABLED: [404],
  SCORE_LOCKED: [409],
  SCORE_NOT_SIGNABLE: [422],
  SCORE_REQUIRED: [409],
  SIGNER_WALLET_MISSING: [422],
  SIM_CHAIN_OUT_OF_SYNC: [502],
  SIM_CLOCK_DISABLED: [404],
  SLUG_TAKEN: [409],
  STALE_DATA: [409, 422],
  UNAUTHENTICATED: [401],
  UNSUPPORTED_MEDIA_TYPE: [415],
  WALLET_BOUND: [409],
  WITHDRAWAL_EXCEEDS_IDLE_CASH: [409],
  // The reasons the proof verifier rejects with; a verifier reason missing here is a compile error.
  MALFORMED: [422],
  UNKNOWN_PROVIDER: [422],
  IDENTIFIER_MISMATCH: [422],
  BAD_SIGNATURE: [422],
  UNTRUSTED_WITNESS: [422],
  WRONG_APPLICATION: [422],
  WRONG_APPLICANT: [422],
  STALE: [422],
  FUTURE_TIMESTAMP: [422],
  MALFORMED_DATA: [422],
  INCOMPLETE: [422],
} as const satisfies Readonly<Record<string, readonly number[]>> &
  Readonly<Record<ProofRejectReason, readonly number[]>>;

export type ApiErrorCode = keyof typeof API_ERROR_CODES;

/** The body of every error response. */
export const ApiErrorBody = z.strictObject({
  error: z.enum(
    Object.keys(API_ERROR_CODES) as [ApiErrorCode, ...ApiErrorCode[]],
  ),
});
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;
