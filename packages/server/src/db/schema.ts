import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const id = () => uuid("id").primaryKey().defaultRandom();
const createdAt = () =>
  timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const SEGMENTS = ["micro", "small"] as const;
export const LOAN_STATUSES = [
  "under_review",
  "awaiting_funding",
  "active",
  "repaid",
  "defaulted",
  "rejected",
] as const;
export const INSTALLMENT_STATUSES = ["due", "paid", "superseded"] as const;
export const LOAN_EVENT_KINDS = [
  "decided",
  "funded",
  "disbursed",
  "reminder",
  "field_visit",
  "reschedule",
  "recondition",
  "restructure",
  "default",
  "repaid",
  "payout_failed",
] as const;
export const CAPITAL_KINDS = [
  "deposit",
  "withdraw",
  "allocate",
  "return",
  "cover_loss",
] as const;
export const SENIOR_LEDGER_KINDS = [
  "deposit",
  "withdraw",
  "fund",
  "repay",
  "loss",
  "loss_covered",
] as const;
export const NEOBANK_KINDS = [
  "disbursement",
  "qris_sale",
  "installment",
  "topup",
] as const;

export const KOPERASI_ROLES = [
  "borrower",
  "koperasi_officer",
  "koperasi_manager",
  "koperasi_supervisor",
  "member",
] as const;
export const MEMBERSHIP_STATUSES = ["pending", "active"] as const;
/** The one side an account uses on the direct market; chosen once, never changed by the user. */
export const ACCOUNT_ROLES = ["borrower", "lender"] as const;
export type AccountRole = (typeof ACCOUNT_ROLES)[number];
export const CONSENT_KINDS = [
  "cashflow_scoring",
  "credit_history_review",
] as const;
export const APPLICATION_STATUSES = [
  "draft",
  "submitted",
  "under_review",
  "approved",
  "rejected",
  "cancelled",
  "active",
] as const;
export const COMMITMENT_KINDS = [
  "application",
  "consent",
  "feature",
  "decision",
  "terms",
] as const;
/** The evidence kinds put on chain; iDeb never is. */
export const ATTESTED_KINDS = ["bank", "qris", "payroll"] as const;
export const PROOF_KINDS = ["bank", "qris", "payroll", "ideb"] as const;
/** What a Reclaim session can prove: the proof kinds plus the e-Faktur invoice. */
export const RECLAIM_SESSION_KINDS = [...PROOF_KINDS, "invoice"] as const;
/** Which verifier accepted a proof: the registry's `verifierKind` 0 (dev witness) or 1 (Reclaim). */
export const VERIFIER_KIND_DEV = 0;
export const VERIFIER_KIND_RECLAIM = 1;
export type VerifierKind =
  | typeof VERIFIER_KIND_DEV
  | typeof VERIFIER_KIND_RECLAIM;
export const KYC_STATUSES = ["pending", "verified", "failed"] as const;
export const RELAYER_SENDERS = [
  "relayer",
  "attestor",
  "scorer",
  "bridge",
] as const;
export const RELAYER_JOB_STATUSES = [
  "queued",
  // Signed and stored, not yet known to be broadcast.
  "sending",
  "sent",
  "confirmed",
  "reverted",
  "failed",
  // A call that reverted after an earlier attempt failed to reach the node;
  // a person must check it before it is requeued.
  "needs_reconcile",
] as const;

const inList = (column: string, values: readonly string[]) =>
  sql.raw(`"${column}" in (${values.map((v) => `'${v}'`).join(", ")})`);

export const users = pgTable(
  "users",
  {
    id: id(),
    privyDid: text("privy_did").notNull().unique(),
    isAdmin: boolean("is_admin").notNull().default(false),
    // EIP-55 checksummed, set once by a signed challenge (never replaced by the user).
    walletAddress: text("wallet_address"),
    walletBoundAt: timestamp("wallet_bound_at", { withTimezone: true }),
    // The user's Lokartha wallet (Privy embedded): the saldo is the IDRX it
    // holds. Set once by a signed challenge, like `wallet_address`.
    saldoAddress: text("saldo_address"),
    // Borrower or lender, set once on the first sign-in; null until chosen.
    role: text("role"),
    roleSetAt: timestamp("role_set_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "users_role_check",
      sql`${t.role} IS NULL OR ${t.role} IN ('borrower', 'lender')`,
    ),
    // One user per address, whatever the casing it was written in.
    uniqueIndex("users_wallet_address_lower_key").on(
      sql`lower(${t.walletAddress})`,
    ),
    uniqueIndex("users_saldo_address_lower_key").on(
      sql`lower(${t.saldoAddress})`,
    ),
  ],
);

/** One-time messages a user signs with their wallet to bind it to the account. */
export const walletChallenges = pgTable(
  "wallet_challenges",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    nonce: text("nonce").notNull().unique(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("wallet_challenges_user_idx").on(t.userId, t.createdAt)],
);

export const koperasi = pgTable("koperasi", {
  id: id(),
  name: text("name").notNull(),
  slug: text("slug").notNull().unique(),
  poolAddress: text("pool_address").unique(),
  governanceAddress: text("governance_address").unique(),
  dsrLimitBps: integer("dsr_limit_bps").notNull().default(3500),
  createdAt: createdAt(),
});

/**
 * Salted commitments of a koperasi that go on chain (the withdrawal account
 * reference). The salt is stored encrypted and never leaves the database.
 */
export const koperasiCommitments = pgTable(
  "koperasi_commitments",
  {
    id: id(),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    kind: text("kind").notNull(),
    saltEnc: text("salt_enc").notNull(),
    commitment: text("commitment").notNull(),
    preimageHash: text("preimage_hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("koperasi_commitments_koperasi_kind_key").on(t.koperasiId, t.kind),
  ],
);

/**
 * The `createPool` transactions prepared for a koperasi. `args_hashes` holds
 * the keccak256 of each one's calldata: the admin's own transaction is
 * accepted only if it carries exactly one of these calls. `tx_hash` is set
 * once that transaction is accepted.
 */
export const poolProvisioning = pgTable("pool_provisioning", {
  id: id(),
  koperasiId: uuid("koperasi_id")
    .notNull()
    .unique()
    .references(() => koperasi.id),
  // Every call prepared for this koperasi, as keccak256 of its calldata: the
  // call the admin sends may be any of them, not only the latest.
  argsHashes: jsonb("args_hashes").$type<string[]>().notNull().default([]),
  txHash: text("tx_hash"),
  createdAt: createdAt(),
});

export const koperasiMembers = pgTable(
  "koperasi_members",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    role: text("role").notNull(),
    status: text("status").notNull().default("pending"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("koperasi_members_user_koperasi_role_key").on(
      t.userId,
      t.koperasiId,
      t.role,
    ),
    check("koperasi_members_role_check", inList("role", KOPERASI_ROLES)),
    check(
      "koperasi_members_status_check",
      inList("status", MEMBERSHIP_STATUSES),
    ),
  ],
);

export const borrowers = pgTable(
  "borrowers",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    applicantRef: text("applicant_ref").notNull().unique(),
    businessName: text("business_name"),
    businessType: text("business_type"),
    address: text("address"),
    createdAt: createdAt(),
  },
  (t) => [
    unique("borrowers_user_koperasi_key").on(t.userId, t.koperasiId),
    check(
      "borrowers_applicant_ref_check",
      sql`${t.applicantRef} ~ '^[A-Za-z0-9_-]{8,64}$'`,
    ),
  ],
);

