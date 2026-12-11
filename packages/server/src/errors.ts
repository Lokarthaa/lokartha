import type { ProofRejectReason } from "@lokartha/shared";

/** An error that maps to a JSON `{ error: code }` response. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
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
  ...PROOF_REJECT_REASONS,
  "ALREADY_DECIDED",
  "ALREADY_MEMBER",
  "API_NOT_CONFIGURED",
  "APPROVAL_SIGNER_MISMATCH",
  "CONSENT_ACTIVE",
  "CONSENT_REQUIRED",
  "EKYC_FAILED",
  "EKYC_REQUIRED",
  "ESCALATION_LEVEL_TOO_LOW",
  "FEATURES_CHANGED",
  "FEATURES_REQUIRED",
  "FUNDING_EXCEEDED",
  "GROUP_LIABILITY_REQUIRED",
  "INCOMPLETE_BANK_EVIDENCE",
  "INCOMPLETE_QRIS_EVIDENCE",
  "INCOME_ALREADY_VERIFIED",
  "INSUFFICIENT_BALANCE",
  "INSUFFICIENT_USDC",
  "INTERNAL",
  "INVALID_REQUEST",
  "INVALID_SIGNATURE",
  "INVALID_TOKEN",
  "INVOICE_REQUIRED",
  "INVOICE_VERIFIED",
  "KYC_PROVIDER_DISABLED",
  "LOAN_ALREADY_OPEN",
  "LOAN_NOT_ACTIVE",
  "LOAN_NOT_OPEN",
  "LOAN_NOT_ON_CHAIN",
  "MATCH_NOT_PENDING",
  "NOT_FOUND",
  "NO_MATCHING_ONCHAIN_EVENT",
  "OVERRIDE_REASON_REQUIRED",
  "OWN_LOAN",
  "PAYLOAD_TOO_LARGE",
  "PAYMENT_PROVIDER_DISABLED",
  "PAYOUT_FAILED",
  "WALLET_NOT_BOUND",
  "SALDO_WALLET_NOT_BOUND",
  "SALDO_NOT_ONCHAIN",
  "SIGNATURE_REQUIRED",
  "LOAN_NOT_ONCHAIN_FIT",
  "LOAN_ON_CHAIN",
  "DEPOSIT_NOT_YOURS",
  "DEPOSIT_NOT_FOUND",
  "CHAIN_UNAVAILABLE",
  "CHAIN_APPLICATION_MISSING",
  "CHAIN_APR_MISMATCH",
  "CHAIN_ATTESTATION_MISSING",
  "CHAIN_BUSY",
  "CHAIN_NOTHING_TO_RETRY",
  "CHAIN_NOTHING_TO_SIGN",
  "CHAIN_NOT_LATE",
  "CHAIN_POOL_CASH",
  "CHAIN_POOL_CONCENTRATION",
  "CHAIN_RESTRUCTURE_LIMIT",
  "CHAIN_SIGNATURE_EXPIRED",
  "CHAIN_SIGNER_NOT_ON_POOL",
  "CHAIN_STATE_MISMATCH",
  "POOL_EXISTS",
  "POOL_LIQUIDITY_SHORT",
  "POOL_NOT_READY",
  "PROOF_PROVIDER_DISABLED",
  "PROOF_PORTAL_UNAVAILABLE",
  "SOURCE_FETCH_FAILED",
  "SOURCE_LINK_EXPIRED",
  "SOURCE_READING",
  "SOURCE_LINK_INVALID",
  "SOURCE_LINK_ORIGIN",
  "SOURCE_LINK_WRONG_SOURCE",
  "SOURCE_LINK_PATH",
  "SOURCE_LINK_NO_TOKEN",
  "PROOF_REUSED",
  "QUOTE_EXPIRED",
  "QUOTE_USED",
  "RATE_LIMITED",
  // A direct loan's yearly rate: another than the one its first lender set, or outside 750 to 1200 bps.
  "RATE_MISMATCH",
  "RATE_OUT_OF_RANGE",
  "RATE_UNAVAILABLE",
  "RESERVATION_REQUIRED",
  "SCORE_LOCKED",
  "SCORE_REQUIRED",
  "SECOND_SOURCE_REQUIRED",
  "SIGNER_WALLET_MISSING",
  "SLUG_TAKEN",
  "STALE_DATA",
  "ROLE_TAKEN",
  "TRANSFER_LIMIT",
  "QRIS_INVALID",
  "TX_NOT_YOURS",
  "TX_REVERTED",
  "UNAUTHENTICATED",
  "TERM_UNIT_MISMATCH",
  "UNSUPPORTED_MEDIA_TYPE",
  "USDC_KEPT_IN_SALDO",
  "USDC_SWAP_FAILED",
  "USDC_TRANSFER_FAILED",
  "USDC_UNAVAILABLE",
  "WALLET_BOUND",
  "WRONG_ROLE",
  "WRONG_SEGMENT",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];
