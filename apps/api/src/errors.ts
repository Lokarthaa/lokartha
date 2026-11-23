import type { ProofRejectReason } from "@lokartha/shared";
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

/** The reasons the proof verifier rejects with; each is sent as a 422 code. */
const PROOF_REJECT_REASONS = [
  "MALFORMED",
  "UNKNOWN_PROVIDER",
  "IDENTIFIER_MISMATCH",
  "BAD_SIGNATURE",
  "UNTRUSTED_WITNESS",
  "WRONG_APPLICATION",
  "WRONG_APPLICANT",
  "STALE",
  "FUTURE_TIMESTAMP",
  "MALFORMED_DATA",
  "INCOMPLETE",
] as const satisfies readonly ProofRejectReason[];

// Compile error here: a verifier reason is missing from the list above.
type MissingReason = Exclude<
  ProofRejectReason,
  (typeof PROOF_REJECT_REASONS)[number]
>;
const proofReasonsComplete: [MissingReason] extends [never] ? true : never =
  true;
void proofReasonsComplete;

/**
 * Every `{ error: CODE }` the API can answer with. A test scans the sources so
 * a new code cannot be thrown without being listed here.
 */
export const API_ERROR_CODES = [
  "ALREADY_MEMBER",
  "APPROVAL_EXPIRED",
  "APPROVAL_SIGNER_MISMATCH",
  "APPROVAL_TOO_OLD",
  "APPROVAL_USED",
  "ATTESTATIONS_PENDING",
  "CONSENT_ACTIVE",
  "CONSENT_REQUIRED",
  "DECISION_OUT_OF_BOUNDS",
  "DEPOSIT_DUPLICATE",
  "EKYC_FAILED",
  "EKYC_REQUIRED",
  "FEATURES_CHANGED",
  "FEATURES_REQUIRED",
  "GRADE_D",
  "INCOMPLETE_BANK_EVIDENCE",
  "INCOMPLETE_QRIS_EVIDENCE",
  "INSUFFICIENT_BALANCE",
  "INTERNAL",
  "INVALID_REQUEST",
  "INVALID_STATUS",
  "LOAN_EXCEEDS_POOL_SHARE",
  "NOT_FOUND",
  "NO_MATCHING_ONCHAIN_EVENT",
  "OVERRIDE_REASON_REQUIRED",
  "PAUSE_TX_USED",
  "PAYLOAD_TOO_LARGE",
  "PHOTO_NOT_CAMERA",
  "POOL_EXISTS",
  "POOL_CASH_INSUFFICIENT",
  "POOL_NOT_READY",
  "POOL_PAUSED",
  "PROOF_REUSED",
  "RATE_LIMITED",
  "RECOVERY_COOLDOWN",
  "RECOVERY_PENDING",
  "RECOVERY_TX_USED",
  "REPAYMENT_EXCEEDS_DUE",
  "SCORE_LOCKED",
  "SCORE_NOT_SIGNABLE",
  "SCORE_REQUIRED",
  "SIGNER_WALLET_MISSING",
  "SIM_CHAIN_OUT_OF_SYNC",
  "SIM_CLOCK_DISABLED",
  "SLUG_TAKEN",
  "STALE_DATA",
  "UNAUTHENTICATED",
  "UNSUPPORTED_MEDIA_TYPE",
  "WALLET_BOUND",
  "WITHDRAWAL_EXCEEDS_IDLE_CASH",
  ...PROOF_REJECT_REASONS,
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];