export const kycDocuments = pgTable(
  "kyc_documents",
  {
    id: id(),
    borrowerId: uuid("borrower_id")
      .notNull()
      .references(() => borrowers.id),
    ekycNameEnc: text("ekyc_name_enc").notNull(),
    nikEnc: text("nik_enc").notNull(),
    status: text("status").notNull(),
    fixtureId: text("fixture_id"),
    createdAt: createdAt(),
  },
  (t) => [
    // One current eKYC result per borrower.
    unique("kyc_documents_borrower_key").on(t.borrowerId),
    check("kyc_documents_status_check", inList("status", KYC_STATUSES)),
  ],
);

export const consents = pgTable(
  "consents",
  {
    id: id(),
    borrowerId: uuid("borrower_id")
      .notNull()
      .references(() => borrowers.id),
    kind: text("kind").notNull(),
    scope: jsonb("scope").notNull(),
    textVersion: text("text_version").notNull(),
    grantedAt: timestamp("granted_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  () => [check("consents_kind_check", inList("kind", CONSENT_KINDS))],
);

export const applications = pgTable(
  "applications",
  {
    id: id(),
    borrowerId: uuid("borrower_id")
      .notNull()
      .references(() => borrowers.id),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    applicationRef: text("application_ref").notNull().unique(),
    amount: bigint("amount", { mode: "number" }).notNull(),
    /**
     * Whole months, one installment a month (3 to 36). A small-segment (bullet) application
     * keeps the days of its invoice term in `tenor_days`; its months are only a floor of 3.
     */
    tenorMonths: integer("tenor_months").notNull(),
    /** PRD segment: micro (cash-flow loan) or small (invoice financing). */
    segment: text("segment").notNull().default("micro"),
    /** Tenor in days (PRD §2): 30 * months for micro (90 to 1080), 30 to 180 for small. */
    tenorDays: integer("tenor_days"),
    purpose: text("purpose").notNull(),
    applicationDate: date("application_date", { mode: "string" }).notNull(),
    status: text("status").notNull().default("draft"),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "applications_tenor_months_check",
      sql`${t.tenorMonths} between 3 and 36`,
    ),
    check("applications_segment_check", inList("segment", SEGMENTS)),
    check(
      "applications_tenor_days_check",
      sql`${t.tenorDays} is null or ${t.tenorDays} between 14 and 1080`,
    ),
    check("applications_amount_check", sql`${t.amount} > 0`),
    check(
      "applications_application_ref_check",
      sql`${t.applicationRef} ~ '^[A-Za-z0-9_-]{8,64}$'`,
    ),
    check("applications_status_check", inList("status", APPLICATION_STATUSES)),
    // Target of `loans_application_fk`.
    unique("applications_loan_key").on(
      t.id,
      t.koperasiId,
      t.borrowerId,
      t.segment,
    ),
  ],
);

/**
 * The salted commitments of an application that go on chain. The salt is kept
 * encrypted and never leaves the database; `preimage_hash` is the unsalted
 * hash of what was committed, kept to prove the preimage later.
 */
export const chainCommitments = pgTable(
  "chain_commitments",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id),
    kind: text("kind").notNull(),
    saltEnc: text("salt_enc").notNull(),
    commitment: text("commitment").notNull(),
    preimageHash: text("preimage_hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("chain_commitments_application_kind_key").on(
      t.applicationId,
      t.kind,
    ),
    check("chain_commitments_kind_check", inList("kind", COMMITMENT_KINDS)),
  ],
);

export const sourceProofs = pgTable(
  "source_proofs",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id),
    kind: text("kind").notNull(),
    month: text("month"),
    claimIdentifier: text("claim_identifier").notNull().unique(),
    nullifier: text("nullifier").notNull().unique(),
    witness: text("witness").notNull(),
    verifierKind: smallint("verifier_kind")
      .$type<VerifierKind>()
      .notNull()
      .default(VERIFIER_KIND_DEV),
    proofTimestamp: timestamp("proof_timestamp", {
      withTimezone: true,
    }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check("source_proofs_kind_check", inList("kind", PROOF_KINDS)),
    check(
      "source_proofs_verifier_kind_check",
      sql`${t.verifierKind} in (${sql.raw(String(VERIFIER_KIND_DEV))}, ${sql.raw(String(VERIFIER_KIND_RECLAIM))})`,
    ),
  ],
);

export const sourceData = pgTable("source_data", {
  id: id(),
  sourceProofId: uuid("source_proof_id")
    .notNull()
    .references(() => sourceProofs.id),
  payloadEnc: text("payload_enc").notNull(),
  createdAt: createdAt(),
});

export const accountFingerprints = pgTable(
  "account_fingerprints",
  {
    id: id(),
    fingerprintHmac: text("fingerprint_hmac").notNull(),
    borrowerId: uuid("borrower_id")
      .notNull()
      .references(() => borrowers.id),
    createdAt: createdAt(),
  },
  (t) => [
    unique("account_fingerprints_hmac_borrower_key").on(
      t.fingerprintHmac,
      t.borrowerId,
    ),
    index("account_fingerprints_hmac_idx").on(t.fingerprintHmac),
  ],
);

export const extractedFeatures = pgTable("extracted_features", {
  id: id(),
  // One row per application: re-extraction replaces it.
  applicationId: uuid("application_id")
    .notNull()
    .unique()
    .references(() => applications.id),
  modelVersion: text("model_version").notNull(),
  outputHash: text("output_hash").notNull(),
  featuresEnc: text("features_enc").notNull(),
  createdAt: createdAt(),
});

export const icsInputs = pgTable("ics_inputs", {
  id: id(),
  applicationId: uuid("application_id")
    .notNull()
    .unique()
    .references(() => applications.id),
  input: jsonb("input").notNull(),
  createdAt: createdAt(),
});

export const creditScores = pgTable("credit_scores", {
  id: id(),
  // One recommendation per application: it is computed once and then reused.
  applicationId: uuid("application_id")
    .notNull()
    .unique()
    .references(() => applications.id),
  result: jsonb("result").notNull(),
  // Canonical hash of the ics_inputs row the result was scored from.
  inputHash: text("input_hash").notNull(),
  rulesVersion: text("rules_version").notNull(),
  rulesHash: text("rules_hash").notNull(),
  createdAt: createdAt(),
});

export const creditObservations = pgTable("credit_observations", {
  id: id(),
  applicationId: uuid("application_id")
    .notNull()
    .unique()
    .references(() => applications.id),
  observationsEnc: text("observations_enc").notNull(),
  createdAt: createdAt(),
});

export const idebReports = pgTable("ideb_reports", {
  id: id(),
  applicationId: uuid("application_id")
    .notNull()
    .references(() => applications.id),
  sourceProofId: uuid("source_proof_id").references(() => sourceProofs.id),
  verified: boolean("verified").notNull(),
  reportEnc: text("report_enc").notNull(),
  createdAt: createdAt(),
});

export const creditReviews = pgTable("credit_reviews", {
  id: id(),
  applicationId: uuid("application_id")
    .notNull()
    .references(() => applications.id),
  officerUserId: uuid("officer_user_id")
    .notNull()
    .references(() => users.id),
  dsrBps: integer("dsr_bps").notNull(),
  flags: jsonb("flags").notNull(),
  note: text("note").notNull(),
  overrideReason: text("override_reason"),
  signedAt: timestamp("signed_at", { withTimezone: true }).notNull(),
  signatureHash: text("signature_hash").notNull(),
});

export const auditLog = pgTable(
  "audit_log",
  {
    id: id(),
    actorUserId: uuid("actor_user_id").references(() => users.id),
    action: text("action").notNull(),
    objectType: text("object_type").notNull(),
    objectId: text("object_id").notNull(),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
    meta: jsonb("meta"),
  },
  (t) => [index("audit_log_action_object_idx").on(t.action, t.objectId)],
);

/**
 * The relayer's queue of contract transactions. `args` holds bigints as
 * decimal strings (restored with the ABI) and `receipt` a compact summary of
 * the confirmed transaction. Neither is ever shown to a client.
 */
export const relayerJobs = pgTable(
  "relayer_jobs",
  {
    id: id(),
    kind: text("kind").notNull(),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    sender: text("sender").notNull(),
    toAddress: text("to_address").notNull(),
    functionName: text("function_name").notNull(),
    // A symbolic name resolved to an ABI in code, never a raw ABI.
    abiRef: text("abi_ref").notNull(),
    args: jsonb("args").notNull(),
    applicationId: uuid("application_id").references(() => applications.id),
    koperasiId: uuid("koperasi_id").references(() => koperasi.id),
    status: text("status").notNull().default("queued"),
    // The signed transaction, stored before it is broadcast, so a retry sends
    // the very same bytes (and hash) instead of a second transaction.
    rawTx: text("raw_tx"),
    txHash: text("tx_hash"),
    // Hashes of earlier signed versions of the same call (replaced with
    // bumped fees), kept so a receipt for any of them is still found.
    supersededTxHashes: jsonb("superseded_tx_hashes")
      .$type<string[]>()
      .notNull()
      .default([]),
    nonce: integer("nonce"),
    attempts: integer("attempts").notNull().default(0),
    // Null means due now.
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    lastError: text("last_error"),
    receipt: jsonb("receipt"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("relayer_jobs_sender_check", inList("sender", RELAYER_SENDERS)),
    check("relayer_jobs_status_check", inList("status", RELAYER_JOB_STATUSES)),
    index("relayer_jobs_status_idx").on(t.status, t.createdAt),
  ],
);

/**
 * The on-chain attestation of one kind of assembled evidence (bank, qris or
 * payroll) of an application, made when its features are extracted. The
 * `nullifier` is an HMAC over the kind and the sorted claim identifiers used,
 * as bytes32 hex: the same evidence always gives the same row. It is also the
 * attestation id on chain; `attestation_id` is filled from the registry's
 * event once the job is confirmed. The commitment's salt is kept encrypted.
 */
export const attestations = pgTable(
  "attestations",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id),
    kind: text("kind").notNull(),
    attestationId: text("attestation_id").unique(),
    commitment: text("commitment").notNull(),
    saltEnc: text("salt_enc").notNull(),
    // Epoch seconds at 00:00 UTC of the day after the evidence period.
    periodEnd: integer("period_end").notNull(),
    nullifier: text("nullifier").notNull().unique(),
    relayerJobId: uuid("relayer_job_id").references(() => relayerJobs.id),
    createdAt: createdAt(),
  },
  (t) => [
    unique("attestations_application_kind_nullifier_key").on(
      t.applicationId,
      t.kind,
      t.nullifier,
    ),
    check("attestations_kind_check", inList("kind", ATTESTED_KINDS)),
  ],
);

const money = (name: string) => bigint(name, { mode: "number" });
const at = (name: string) => timestamp(name, { withTimezone: true });

/**
 * One financing per application (PRD §4–§7): the decision, the tranche split,
 * the waterfall counters and the lifecycle. Off-chain ledger until the
 * contracts carry tranches.
 */
export const loans = pgTable(
  "loans",
  {
    id: id(),
    applicationId: uuid("application_id").notNull().unique(),
    // Copies of the application's, kept for filtering; `loans_application_fk` keeps them equal.
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    borrowerId: uuid("borrower_id")
      .notNull()
      .references(() => borrowers.id),
    segment: text("segment").notNull(),
    status: text("status").notNull(),
    grade: text("grade").notNull(),
    decisionMode: text("decision_mode").notNull(),
    decidedBy: uuid("decided_by").references(() => users.id),
    decisionNote: text("decision_note"),
    checks: jsonb("checks").notNull().default({}),
    requested: money("requested").notNull(),
    creditLine: money("credit_line").notNull(),
    principal: money("principal").notNull(),
    aprBps: integer("apr_bps").notNull(),
    tenorDays: integer("tenor_days").notNull(),
    /** `monthly` (micro, 30-day months) or `bullet` (small, one payment at the end). */
    repayment: text("repayment").notNull(),
    juniorBps: integer("junior_bps").notNull(),
    juniorAmount: money("junior_amount").notNull(),
    seniorAmount: money("senior_amount").notNull(),
    seniorRateBps: integer("senior_rate_bps").notNull(),
    /** Fixed when the loan is made; a later change of term does not change it. */
    seniorOwed: money("senior_owed").notNull(),
    disbursedAt: at("disbursed_at"),
    closedAt: at("closed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    check("loans_status_check", inList("status", LOAN_STATUSES)),
    check("loans_segment_check", inList("segment", SEGMENTS)),
    index("loans_koperasi_idx").on(t.koperasiId, t.createdAt),
    foreignKey({
      name: "loans_application_fk",
      columns: [t.applicationId, t.koperasiId, t.borrowerId, t.segment],
      foreignColumns: [
        applications.id,
        applications.koperasiId,
        applications.borrowerId,
        applications.segment,
      ],
    }),
  ],
);

export const loanInstallments = pgTable(
  "loan_installments",
  {
    id: id(),
    loanId: uuid("loan_id")
      .notNull()
      .references(() => loans.id),
    seq: integer("seq").notNull(),
    dueDate: date("due_date", { mode: "string" }).notNull(),
    principal: money("principal").notNull(),
    interest: money("interest").notNull(),
    paid: money("paid").notNull().default(0),
    status: text("status").notNull().default("due"),
    paidAt: at("paid_at"),
  },
  (t) => [
    unique("loan_installments_loan_seq_key").on(t.loanId, t.seq),
    check(
      "loan_installments_status_check",
      inList("status", INSTALLMENT_STATUSES),
    ),
  ],
);

export const loanPayments = pgTable("loan_payments", {
  id: id(),
  loanId: uuid("loan_id")
    .notNull()
    .references(() => loans.id),
  amount: money("amount").notNull(),
  source: text("source").notNull(),
  seniorPart: money("senior_part").notNull(),
  juniorPart: money("junior_part").notNull(),
  createdAt: createdAt(),
});

export const loanEvents = pgTable(
  "loan_events",
  {
    id: id(),
    loanId: uuid("loan_id")
      .notNull()
      .references(() => loans.id),
    kind: text("kind").notNull(),
    note: text("note"),
    params: jsonb("params").notNull().default({}),
    actorUserId: uuid("actor_user_id").references(() => users.id),
    createdAt: createdAt(),
  },
  (_t) => [check("loan_events_kind_check", inList("kind", LOAN_EVENT_KINDS))],
);

/** The koperasi's first-loss (junior) capital, as a signed cash ledger. */
export const koperasiCapital = pgTable(
  "koperasi_capital",
  {
    id: id(),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    kind: text("kind").notNull(),
    amount: money("amount").notNull(),
    loanId: uuid("loan_id").references(() => loans.id),
    actorUserId: uuid("actor_user_id").references(() => users.id),
    createdAt: createdAt(),
  },
  (_t) => [check("koperasi_capital_kind_check", inList("kind", CAPITAL_KINDS))],
);

/** The Senior Pool: `cash` and `outstanding` deltas per event. */
export const seniorPoolLedger = pgTable(
  "senior_pool_ledger",
  {
    id: id(),
    kind: text("kind").notNull(),
    cash: money("cash").notNull(),
    outstanding: money("outstanding").notNull().default(0),
    userId: uuid("user_id").references(() => users.id),
    loanId: uuid("loan_id").references(() => loans.id),
    createdAt: createdAt(),
  },
  (_t) => [
    check("senior_pool_ledger_kind_check", inList("kind", SENIOR_LEDGER_KINDS)),
  ],
);

export const seniorPositions = pgTable("senior_positions", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id),
  shares: money("shares").notNull().default(0),
});

/** ERC-3525 credit tokens (PRD §3.3), recorded off-chain for now. */
export const sftTokens = pgTable("sft_tokens", {
  tokenId: integer("token_id").primaryKey().generatedAlwaysAsIdentity(),
  loanId: uuid("loan_id")
    .notNull()
    .unique()
    .references(() => loans.id),
  kind: text("kind").notNull(),
  slot: text("slot").notNull(),
  status: text("status").notNull().default("active"),
  createdAt: createdAt(),
});

/** Mock neobank virtual card (PRD §3.4). */
export const neobankAccounts = pgTable("neobank_accounts", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id),
  accountNumber: text("account_number").notNull().unique(),
  createdAt: createdAt(),
});

export const neobankTransactions = pgTable(
  "neobank_transactions",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind").notNull(),
    amount: money("amount").notNull(),
    loanId: uuid("loan_id").references(() => loans.id),
    note: text("note"),
    createdAt: createdAt(),
  },
  (_t) => [
    check("neobank_transactions_kind_check", inList("kind", NEOBANK_KINDS)),
  ],
);

/** Small-segment invoice or purchase order behind an application (PRD §6.2). */
export const invoices = pgTable("invoices", {
  applicationId: uuid("application_id")
    .primaryKey()
    .references(() => applications.id),
  number: text("number").notNull(),
  offTaker: text("off_taker").notNull(),
  amount: money("amount").notNull(),
  issueDate: date("issue_date", { mode: "string" }).notNull(),
  dueDays: integer("due_days").notNull(),
  verifiedAt: at("verified_at"),
  createdAt: createdAt(),
});

/** Business legality (NIB, NPWP, documents). Only file hashes are kept (UU PDP). */
export const businessLegal = pgTable("business_legal", {
  borrowerId: uuid("borrower_id")
    .primaryKey()
    .references(() => borrowers.id),
  nib: text("nib"),
  npwp: text("npwp"),
  memberNumber: text("member_number"),
  documents: jsonb("documents").notNull().default([]),
  updatedAt: at("updated_at").notNull().defaultNow(),
});

/** Borrowers declared in default with bad faith (PRD §7.2 level 4). */
export const blacklist = pgTable("blacklist", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id),
  loanId: uuid("loan_id").references(() => loans.id),
  reason: text("reason").notNull(),
  reportedAt: at("reported_at").notNull().defaultNow(),
});

/** The bank account a loan is paid out to via Xendit. The number is encrypted. */
export const payoutAccounts = pgTable("payout_accounts", {
  borrowerId: uuid("borrower_id")
    .primaryKey()
    .references(() => borrowers.id),
  bankCode: text("bank_code").notNull(),
  accountHolder: text("account_holder").notNull(),
  accountNumberEnc: text("account_number_enc").notNull(),
  /** Last four digits, for display. */
  accountLast4: text("account_last4").notNull(),
  updatedAt: at("updated_at").notNull().defaultNow(),
});

export const XENDIT_KINDS = ["payout", "qris"] as const;

/** Xendit payouts (disbursements) and QRIS payment requests (repayments). */
export const xenditTransactions = pgTable(
  "xendit_transactions",
  {
    id: id(),
    kind: text("kind").notNull(),
    loanId: uuid("loan_id")
      .notNull()
      .references(() => loans.id),
    referenceId: text("reference_id").notNull().unique(),
    xenditId: text("xendit_id"),
    amount: money("amount").notNull(),
    status: text("status").notNull(),
    qrString: text("qr_string"),
    failureCode: text("failure_code"),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("xendit_transactions_kind_check", inList("kind", XENDIT_KINDS)),
    index("xendit_transactions_loan_idx").on(t.loanId),
  ],
);

export const DIRECT_LOAN_STATUSES = [
  "verifying",
  "rejected",
  "open",
  "active",
  "repaid",
  "cancelled",
  "defaulted",
] as const;

/**
 * Where a loan's mirror on DirectLoanBook stands (docs/ONCHAIN.md). `none`:
 * not mirrored; `opening`: attestation and create queued; `skipped`: it cannot
 * be mirrored, `chain_error` says why. The rest follow the contract.
 */
export const DIRECT_CHAIN_STATUSES = [
  "none",
  "opening",
  "open",
  "active",
  "repaid",
  "cancelled",
  "defaulted",
  "skipped",
] as const;

/** What is financed: the business's cash flow (level 1), or one invoice (level 2). */
export const DIRECT_PRODUCTS = ["cashflow", "invoice"] as const;

export const DIRECT_IDENTITY_STATUSES = [
  "pending",
  "verified",
  "failed",
] as const;

/**
 * Level 1 lending: a business asks, proves its income with a bank statement,
 * is scored (PRD §4), then any other user funds it. No koperasi or contract is
 * involved: this is the record of who owes whom.
 */
export const directLoans = pgTable(
  "direct_loans",
  {
    id: id(),
    borrowerUserId: uuid("borrower_user_id")
      .notNull()
      .references(() => users.id),
    product: text("product").notNull().default("cashflow"),
    businessName: text("business_name").notNull(),
    purpose: text("purpose").notNull(),
    /** What the borrower asked for; `principal` is what the score allows. */
    requested: money("requested").notNull(),
    principal: money("principal").notNull(),
    /**
     * A cash-flow loan has no rate until matching sets it when the borrower
     * says yes, or else its first lender names one (750 to 1200 bps a year);
     * every later lender joins at it. An invoice loan is priced by its grade
     * when scored (PRD §4.2).
     */
    aprBps: integer("apr_bps"),
    /** The highest rate the borrower said they can pay; no rate goes above it. */
    maxAprBps: integer("max_apr_bps"),
    /** A cash-flow loan: 30 days a month of its term. An invoice: the days to its due date. */
    tenorDays: integer("tenor_days").notNull(),
    /** Days between installments: 30 for a cash-flow loan (monthly); older loans may differ. */
    installmentDays: integer("installment_days").notNull().default(7),
    status: text("status").notNull().default("verifying"),
    /** Random references a proof must carry, so it cannot serve another request. */
    applicationRef: text("application_ref")
      .notNull()
      .unique()
      .default(sql`replace(gen_random_uuid()::text, '-', '')`),
    applicantRef: text("applicant_ref")
      .notNull()
      .default(sql`replace(gen_random_uuid()::text, '-', '')`),
    /** Average business income per month from the proven statement; the statement itself is not kept. */
    monthlyIncome: money("monthly_income"),
    grade: text("grade"),
    score: integer("score"),
    /** DSCR of the sized principal, in basis points (1.3x = 13000). */
    dscrBps: integer("dscr_bps"),
    /** PRD §4 subscores the grade was made from. */
    subscores: jsonb("subscores").$type<{
      stability: number;
      cashflow: number;
      utility: number;
    }>(),
    rulesVersion: text("rules_version"),
    /** Why a scored request was refused: see `DirectRejectReason`. */
    rejectReason: text("reject_reason"),
    /** HMAC of the proven bank account, to spot one account used by two borrowers. */
    accountHmac: text("account_hmac"),
    /** The accepted proof's claim identifier: a proof counts once. */
    incomeClaimId: text("income_claim_id").unique(),
    verifiedAt: at("verified_at"),
    /** The borrower's yes to the offer. */
    acceptedAt: at("accepted_at"),
    /** When lenders first saw it; the funding window runs from here. */
    listedAt: at("listed_at"),
    fundedAt: at("funded_at"),
    closedAt: at("closed_at"),
    defaultedAt: at("defaulted_at"),
    /** The bytes32 id on DirectLoanBook: `loanIdOf(applicationRef)`. */
    chainLoanId: text("chain_loan_id"),
    /** The DirectLoanBook it was mirrored onto, so a redeploy never mixes books. */
    chainBook: text("chain_book"),
    /** The mirror's state; the database stays the record (docs/ONCHAIN.md). */
    chainStatus: text("chain_status").notNull().default("none"),
    /** Why the mirror was skipped, or the last call that reverted. */
    chainError: text("chain_error"),
    /** The score attestation the on-chain request was opened on (its nullifier). */
    chainAttestationId: text("chain_attestation_id"),
    /** The attestation's commitment salt, encrypted; it never goes on chain. */
    chainSaltEnc: text("chain_salt_enc"),
    // What `create` put on the book as due, in MockIDRX units (stage 3: an
    // invoice is repaid on chain with this one amount).
    chainTotalDue: text("chain_total_due"),
    // The share token contract of an invoice on InvoiceBook.
    chainToken: text("chain_token"),
    createdAt: createdAt(),
  },
  (t) => [
    check("direct_loans_status_check", inList("status", DIRECT_LOAN_STATUSES)),
    check(
      "direct_loans_chain_status_check",
      inList("chain_status", DIRECT_CHAIN_STATUSES),
    ),
    check("direct_loans_product_check", inList("product", DIRECT_PRODUCTS)),
    // One request being prepared or collecting money per borrower, even under
    // concurrent requests. Loans already funded do not count: a borrower may ask
    // again, and the lenders weigh the loans still running.
    uniqueIndex("direct_loans_one_unfinished")
      .on(t.borrowerUserId)
      .where(sql`"status" in ('verifying', 'open')`),
    index("direct_loans_status_idx").on(t.status),
    index("direct_loans_account_idx").on(t.accountHmac),
  ],
);

/**
 * The invoice an invoice loan finances, from its proof (PRD §6.2). The number
 * and tax ids are not kept: only an HMAC of them, so one invoice counts once.
 */
export const directInvoices = pgTable(
  "direct_invoices",
  {
    loanId: uuid("loan_id")
      .primaryKey()
      .references(() => directLoans.id),
    invoiceHmac: text("invoice_hmac").notNull(),
    buyerName: text("buyer_name").notNull(),
    amount: money("amount").notNull(),
    issueDate: date("issue_date", { mode: "string" }).notNull(),
    dueDate: date("due_date", { mode: "string" }).notNull(),
    /** How often the buyer had paid this seller in the statement's window. */
    buyerPayments: integer("buyer_payments").notNull(),
    claimId: text("claim_id").notNull().unique(),
    /** The account that confirmed or denied the invoice as its buyer. */
    buyerUserId: uuid("buyer_user_id").references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    check("direct_invoices_amount_check", sql`"amount" > 0`),
    index("direct_invoices_hmac_idx").on(t.invoiceHmac),
  ],
);

export const DIRECT_CONTRIBUTION_SOURCES = ["saldo", "wallet"] as const;

/** What each lender put into a loan; several may share one. */
export const directContributions = pgTable(
  "direct_contributions",
  {
    id: id(),
    loanId: uuid("loan_id")
      .notNull()
      .references(() => directLoans.id),
    lenderUserId: uuid("lender_user_id")
      .notNull()
      .references(() => users.id),
    amount: money("amount").notNull(),
    // "saldo": taken from the lender's Rupiah saldo (custody funds the book).
    // "wallet": the lender funded DirectLoanBook from their own wallet in `tx_hash`.
    source: text("source").notNull().default("saldo"),
    txHash: text("tx_hash").unique(),
    // The relayer job that puts a saldo share into the book for custody.
    chainJobKey: text("chain_job_key"),
    // An invoice share funded from a wallet: the share token it got (stage 3).
    tokenId: text("token_id"),
    // The wallet that funded a "wallet" share: the lender's own, or their
    // Lokartha saldo wallet (SALDO_ONCHAIN), whose returns are claimed for it.
    walletAddress: text("wallet_address"),
    // Set when that job was refused on chain: the share was given back to the
    // saldo and no longer counts.
    reversedAt: at("reversed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    check("direct_contributions_amount_check", sql`"amount" > 0`),
    check(
      "direct_contributions_source_check",
      inList("source", DIRECT_CONTRIBUTION_SOURCES),
    ),
    check(
      "direct_contributions_wallet_tx_check",
      sql`"source" = 'saldo' OR "tx_hash" IS NOT NULL`,
    ),
    index("direct_contributions_loan_idx").on(t.loanId),
    index("direct_contributions_lender_idx").on(t.lenderUserId),
  ],
);

/**
 * Room a wallet lender holds on a request while their wallet sends `fund`, so
 * nobody else (custody included) can take it in the meantime. It lapses at
 * `expires_at` and is used up by the verified share (`consumed_at`).
 */
export const directWalletReservations = pgTable(
  "direct_wallet_reservations",
  {
    id: id(),
    loanId: uuid("loan_id")
      .notNull()
      .references(() => directLoans.id),
    lenderUserId: uuid("lender_user_id")
      .notNull()
      .references(() => users.id),
    amount: money("amount").notNull(),
    /**
     * The yearly rate the wallet funds at, as the lender chose it or as the
     * loan already has it; null for an invoice. It never sets the loan's own
     * rate: only a recorded share does.
     */
    aprBps: integer("apr_bps"),
    expiresAt: at("expires_at").notNull(),
    consumedAt: at("consumed_at"),
    createdAt: createdAt(),
  },
  (t) => [
    check("direct_wallet_reservations_amount_check", sql`"amount" > 0`),
    index("direct_wallet_reservations_loan_idx").on(t.loanId),
  ],
);

export const MANDATE_MODES = ["auto", "manual"] as const;

/**
 * What a lender agreed to in advance (one per lender): the lowest rate they
 * accept on a loan, which grades and terms, how much per request and in all.
 * In `auto` mode the platform funds every match within it; in `manual` mode
 * each match waits for the lender's yes. Saved again on every change; pausing
 * stops new matches, those already made stand.
 */
export const lenderMandates = pgTable(
  "lender_mandates",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .unique()
      .references(() => users.id),
    /** Lowest yearly rate on the loan, in basis points; the platform fee comes out of it. */
    minAprBps: integer("min_apr_bps").notNull(),
    grades: text("grades").array().notNull(),
    maxPerLoan: money("max_per_loan").notNull(),
    minTenorDays: integer("min_tenor_days").notNull(),
    maxTenorDays: integer("max_tenor_days").notNull(),
    /** Everything this mandate may put in, over its life. */
    allocation: money("allocation").notNull(),
    mode: text("mode").notNull(),
    active: boolean("active").notNull().default(true),
    /** The lender read that their rate is a minimum and that nothing guarantees repayment. */
    acceptedAt: at("accepted_at").notNull(),
    /** SALDO_ONCHAIN, auto mode: the saldo wallet's permit to custody, up to `allocation`. */
    permitJobKey: text("permit_job_key"),
    permitDeadline: at("permit_deadline"),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("lender_mandates_mode_check", inList("mode", MANDATE_MODES)),
    check("lender_mandates_rate_check", sql`"min_apr_bps" > 0`),
    check(
      "lender_mandates_amounts_check",
      sql`"max_per_loan" > 0 and "allocation" > 0`,
    ),
    check(
      "lender_mandates_tenor_check",
      sql`"min_tenor_days" > 0 and "max_tenor_days" >= "min_tenor_days"`,
    ),
    index("lender_mandates_active_idx").on(t.active),
  ],
);

export const MATCH_STATUSES = [
  /** Manual mode: waiting for the lender's yes until `expires_at`. */
  "pending",
  /** Money on its way (a relayer job), or about to be taken from saldo. */
  "funding",
  "funded",
  "declined",
  "expired",
  /** The money could not be taken (saldo short, allowance used up). */
  "failed",
  /** The request closed before the money was taken, or gave it back. */
  "void",
] as const;

/** One mandate put to one request by matching, at the request's one rate. */
export const directMatches = pgTable(
  "direct_matches",
  {
    id: id(),
    loanId: uuid("loan_id")
      .notNull()
      .references(() => directLoans.id),
    mandateId: uuid("mandate_id")
      .notNull()
      .references(() => lenderMandates.id),
    lenderUserId: uuid("lender_user_id")
      .notNull()
      .references(() => users.id),
    amount: money("amount").notNull(),
    aprBps: integer("apr_bps").notNull(),
    /** The mandate's minimum when matched, to show why it was picked. */
    minAprBps: integer("min_apr_bps").notNull(),
    mode: text("mode").notNull(),
    status: text("status").notNull(),
    expiresAt: at("expires_at"),
    decidedAt: at("decided_at"),
    /** SALDO_ONCHAIN: the custody pull that moves the money. */
    jobKey: text("job_key"),
    createdAt: createdAt(),
  },
  (t) => [
    check("direct_matches_status_check", inList("status", MATCH_STATUSES)),
    check("direct_matches_mode_check", inList("mode", MANDATE_MODES)),
    check("direct_matches_amount_check", sql`"amount" > 0`),
    // One live match per lender and request.
    uniqueIndex("direct_matches_one_live")
      .on(t.loanId, t.lenderUserId)
      .where(sql`"status" in ('pending', 'funding', 'funded')`),
    index("direct_matches_lender_idx").on(t.lenderUserId),
    index("direct_matches_status_idx").on(t.status),
  ],
);

export const DIRECT_BOOK_TOKEN_HOLDERS = ["custody", "wallet"] as const;

/**
 * The InvoiceBook share tokens (ERC-3525) a mirrored invoice minted, from
 * verified receipts: custody's (saldo shares, held by the bridge) and those a
 * lender's wallet got. A token can be sold on: who holds it now is read from
 * the chain, never from here. `lender_user_id` is who funded it.
 */
export const directBookTokens = pgTable(
  "direct_book_tokens",
  {
    id: id(),
    loanId: uuid("loan_id")
      .notNull()
      .references(() => directLoans.id),
    tokenId: text("token_id").notNull().unique(),
    holder: text("holder").notNull(),
    lenderUserId: uuid("lender_user_id").references(() => users.id),
    units: text("units").notNull(),
    txHash: text("tx_hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "direct_book_tokens_holder_check",
      inList("holder", DIRECT_BOOK_TOKEN_HOLDERS),
    ),
    check(
      "direct_book_tokens_wallet_lender_check",
      sql`"holder" = 'custody' OR "lender_user_id" IS NOT NULL`,
    ),
    index("direct_book_tokens_loan_idx").on(t.loanId),
  ],
);

export const DIRECT_BOOK_ENTRY_KINDS = ["owed", "claimed", "refunded"] as const;

/**
 * Money of a wallet share that stays in DirectLoanBook for the lender to take
 * with their own wallet, never in their saldo. "owed": the lenders' part of a
 * repayment, as the database split it. "claimed" / "refunded": a verified
 * `claim` / `refund` transaction of the lender's wallet (amount in Rupiah,
 * `units` exactly as on chain).
 */
export const directBookEntries = pgTable(
  "direct_book_entries",
  {
    id: id(),
    loanId: uuid("loan_id")
      .notNull()
      .references(() => directLoans.id),
    lenderUserId: uuid("lender_user_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind").notNull(),
    amount: money("amount").notNull(),
    units: text("units"),
    txHash: text("tx_hash").unique(),
    // An invoice claim or refund is per share token (stage 3).
    tokenId: text("token_id"),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "direct_book_entries_kind_check",
      inList("kind", DIRECT_BOOK_ENTRY_KINDS),
    ),
    check("direct_book_entries_amount_check", sql`"amount" >= 0`),
    check(
      "direct_book_entries_tx_check",
      sql`"kind" = 'owed' OR "tx_hash" IS NOT NULL`,
    ),
    index("direct_book_entries_loan_idx").on(t.loanId),
    index("direct_book_entries_lender_idx").on(t.lenderUserId),
  ],
);

/** A user's Didit KTP check. The name and NIK are kept encrypted (UU PDP). */
export const directIdentities = pgTable(
  "direct_identities",
  {
    userId: uuid("user_id")
      .primaryKey()
      .references(() => users.id),
    status: text("status").notNull().default("pending"),
    nameEnc: text("name_enc"),
    nikEnc: text("nik_enc"),
    sessionId: text("session_id"),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "direct_identities_status_check",
      inList("status", DIRECT_IDENTITY_STATUSES),
    ),
  ],
);

export const WALLET_ENTRY_KINDS = [
  "topup",
  "fund",
  "refund",
  "disburse",
  "repay",
  "return",
  "withdraw",
  "reversal",
] as const;

/**
 * Every movement of wallet money, as a signed Rupiah amount. The balance is
 * the sum, never a stored column. `(transfer_id, kind)` makes a provider
 * callback count once.
 */
export const walletEntries = pgTable(
  "wallet_entries",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind").notNull(),
    amount: money("amount").notNull(),
    loanId: uuid("loan_id").references(() => directLoans.id),
    transferId: uuid("transfer_id").references(() => walletTransfers.id),
    createdAt: createdAt(),
  },
  (t) => [
    check("wallet_entries_kind_check", inList("kind", WALLET_ENTRY_KINDS)),
    unique("wallet_entries_transfer_kind_key").on(t.transferId, t.kind),
    index("wallet_entries_user_idx").on(t.userId, t.createdAt),
    index("wallet_entries_loan_idx").on(t.loanId),
  ],
);

export const WALLET_TRANSFER_KINDS = ["topup", "withdraw"] as const;
export const WALLET_TRANSFER_STATUSES = [
  "pending",
  "succeeded",
  "failed",
] as const;

/** A QRIS top-up or a bank withdrawal, as Xendit sees it. No full account number. */
export const walletTransfers = pgTable(
  "wallet_transfers",
  {
    id: id(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    kind: text("kind").notNull(),
    amount: money("amount").notNull(),
    status: text("status").notNull().default("pending"),
    referenceId: text("reference_id").notNull().unique(),
    providerId: text("provider_id"),
    qrString: text("qr_string"),
    bank: text("bank"),
    accountHolder: text("account_holder"),
    accountLast4: text("account_last4"),
    failureCode: text("failure_code"),
    // A signed pay-out's destination (account number, note), encrypted, kept
    // only while its IDRX is being burned; cleared once Xendit has the payout.
    payoutEnc: text("payout_enc"),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check("wallet_transfers_kind_check", inList("kind", WALLET_TRANSFER_KINDS)),
    check(
      "wallet_transfers_status_check",
      inList("status", WALLET_TRANSFER_STATUSES),
    ),
    index("wallet_transfers_user_idx").on(t.userId, t.createdAt),
  ],
);

export const directInstallments = pgTable(
  "direct_installments",
  {
    id: id(),
    loanId: uuid("loan_id")
      .notNull()
      .references(() => directLoans.id),
    seq: integer("seq").notNull(),
    dueDate: date("due_date", { mode: "string" }).notNull(),
    principal: money("principal").notNull(),
    interest: money("interest").notNull(),
    paid: money("paid").notNull().default(0),
  },
  (t) => [unique("direct_installments_loan_seq_key").on(t.loanId, t.seq)],
);

/**
 * A user's Telegram chat, for payment reminders. The link starts in the app
 * (a short-lived code) and is finished when the user sends that code to the bot.
 */
export const telegramLinks = pgTable("telegram_links", {
  userId: uuid("user_id")
    .primaryKey()
    .references(() => users.id),
  /** Sent to the bot as `/start <code>`; replaced each time the user asks for a new link. */
  code: text("code").notNull().unique(),
  codeExpiresAt: timestamp("code_expires_at", { withTimezone: true }).notNull(),
  chatId: text("chat_id").unique(),
  linkedAt: timestamp("linked_at", { withTimezone: true }),
  createdAt: createdAt(),
});

/** One late-payment reminder per installment per day late, so a repeated run never sends twice. */
export const lateReminders = pgTable(
  "late_reminders",
  {
    id: id(),
    installmentId: uuid("installment_id")
      .notNull()
      .references(() => directInstallments.id),
    dayLate: integer("day_late").notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("late_reminders_installment_day_key").on(t.installmentId, t.dayLate),
  ],
);

export const RECLAIM_PURPOSES = ["application", "direct"] as const;
export const RECLAIM_SESSION_STATUSES = [
  "pending",
  "success",
  "rejected",
  "error",
  "cancelled",
  "expired",
  "invalid",
] as const;

/**
 * A Reclaim Builder verification we started. Builder has one callback URL for
 * the whole organization, so this row is how a delivery finds its application
 * or request, and the only trusted source of the session id a result must
 * carry. `invalid` is a result that failed verification or intake.
 */
export const reclaimSessions = pgTable(
  "reclaim_sessions",
  {
    /** The Builder session id. */
    id: text("id").primaryKey(),
    purpose: text("purpose").notNull(),
    /** The application or the direct loan, by `purpose`. */
    targetId: uuid("target_id").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull().default("pending"),
    failureReason: text("failure_reason"),
    /** A direct request's verified proof, encrypted, while the other source is still missing. */
    proofEnc: text("proof_enc"),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [
    check(
      "reclaim_sessions_purpose_check",
      inList("purpose", RECLAIM_PURPOSES),
    ),
    check("reclaim_sessions_kind_check", inList("kind", RECLAIM_SESSION_KINDS)),
    check(
      "reclaim_sessions_status_check",
      inList("status", RECLAIM_SESSION_STATUSES),
    ),
    index("reclaim_sessions_target_idx").on(t.purpose, t.targetId),
  ],
);

export const POOL_RECONCILIATION_STATUSES = [
  "matched",
  "mismatched",
  // The chain could not be read, so nothing was compared.
  "unavailable",
] as const;
export type PoolReconciliationStatus =
  (typeof POOL_RECONCILIATION_STATUSES)[number];
export type PoolReconciliationReason =
  | "pool_empty_on_chain"
  | "book_differs"
  | "escrow_internal_differs"
  | "chain_unreachable";

/** One compared figure, in token units as decimal strings. */
export interface PoolReconciliationCheck {
  key: "cash" | "outstanding" | "escrow_internal";
  actualUnits: string;
  expectedUnits: string;
  differenceUnits: string;
  matched: boolean;
}

/**
 * The record of each check of a koperasi pool against the database's book,
 * published as it is. The app may only add rows.
 */
export const poolReconciliations = pgTable(
  "pool_reconciliations",
  {
    id: id(),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    poolAddress: text("pool_address").notNull(),
    status: text("status").notNull(),
    reason: text("reason"),
    blockNumber: text("block_number"),
    checks: jsonb("checks")
      .$type<PoolReconciliationCheck[]>()
      .notNull()
      .default([]),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "pool_reconciliations_status_check",
      inList("status", POOL_RECONCILIATION_STATUSES),
    ),
    index("pool_reconciliations_koperasi_idx").on(t.koperasiId, t.checkedAt),
    index("pool_reconciliations_checked_idx").on(t.checkedAt),
  ],
);

/** Where the on-chain copy of a koperasi loan stands (services/pool-chain.ts). */
export const POOL_LOAN_STAGES = [
  // startReview queued.
  "review",
  // The pool's deposits queued.
  "funding",
  "approving",
  "disbursing",
  "active",
  "repaid",
  "defaulted",
  "written_off",
] as const;
export const POOL_REQUEST_KINDS = [
  "approve",
  "restructure",
  "default",
] as const;
export const POOL_REQUEST_STATUSES = [
  "collecting",
  "submitted",
  "done",
  // Dropped after a refusal or expiry; its jobs no longer count.
  "replaced",
] as const;

/**
 * The on-chain copy of a koperasi loan on its `KoperasiPool` (POOL_ONCHAIN).
 * The `loans` row stays the record; this one only says how far the copy got.
 * `total_due_units` is what the contract will owe, in token units.
 */
export const poolLoans = pgTable(
  "pool_loans",
  {
    loanId: uuid("loan_id")
      .primaryKey()
      .references(() => loans.id),
    poolAddress: text("pool_address").notNull(),
    governanceAddress: text("governance_address").notNull(),
    chainLoanId: text("chain_loan_id").notNull(),
    stage: text("stage").notNull(),
    termMonths: integer("term_months").notNull(),
    totalDueUnits: text("total_due_units").notNull(),
    createdAt: createdAt(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (_t) => [check("pool_loans_stage_check", inList("stage", POOL_LOAN_STAGES))],
);

/**
 * One on-chain step of a koperasi loan that needs the signers' wallets. The
 * messages to sign and the call's arguments are fixed when it is made, so an
 * officer and a manager sign the very same thing.
 */
export const poolSignatureRequests = pgTable(
  "pool_signature_requests",
  {
    id: id(),
    loanId: uuid("loan_id")
      .notNull()
      .references(() => loans.id),
    kind: text("kind").notNull(),
    // The reschedule (loan_events) a restructure request copies.
    loanEventId: uuid("loan_event_id").references(() => loanEvents.id),
    status: text("status").notNull().default("collecting"),
    payload: jsonb("payload").notNull(),
    signatures: jsonb("signatures").notNull().default({}),
    // Epoch seconds, the deadline inside every message.
    deadline: money("deadline").notNull(),
    createdBy: uuid("created_by")
      .notNull()
      .references(() => users.id),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "pool_signature_requests_kind_check",
      inList("kind", POOL_REQUEST_KINDS),
    ),
    check(
      "pool_signature_requests_status_check",
      inList("status", POOL_REQUEST_STATUSES),
    ),
    index("pool_signature_requests_loan_idx").on(t.loanId, t.createdAt),
    // One open request per loan.
    uniqueIndex("pool_signature_requests_open_key")
      .on(t.loanId)
      .where(sql`status = 'collecting'`),
  ],
);
