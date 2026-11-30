import { sql } from "drizzle-orm";
import {
  bigint,
  bigserial,
  boolean,
  check,
  date,
  index,
  integer,
  jsonb,
  numeric,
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

export const KOPERASI_ROLES = [
  "borrower",
  "koperasi_officer",
  "koperasi_manager",
  "koperasi_supervisor",
  "member",
] as const;
export const MEMBERSHIP_STATUSES = ["pending", "active"] as const;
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
  "repaid",
  "restructured",
  "defaulted",
  "written_off",
] as const;
/** The koperasi approvals an officer signs (the contract's `Action` names). */
export const APPROVAL_ACTIONS = [
  "StartReview",
  "Approve",
  "Reject",
  "Reverify",
  "Cancel",
  "Restructure",
  "MarkDefault",
  "WriteDown",
] as const;
/** Who signs an approval: the pool governance's `Officer` and `Manager` roles. */
export const SIGNER_KINDS = ["officer", "manager"] as const;
export const DECISION_KINDS = ["approve"] as const;
export const DECISION_STATUSES = ["open", "submitted", "superseded"] as const;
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
  // The transaction was mined and is ours, but the handler of its kind kept
  // throwing: nothing is held back (the nonce is spent), and a requeue runs
  // the handler again.
  "handler_failed",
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
    createdAt: createdAt(),
  },
  (t) => [
    // One user per address, whatever the casing it was written in.
    uniqueIndex("users_wallet_address_lower_key").on(
      sql`lower(${t.walletAddress})`,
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

export const koperasi = pgTable(
  "koperasi",
  {
    id: id(),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    poolAddress: text("pool_address").unique(),
    governanceAddress: text("governance_address").unique(),
    dsrLimitBps: integer("dsr_limit_bps").notNull().default(3500),
    /** The share of a day's QRIS sales the pool collects towards the loan, in basis points. */
    qrisSplitBps: integer("qris_split_bps").notNull().default(1000),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "koperasi_qris_split_bps_check",
      sql`${t.qrisSplitBps} between 0 and 10000`,
    ),
  ],
);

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
    /** 1 for the commitment the pool was created with; a change to the withdrawal account adds the next. */
    version: integer("version").notNull().default(1),
    /** The version the pool holds: a later one turns active only when its change is executed. */
    active: boolean("active").notNull().default(true),
    saltEnc: text("salt_enc").notNull(),
    commitment: text("commitment").notNull(),
    preimageHash: text("preimage_hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("koperasi_commitments_koperasi_kind_version_key").on(
      t.koperasiId,
      t.kind,
      t.version,
    ),
    uniqueIndex("koperasi_commitments_active_key")
      .on(t.koperasiId, t.kind)
      .where(sql`${t.active}`),
    check("koperasi_commitments_version_check", sql`${t.version} >= 1`),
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
    /** Encrypted `{ lat, lng }` of the business: location data is personal data. */
    businessLocationEnc: text("business_location_enc"),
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
    tenorWeeks: integer("tenor_weeks").notNull(),
    purpose: text("purpose").notNull(),
    applicationDate: date("application_date", { mode: "string" }).notNull(),
    status: text("status").notNull().default("draft"),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "applications_tenor_weeks_check",
      sql`${t.tenorWeeks} between 2 and 12`,
    ),
    check("applications_amount_check", sql`${t.amount} > 0`),
    check(
      "applications_application_ref_check",
      sql`${t.applicationRef} ~ '^[A-Za-z0-9_-]{8,64}$'`,
    ),
    check("applications_status_check", inList("status", APPLICATION_STATUSES)),
  ],
);

/**
 * The salted commitments of an application that go on chain. The salt is kept
 * encrypted and never leaves the database; `preimage_hash` is the unsalted
 * hash of what was committed, kept to prove the preimage later. The kinds
 * `feature` and `decision` can be committed again for another preimage, as a
 * new `version`; the highest version is the current one. The other kinds are
 * written once.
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
    // 1 for a write-once kind; `feature` and `decision` count up when their preimage changes.
    version: integer("version").notNull().default(1),
    commitment: text("commitment").notNull(),
    preimageHash: text("preimage_hash").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("chain_commitments_application_kind_version_key").on(
      t.applicationId,
      t.kind,
      t.version,
    ),
    check("chain_commitments_kind_check", inList("kind", COMMITMENT_KINDS)),
    // Only these kinds can be committed again.
    check(
      "chain_commitments_version_check",
      sql`${t.version} = 1 or ${t.kind} in ('feature', 'decision')`,
    ),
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

/**
 * The ICS score of an application. Only one is live at a time (the partial
 * unique index); a reverification request marks it `superseded_at`, which
 * makes the scoring service treat it as absent, so the application is scored
 * again from the evidence that follows. A superseded row stays as history.
 */
export const creditScores = pgTable(
  "credit_scores",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id),
    result: jsonb("result").notNull(),
    // Canonical hash of the ics_inputs row the result was scored from.
    inputHash: text("input_hash").notNull(),
    rulesVersion: text("rules_version").notNull(),
    rulesHash: text("rules_hash").notNull(),
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("credit_scores_live_application_key")
      .on(t.applicationId)
      .where(sql`${t.supersededAt} is null`),
  ],
);

/**
 * The ICS scores the SCORER key signed for the pool, one row per signature,
 * never changed. An application gets a new row when the latest one nears its
 * deadline or no longer matches its evidence; the latest row is the current
 * one. `score` holds the EIP-712 `Score` message with its bigints as decimal
 * strings, `attestation_ids` the ordered ids behind its `attestationsHash`,
 * `digest` what the factory computes from it and `nonce` the random uint256
 * the factory burns when the pool consumes the score. A superseded row is
 * never the current one.
 */
export const signedScores = pgTable(
  "signed_scores",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id),
    score: jsonb("score").notNull(),
    attestationIds: jsonb("attestation_ids").$type<string[]>().notNull(),
    signature: text("signature").notNull(),
    digest: text("digest").notNull(),
    nonce: text("nonce").notNull(),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    // Set when a reverification request replaced the score it was signed for.
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("signed_scores_application_idx").on(t.applicationId, t.createdAt),
  ],
);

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
  // The database's own clock, comparable with the time a score was stored.
  createdAt: createdAt(),
});

/**
 * An officer's field visit: the 5C form, the photo's metadata (the picture is
 * not stored here), and where the officer was, encrypted. Only the distance to
 * the business and the flags are read back out; a visit is never changed.
 */
export const fieldVisits = pgTable(
  "field_visits",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id),
    officerUserId: uuid("officer_user_id")
      .notNull()
      .references(() => users.id),
    form: jsonb("form").notNull(),
    photoMeta: jsonb("photo_meta").notNull(),
    /** Encrypted `{ lat, lng }` of the visit. */
    locationEnc: text("location_enc").notNull(),
    /** Metres from the business; null when the business has no location. */
    distanceM: integer("distance_m"),
    flags: jsonb("flags").$type<string[]>().notNull(),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("field_visits_application_idx").on(t.applicationId, t.createdAt),
    // Finds an earlier visit that used the same photo.
    index("field_visits_photo_sha256_idx").on(
      sql`(${t.photoMeta} ->> 'sha256')`,
    ),
  ],
);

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
    // The block time of the confirmed `record`: the registry's own recordedAt.
    recordedAt: timestamp("recorded_at", { withTimezone: true }),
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

/**
 * An approval the API prepared for an officer to sign: the exact values the
 * typed data holds. The signature is accepted only for a prepared row that is
 * unused and unexpired, once. `commitment` is the salted commitment that
 * `params_hash` covers (reject and reverify), null for the other actions.
 */
export const preparedApprovals = pgTable(
  "prepared_approvals",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id),
    action: text("action").notNull(),
    // The random uint256 of the typed data, as a decimal string.
    nonce: text("nonce").notNull(),
    paramsHash: text("params_hash").notNull(),
    commitment: text("commitment"),
    // Hash of the written reason, to hand the same unused preparation out again.
    reasonHash: text("reason_hash"),
    // The written reason of a reject, reverify or restructure, encrypted next to its hash.
    reasonEnc: text("reason_enc"),
    // What a restructure (`newWeeks`) or a write-down (`amount`, Rupiah) asks
    // for besides the reason; the typed data's params hash covers it.
    actionParams: jsonb("action_params").$type<{
      newWeeks?: number;
      amount?: number;
    }>(),
    // The role the signer signs as; an approval is verified against it.
    signerRole: text("signer_role").notNull().default("officer"),
    // The decision an Approve is prepared for; its params hash covers it.
    decisionId: uuid("decision_id").references(() => decisions.id),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("prepared_approvals_user_nonce_key").on(t.userId, t.nonce),
    check(
      "prepared_approvals_action_check",
      inList("action", APPROVAL_ACTIONS),
    ),
    check(
      "prepared_approvals_signer_role_check",
      inList("signer_role", SIGNER_KINDS),
    ),
  ],
);

/**
 * A koperasi approval whose signature the server verified against the
 * signer's bound wallet and their role on chain, kept as it was sent to the
 * pool. A signer's nonce is used once, here as on chain.
 */
export const signedApprovals = pgTable(
  "signed_approvals",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id),
    action: text("action").notNull(),
    signerUserId: uuid("signer_user_id")
      .notNull()
      .references(() => users.id),
    // EIP-55 checksummed.
    signerAddress: text("signer_address").notNull(),
    paramsHash: text("params_hash").notNull(),
    nonce: text("nonce").notNull(),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    signature: text("signature").notNull(),
    // Null while an Approve waits for the other signer.
    consumedByJobId: uuid("consumed_by_job_id").references(
      () => relayerJobs.id,
    ),
    signerRole: text("signer_role").notNull().default("officer"),
    decisionId: uuid("decision_id").references(() => decisions.id),
    // Set when the signer signed again because this signature ran out before the
    // decision was complete; the row stays as history.
    supersededAt: timestamp("superseded_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("signed_approvals_signer_nonce_key").on(t.signerAddress, t.nonce),
    check("signed_approvals_action_check", inList("action", APPROVAL_ACTIONS)),
    check(
      "signed_approvals_signer_role_check",
      inList("signer_role", SIGNER_KINDS),
    ),
    // One live signature per role for a decision.
    uniqueIndex("signed_approvals_decision_role_key")
      .on(t.decisionId, t.signerRole)
      .where(sql`${t.decisionId} is not null and ${t.supersededAt} is null`),
  ],
);

/** The pool-level actions the manager, supervisor and any signer approve (the contract's `Action` names). */
export const POOL_APPROVAL_ACTIONS = [
  "Withdraw",
  "CancelWithdrawal",
  "ProposeChange",
  "CancelChange",
  "CancelRecovery",
] as const;
/** What a pool-level approval is about: a withdrawal, a pending change or a recovery. */
export const POOL_SUBJECT_KINDS = ["withdrawal", "change", "recovery"] as const;
/** Who may sign a pool-level action: one role, any signer role, or a manager or a supervisor. */
export const POOL_REQUIRED_ROLES = [
  "manager",
  "supervisor",
  "any_signer",
  "manager_or_supervisor",
] as const;
/** The pool governance's signer roles, as a signature records the one its wallet holds. */
export const POOL_SIGNER_ROLES = ["officer", "manager", "supervisor"] as const;

/**
 * A pool-level approval the API prepared for a signer: the exact values the
 * typed data holds. `subject_id` names the withdrawal, change or recovery row
 * (kept without a foreign key: the three tables are different ones). `signer_role`
 * is the role the signer was asked to sign as. The only column the app role may
 * change afterwards is `used_at`.
 */
export const poolPreparedApprovals = pgTable(
  "pool_prepared_approvals",
  {
    id: id(),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    subjectKind: text("subject_kind").notNull(),
    subjectId: uuid("subject_id").notNull(),
    action: text("action").notNull(),
    signerUserId: uuid("signer_user_id")
      .notNull()
      .references(() => users.id),
    signerRole: text("signer_role").notNull(),
    // The typed data's `subject` and `paramsHash`, as built from the subject's row.
    subjectHex: text("subject_hex").notNull(),
    paramsHash: text("params_hash").notNull(),
    // The random uint256 of the typed data, as a decimal string.
    nonce: text("nonce").notNull(),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    usedAt: timestamp("used_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("pool_prepared_approvals_user_nonce_key").on(
      t.signerUserId,
      t.nonce,
    ),
    index("pool_prepared_approvals_subject_idx").on(t.subjectId, t.action),
    check(
      "pool_prepared_approvals_action_check",
      inList("action", POOL_APPROVAL_ACTIONS),
    ),
    check(
      "pool_prepared_approvals_subject_kind_check",
      inList("subject_kind", POOL_SUBJECT_KINDS),
    ),
    check(
      "pool_prepared_approvals_signer_role_check",
      inList("signer_role", POOL_REQUIRED_ROLES),
    ),
  ],
);

/**
 * A pool-level approval whose signature the server verified against the
 * signer's bound wallet and their role on chain. `signer_role` is the role the
 * wallet holds on chain. A signer's nonce is used once, here as on chain. Two
 * columns change, each once: `consumed_by_job_id`, when the pool call that
 * carries the signature is queued, and `voided_at`, when the subject is dropped
 * before any call carried it (no job exists to name).
 */
export const poolSignedApprovals = pgTable(
  "pool_signed_approvals",
  {
    id: id(),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    subjectKind: text("subject_kind").notNull(),
    subjectId: uuid("subject_id").notNull(),
    action: text("action").notNull(),
    signerUserId: uuid("signer_user_id")
      .notNull()
      .references(() => users.id),
    // EIP-55 checksummed.
    signerAddress: text("signer_address").notNull(),
    signerRole: text("signer_role").notNull(),
    subjectHex: text("subject_hex").notNull(),
    paramsHash: text("params_hash").notNull(),
    nonce: text("nonce").notNull(),
    deadline: timestamp("deadline", { withTimezone: true }).notNull(),
    signature: text("signature").notNull(),
    consumedByJobId: uuid("consumed_by_job_id").references(
      () => relayerJobs.id,
    ),
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    unique("pool_signed_approvals_signer_nonce_key").on(
      t.signerAddress,
      t.nonce,
    ),
    index("pool_signed_approvals_subject_idx").on(t.subjectId, t.action),
    check(
      "pool_signed_approvals_action_check",
      inList("action", POOL_APPROVAL_ACTIONS),
    ),
    check(
      "pool_signed_approvals_subject_kind_check",
      inList("subject_kind", POOL_SUBJECT_KINDS),
    ),
    check(
      "pool_signed_approvals_signer_role_check",
      inList("signer_role", POOL_SIGNER_ROLES),
    ),
  ],
);

/**
 * An officer's decision on an application. Only one is open at a time: a new
 * decision, a new signed score or a reverification supersedes the open one,
 * and an approval signed for a superseded decision is never sent. `principal`
 * is in rupiah. `commitment_id` and `signed_score_id` name the exact rows the
 * decision's on-chain commitment and score digest come from, and
 * `manager_required` is whether the principal was above the pool's single
 * approval limit when it was decided.
 */
export const decisions = pgTable(
  "decisions",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id),
    kind: text("kind").notNull(),
    principal: integer("principal").notNull(),
    termWeeks: integer("term_weeks").notNull(),
    reasonHash: text("reason_hash").notNull(),
    // The written reason, encrypted next to its hash (null for older rows).
    reasonEnc: text("reason_enc"),
    overrideReason: text("override_reason"),
    decidedBy: uuid("decided_by")
      .notNull()
      .references(() => users.id),
    commitmentId: uuid("commitment_id")
      .notNull()
      .references(() => chainCommitments.id),
    signedScoreId: uuid("signed_score_id")
      .notNull()
      .references(() => signedScores.id),
    managerRequired: boolean("manager_required").notNull(),
    status: text("status").notNull().default("open"),
    relayerJobId: uuid("relayer_job_id").references(() => relayerJobs.id),
    createdAt: createdAt(),
  },
  (t) => [
    check("decisions_kind_check", inList("kind", DECISION_KINDS)),
    check("decisions_status_check", inList("status", DECISION_STATUSES)),
    uniqueIndex("decisions_open_application_key")
      .on(t.applicationId, t.kind)
      .where(sql`${t.status} = 'open'`),
    index("decisions_application_idx").on(t.applicationId, t.createdAt),
  ],
);

/**
 * The terms a borrower confirmed for an approved loan. Written once: the
 * schedule is what the borrower saw, `terms_commitment_id` names the salted
 * commitment that went on chain, and `off_ramp_ref` is the salted commitment of
 * the borrower's disbursement account (its salt kept encrypted) that
 * `disburse` carries. Amounts are rupiah.
 */
export const loanTerms = pgTable("loan_terms", {
  id: id(),
  applicationId: uuid("application_id")
    .notNull()
    .unique()
    .references(() => applications.id),
  principal: integer("principal").notNull(),
  termWeeks: integer("term_weeks").notNull(),
  weeklyInstallment: integer("weekly_installment").notNull(),
  totalDue: integer("total_due").notNull(),
  schedule: jsonb("schedule").notNull(),
  askedForOtherFees: boolean("asked_for_other_fees").notNull(),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }).notNull(),
  termsCommitmentId: uuid("terms_commitment_id")
    .notNull()
    .references(() => chainCommitments.id),
  offRampRef: text("off_ramp_ref").notNull(),
  offRampSaltEnc: text("off_ramp_salt_enc").notNull(),
  createdAt: createdAt(),
});

export const FIAT_ACCOUNT_OWNERS = [
  "borrower",
  "koperasi",
  "koperasi_escrow",
] as const;
export const FIAT_LEDGER_KINDS = [
  "disbursement",
  "disbursement_escrow",
  "koperasi_deposit",
  "repayment_va",
  "repayment_qris",
  "sales_income",
  "sales_refund",
  "withdrawal",
  "withdrawal_escrow",
] as const;
export const REPAYMENT_SOURCES = ["va_manual", "qris_split"] as const;
export const REPAYMENT_STATUSES = ["minting", "settled", "rejected"] as const;
export const FIAT_DEPOSIT_STATUSES = [
  "pending",
  "settled",
  "rejected",
] as const;

/**
 * A play-money Rupiah account of a borrower, of a koperasi's virtual account
 * (`koperasi`) or of its escrow (`koperasi_escrow`, the account the pool's
 * tokens mirror). `balance` (rupiah) never goes below zero and only moves
 * together with a `fiat_ledger` row.
 */
export const fiatAccounts = pgTable(
  "fiat_accounts",
  {
    id: id(),
    ownerKind: text("owner_kind").notNull(),
    borrowerId: uuid("borrower_id")
      .unique()
      .references(() => borrowers.id),
    koperasiId: uuid("koperasi_id").references(() => koperasi.id),
    balance: bigint("balance", { mode: "number" }).notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [
    check(
      "fiat_accounts_owner_check",
      inList("owner_kind", FIAT_ACCOUNT_OWNERS),
    ),
    check("fiat_accounts_balance_check", sql`${t.balance} >= 0`),
    check(
      "fiat_accounts_one_owner_check",
      sql`(${t.ownerKind} = 'borrower' and ${t.borrowerId} is not null and ${t.koperasiId} is null) or (${t.ownerKind} in ('koperasi', 'koperasi_escrow') and ${t.koperasiId} is not null and ${t.borrowerId} is null)`,
    ),
    // A koperasi has one account of each kind.
    unique("fiat_accounts_owner_koperasi_unique").on(t.ownerKind, t.koperasiId),
  ],
);

/**
 * Every change of a Rupiah balance, append-only (a trigger rejects UPDATE and
 * DELETE). `amount` is signed and never zero: a credit is positive, a debit
 * negative. Each row cites the confirmed relayer job whose receipt carried the
 * event that justifies it, and an idempotency key that makes it happen once.
 * The legs of one job sum to zero, except the single credits whose cash
 * arrives from outside the ledger: a deposit (the bank, recorded in
 * `fiat_deposits`), a QRIS split (the shop's sales), `sales_income` (the rest
 * of those sales, credited to the borrower and recorded in `qris_sales`) and
 * `sales_refund` (a split the chain rejected, given back to the borrower).
 */
export const fiatLedger = pgTable(
  "fiat_ledger",
  {
    id: id(),
    // The order the rows were appended in (created_at ties inside a transaction).
    seq: bigserial("seq", { mode: "number" }).notNull(),
    accountId: uuid("account_id")
      .notNull()
      .references(() => fiatAccounts.id),
    kind: text("kind").notNull(),
    amount: bigint("amount", { mode: "number" }).notNull(),
    balanceAfter: bigint("balance_after", { mode: "number" }).notNull(),
    /** The confirmed job that justifies the entry; none for `sales_income` and `sales_refund`, which cite their own source. */
    relayerJobId: uuid("relayer_job_id").references(() => relayerJobs.id),
    /** The day's sales that `sales_income` credits; set for that kind only. */
    qrisSalesId: uuid("qris_sales_id")
      .unique()
      .references(() => qrisSales.id),
    /** The rejected split that `sales_refund` gives back to the borrower; set for that kind only, once per split. */
    repaymentId: uuid("repayment_id")
      .unique()
      .references(() => repayments.id),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    createdAt: createdAt(),
  },
  (t) => [
    check("fiat_ledger_kind_check", inList("kind", FIAT_LEDGER_KINDS)),
    check("fiat_ledger_amount_check", sql`${t.amount} <> 0`),
    check(
      "fiat_ledger_job_check",
      sql`(${t.kind} in ('sales_income', 'sales_refund')) = (${t.relayerJobId} is null)`,
    ),
    check(
      "fiat_ledger_sales_check",
      sql`(${t.kind} = 'sales_income') = (${t.qrisSalesId} is not null)`,
    ),
    check(
      "fiat_ledger_refund_check",
      sql`(${t.kind} = 'sales_refund') = (${t.repaymentId} is not null)`,
    ),
    // One leg per account for a job: a job moves each account once.
    unique("fiat_ledger_job_account_key").on(t.relayerJobId, t.accountId),
    index("fiat_ledger_account_idx").on(t.accountId, t.createdAt),
  ],
);

/**
 * One simulated day of a loan's QRIS sales (`gross`, whole rupiah): `split`
 * goes to the pool as a repayment and `income` is credited to the borrower's
 * account (`sales_income`). At most one row per loan and day, which is what
 * makes running a day twice change nothing. This path exists only on
 * simulation deployments: the sales are synthetic, so `gross` is bounded.
 */
export const qrisSales = pgTable(
  "qris_sales",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id),
    simDay: date("sim_day", { mode: "string" }).notNull(),
    gross: integer("gross").notNull(),
    split: integer("split").notNull(),
    income: integer("income").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique("qris_sales_application_day_key").on(t.applicationId, t.simDay),
    check(
      "qris_sales_amounts_check",
      sql`${t.split} >= 0 and ${t.income} >= 0 and ${t.gross} = ${t.split} + ${t.income}`,
    ),
    check("qris_sales_gross_check", sql`${t.gross} between 0 and 100000000`),
  ],
);

/**
 * A cash deposit to a koperasi's virtual account, recorded by its manager and
 * settled by an admin, who has it minted to the pool. `ref` is the bank's
 * reference and is never recorded twice.
 */
export const fiatDeposits = pgTable(
  "fiat_deposits",
  {
    id: id(),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    amount: bigint("amount", { mode: "number" }).notNull(),
    ref: text("ref").notNull().unique(),
    status: text("status").notNull().default("pending"),
    recordedBy: uuid("recorded_by")
      .notNull()
      .references(() => users.id),
    settleJobId: uuid("settle_job_id").references(() => relayerJobs.id),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    createdAt: createdAt(),
    /** When it was recorded by the app's clock (the simulated one, when the app runs it): what "held for a simulated day" counts from. Never changes. */
    recordedSimAt: timestamp("recorded_sim_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "fiat_deposits_status_check",
      inList("status", FIAT_DEPOSIT_STATUSES),
    ),
    check("fiat_deposits_amount_check", sql`${t.amount} > 0`),
  ],
);

/**
 * The simulated clock: one row whose offset is added to the system time. It
 * only moves forward (a trigger rejects a smaller offset), and only through
 * the admin route.
 */
export const simClock = pgTable(
  "sim_clock",
  {
    id: integer("id").primaryKey().default(1),
    offsetMs: bigint("offset_ms", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("sim_clock_single_row_check", sql`${t.id} = 1`),
    check("sim_clock_offset_check", sql`${t.offsetMs} >= 0`),
  ],
);

/**
 * A payment towards a loan. `va_manual` is the borrower paying from their
 * Rupiah account; `qris_split` is the share of a simulated day's QRIS sales
 * (at most one live one per loan and simulated day). Either one is minted to the pool
 * under `payment_ref` = `keccak256(utf8("repay:" + id))`, and the ledger moves
 * only when that job is confirmed: a `minting` payment holds nothing yet, but
 * a manual one counts against the borrower's available balance.
 */
export const repayments = pgTable(
  "repayments",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .references(() => applications.id),
    source: text("source").notNull(),
    amount: bigint("amount", { mode: "number" }).notNull(),
    paymentRef: text("payment_ref").notNull().unique(),
    status: text("status").notNull().default("minting"),
    relayerJobId: uuid("relayer_job_id").references(() => relayerJobs.id),
    simDay: integer("sim_day"),
    createdAt: createdAt(),
  },
  (t) => [
    check("repayments_source_check", inList("source", REPAYMENT_SOURCES)),
    check("repayments_status_check", inList("status", REPAYMENT_STATUSES)),
    check("repayments_amount_check", sql`${t.amount} > 0`),
    check(
      "repayments_sim_day_check",
      sql`(${t.source} = 'qris_split') = (${t.simDay} is not null)`,
    ),
    // One live split per loan and day: a rejected one is replaced, not blocked.
    uniqueIndex("repayments_qris_day_key")
      .on(t.applicationId, t.source, t.simDay)
      .where(sql`${t.source} = 'qris_split' and ${t.status} <> 'rejected'`),
    index("repayments_application_idx").on(t.applicationId, t.status),
  ],
);

/** Where a loan stands in collections, by its days past due. */
export const COLLECTION_STAGES = [
  "current",
  "reminder",
  "field_visit",
  "restructure_option",
  "late",
  "default_ready",
  "written_off",
] as const;

/** What a loan notification tells its borrower or officer. */
export const NOTIFICATION_KINDS = [
  "reminder_due_tomorrow",
  "reminder_overdue",
  "field_visit_task",
  "restructure_option",
  "default_ready",
] as const;

/** What a pool notification tells the signers of a koperasi. */
export const POOL_NOTIFICATION_KINDS = [
  "withdrawal_requested",
  "withdrawal_paid",
  "withdrawal_blocked",
  "withdrawal_cancelled",
  "change_proposed",
  "change_executed",
  "change_cancelled",
  "change_superseded",
  "recovery_proposed",
  "recovery_executed",
  "recovery_cancelled",
  "pool_paused",
  "pool_unpaused",
  "reconciliation_alarm",
] as const;

/** Every kind a notification can have, loan and pool. */
export const ALL_NOTIFICATION_KINDS = [
  ...NOTIFICATION_KINDS,
  ...POOL_NOTIFICATION_KINDS,
] as const;

/**
 * Where each loan stands in collections: one row per application, moved by the
 * simulated day. Its history is `collection_case_events`.
 */
export const collectionCases = pgTable(
  "collection_cases",
  {
    id: id(),
    applicationId: uuid("application_id")
      .notNull()
      .unique()
      .references(() => applications.id),
    stage: text("stage").notNull(),
    daysPastDue: integer("days_past_due").notNull(),
    /** The simulated day the case entered its stage. */
    stageEnteredOn: date("stage_entered_on", { mode: "string" }).notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("collection_cases_stage_check", inList("stage", COLLECTION_STAGES)),
    check("collection_cases_dpd_check", sql`${t.daysPastDue} >= 0`),
  ],
);

/** A case changing stage: append-only (the app role may only insert and read). */
export const collectionCaseEvents = pgTable(
  "collection_case_events",
  {
    id: id(),
    caseId: uuid("case_id")
      .notNull()
      .references(() => collectionCases.id),
    simDay: date("sim_day", { mode: "string" }).notNull(),
    /** Null for the first stage a case is opened at. */
    fromStage: text("from_stage"),
    toStage: text("to_stage").notNull(),
    daysPastDue: integer("days_past_due").notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    index("collection_case_events_case_idx").on(t.caseId, t.createdAt),
    check(
      "collection_case_events_to_check",
      inList("to_stage", COLLECTION_STAGES),
    ),
    check(
      "collection_case_events_from_check",
      sql`${t.fromStage} is null or ${inList("from_stage", COLLECTION_STAGES)}`,
    ),
  ],
);

/**
 * What the simulated day, and the pool, tell people, for a front end to show.
 * A loan notice (`application_id`) holds the loan's id, its days past due, its
 * stage and a short message; one row per recipient, loan, kind and day, so
 * running a day again writes nothing twice. A pool notice (`koperasi_id`,
 * `subject_id`) holds the koperasi and subject ids, the kind, a short message
 * and optionally the time it can run and its amount; one row per recipient,
 * kind and subject. Neither holds names or other personal data.
 */
export const notificationsOutbox = pgTable(
  "notifications_outbox",
  {
    id: id(),
    recipientUserId: uuid("recipient_user_id")
      .notNull()
      .references(() => users.id),
    applicationId: uuid("application_id").references(() => applications.id),
    koperasiId: uuid("koperasi_id").references(() => koperasi.id),
    // The withdrawal, change or recovery a pool notice is about.
    subjectId: uuid("subject_id"),
    kind: text("kind").notNull(),
    simDay: date("sim_day", { mode: "string" }).notNull(),
    payload: jsonb("payload").notNull(),
    createdAt: createdAt(),
    readAt: timestamp("read_at", { withTimezone: true }),
  },
  (t) => [
    unique("notifications_outbox_recipient_loan_kind_day_key").on(
      t.recipientUserId,
      t.applicationId,
      t.kind,
      t.simDay,
    ),
    index("notifications_outbox_recipient_idx").on(
      t.recipientUserId,
      t.createdAt,
    ),
    uniqueIndex("notifications_outbox_pool_notice_key")
      .on(t.recipientUserId, t.kind, t.subjectId)
      .where(sql`${t.subjectId} is not null`),
    check(
      "notifications_outbox_kind_check",
      inList("kind", ALL_NOTIFICATION_KINDS),
    ),
    // A loan notice is about a loan only, a pool notice about a koperasi's subject only.
    check(
      "notifications_outbox_subject_check",
      sql`(${inList("kind", NOTIFICATION_KINDS)} and ${t.applicationId} is not null and ${t.koperasiId} is null and ${t.subjectId} is null) or (${inList("kind", POOL_NOTIFICATION_KINDS)} and ${t.koperasiId} is not null and ${t.subjectId} is not null and ${t.applicationId} is null)`,
    ),
  ],
);

export const WITHDRAWAL_STATUSES = [
  "signing",
  "requesting",
  "pending",
  "executing",
  "paying_out",
  "paid",
  "cancelling",
  "cancelled",
  "blocked",
  "rejected",
] as const;

/**
 * A withdrawal of a koperasi's idle cash to its bank account. The manager
 * asks, the manager and the supervisor sign, and the relayer carries it
 * through the pool: `requestWithdrawal`, `executeWithdrawal` after the delay,
 * then the bridge burns the tokens the pool sent to the off-ramp. `status`
 * moves only when a job of the chain is confirmed (or, for a job that
 * reverted, when the sweeper reads why). `account_ref` is the withdrawal
 * account the pool held when the withdrawal was asked for; `payout_ref` is its
 * id on chain.
 */
export const withdrawals = pgTable(
  "withdrawals",
  {
    id: id(),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    /** Whole rupiah. */
    amount: bigint("amount", { mode: "number" }).notNull(),
    payoutRef: text("payout_ref").notNull().unique(),
    accountRef: text("account_ref").notNull(),
    status: text("status").notNull().default("signing"),
    /** From the pool's `WithdrawalRequested`: when the pool lets it run. */
    executableAt: timestamp("executable_at", { withTimezone: true }),
    requestedBy: uuid("requested_by")
      .notNull()
      .references(() => users.id),
    requestJobId: uuid("request_job_id").references(() => relayerJobs.id),
    executeJobId: uuid("execute_job_id").references(() => relayerJobs.id),
    burnJobId: uuid("burn_job_id").references(() => relayerJobs.id),
    cancelJobId: uuid("cancel_job_id").references(() => relayerJobs.id),
    lastError: text("last_error"),
    /** Executions that reverted for no reason the pool names, in a row: three block the withdrawal. */
    executeReverts: integer("execute_reverts").notNull().default(0),
    /** The status a cancellation started from (`pending` or `blocked`), which a cancel that reverted goes back to. */
    statusBeforeCancel: text("status_before_cancel"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("withdrawals_status_check", inList("status", WITHDRAWAL_STATUSES)),
    check(
      "withdrawals_status_before_cancel_check",
      sql`${t.statusBeforeCancel} is null or ${t.statusBeforeCancel} in ('pending', 'blocked')`,
    ),
    check("withdrawals_execute_reverts_check", sql`${t.executeReverts} >= 0`),
    check("withdrawals_amount_check", sql`${t.amount} > 0`),
    index("withdrawals_koperasi_idx").on(t.koperasiId, t.createdAt),
    index("withdrawals_status_idx").on(t.status),
  ],
);

/** The kinds of delayed change, in the order of the contract's `ChangeKind`. */
export const CHANGE_KINDS = [
  "AddSigner",
  "RemoveSigner",
  "SetParams",
  "SetWithdrawalAccount",
  "SetOffRamp",
] as const;

export const CHANGE_STATUSES = [
  "signing",
  "proposing",
  "pending",
  "executing",
  "executed",
  "cancelling",
  "cancelled",
  "superseded",
  "rejected",
] as const;

/**
 * A delayed change of a koperasi's pool: a signer added or removed, new
 * parameters, a new withdrawal account or a new off-ramp. The manager and the
 * supervisor sign, the relayer proposes it to the governance, and it waits out
 * the delay before the relayer executes it; any signer may cancel it while it
 * waits. `params` is the validated input (rupiah for amounts, never a wallet
 * address of a signer); `payload` is what the governance decodes, built once
 * from it. `status` moves only when a job of the chain is confirmed (or, for a
 * job that reverted, when the sweeper reads why). `change_id` is the
 * governance's own, from its `ChangeProposed`.
 */
export const poolChanges = pgTable(
  "pool_changes",
  {
    id: id(),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    kind: text("kind").notNull(),
    params: jsonb("params").notNull(),
    payload: text("payload").notNull(),
    changeId: text("change_id").unique(),
    status: text("status").notNull().default("signing"),
    /** From the governance's `ChangeProposed`: when it lets the change run. */
    executableAt: timestamp("executable_at", { withTimezone: true }),
    proposedBy: uuid("proposed_by")
      .notNull()
      .references(() => users.id),
    proposeJobId: uuid("propose_job_id").references(() => relayerJobs.id),
    executeJobId: uuid("execute_job_id").references(() => relayerJobs.id),
    cancelJobId: uuid("cancel_job_id").references(() => relayerJobs.id),
    lastError: text("last_error"),
    /** Executions that reverted for no reason the governance names, in a row: three reject the change. */
    executeReverts: integer("execute_reverts").notNull().default(0),
    /** The status a cancellation started from (always `pending`), which a cancel that reverted goes back to. */
    statusBeforeCancel: text("status_before_cancel"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("pool_changes_kind_check", inList("kind", CHANGE_KINDS)),
    check("pool_changes_status_check", inList("status", CHANGE_STATUSES)),
    check(
      "pool_changes_status_before_cancel_check",
      sql`${t.statusBeforeCancel} is null or ${t.statusBeforeCancel} = 'pending'`,
    ),
    check("pool_changes_execute_reverts_check", sql`${t.executeReverts} >= 0`),
    index("pool_changes_koperasi_idx").on(t.koperasiId, t.createdAt),
    index("pool_changes_status_idx").on(t.status),
  ],
);

export const RECOVERY_STATUSES = [
  "proposed",
  "pending",
  "executing",
  "executed",
  "cancelling",
  "cancelled",
  "rejected",
  /** Prepared, never recorded, and replaced by a later preparation. */
  "discarded",
] as const;

/** The users a recovery names for each role, as the admin chose them. */
export interface RecoverySigners {
  officers: string[];
  managers: string[];
  supervisors: string[];
}

/**
 * An emergency replacement of a koperasi's whole signer set. The admin's wallet
 * sends `proposeRecovery`; the row is made when the API prepares that call
 * (`proposed`, with the hash of its calldata) and moves on when the API reads
 * the admin's receipt (`pending`). A manager or supervisor of the old set may
 * cancel it while it waits; the relayer executes it once the delay is over.
 * `new_signers` are users (never wallets); `old_signers` are the users who
 * signed for the koperasi when the proposal was recorded, for the notices.
 * `status` moves only when a job of the chain is confirmed (or, for a job that
 * reverted, when the sweeper reads why).
 */
export const poolRecoveries = pgTable(
  "pool_recoveries",
  {
    id: id(),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    newSigners: jsonb("new_signers").$type<RecoverySigners>().notNull(),
    /** The users who were staff (officers, managers, supervisors) of the koperasi when the proposal was recorded: who is told when the recovery runs. Not the signers on chain, which the chain alone knows. */
    oldSigners: jsonb("old_signers").$type<string[]>(),
    /** keccak256 of the `proposeRecovery` calldata the API prepared: the admin's transaction must carry exactly it. */
    calldataHash: text("calldata_hash").notNull(),
    /** From the governance's `RecoveryProposed`; the governance's own, so unique per koperasi. */
    recoveryId: text("recovery_id"),
    status: text("status").notNull().default("proposed"),
    executableAt: timestamp("executable_at", { withTimezone: true }),
    proposedBy: uuid("proposed_by")
      .notNull()
      .references(() => users.id),
    /** The admin's transaction that proposed it; one transaction proposes one recovery. */
    txHash: text("tx_hash").unique(),
    executeJobId: uuid("execute_job_id").references(() => relayerJobs.id),
    cancelJobId: uuid("cancel_job_id").references(() => relayerJobs.id),
    lastError: text("last_error"),
    /** Not tried again before this (the chain's clock): set when executions keep failing for no reason the governance names while it still holds the recovery. `executable_at` stays the governance's own time. */
    retryAfter: timestamp("retry_after", { withTimezone: true }),
    /** Executions that reverted for no reason the governance names, in a row: three reject the recovery. */
    executeReverts: integer("execute_reverts").notNull().default(0),
    /** The status a cancellation started from (always `pending`), which a cancel that reverted goes back to. */
    statusBeforeCancel: text("status_before_cancel"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("pool_recoveries_status_check", inList("status", RECOVERY_STATUSES)),
    check(
      "pool_recoveries_status_before_cancel_check",
      sql`${t.statusBeforeCancel} is null or ${t.statusBeforeCancel} = 'pending'`,
    ),
    check(
      "pool_recoveries_execute_reverts_check",
      sql`${t.executeReverts} >= 0`,
    ),
    check(
      "pool_recoveries_recorded_check",
      sql`${t.status} in ('proposed', 'discarded') or (${t.recoveryId} is not null and ${t.txHash} is not null and ${t.executableAt} is not null and ${t.oldSigners} is not null)`,
    ),
    unique("pool_recoveries_koperasi_recovery_key").on(
      t.koperasiId,
      t.recoveryId,
    ),
    // One open recovery per koperasi, whatever two requests race to do.
    uniqueIndex("pool_recoveries_open_key")
      .on(t.koperasiId)
      .where(
        sql`${t.status} in ('proposed', 'pending', 'executing', 'cancelling')`,
      ),
    index("pool_recoveries_koperasi_idx").on(t.koperasiId, t.createdAt),
    index("pool_recoveries_status_idx").on(t.status),
  ],
);

export const POOL_PAUSE_SCOPES = ["pool", "global"] as const;
export const POOL_PAUSE_ACTIONS = ["pause", "unpause"] as const;
export const POOL_PAUSE_STATUSES = [
  "prepared",
  "confirmed",
  /** Prepared, never recorded, and replaced by a later preparation. */
  "discarded",
] as const;

/**
 * Each pause or unpause of a pool, or of every pool, as the admin's wallet
 * sent it. It is prepared (the call the admin sends) and `confirmed` only from
 * the receipt of that transaction. A confirmed row is one event, and its id is
 * what the notices of that event are written under. Only the status, the
 * transaction and the time of the confirmation change after the row is made.
 */
export const poolPauseEvents = pgTable(
  "pool_pause_events",
  {
    id: id(),
    /** `pool` for one koperasi's own flag, `global` for the factory's. */
    scope: text("scope").notNull(),
    /** The koperasi of a pool pause; null for a global one. */
    koperasiId: uuid("koperasi_id").references(() => koperasi.id),
    action: text("action").notNull(),
    /** keccak256 of the calldata the API prepared: the admin's transaction must carry exactly it. */
    calldataHash: text("calldata_hash").notNull(),
    status: text("status").notNull().default("prepared"),
    /** The admin's transaction that did it; one transaction is one event. */
    txHash: text("tx_hash").unique(),
    preparedBy: uuid("prepared_by")
      .notNull()
      .references(() => users.id),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    /** When the confirmation was recorded, by the database's clock: the one timeline every kind of event of a pool is ordered on (`confirmed_at` is the app's clock, which the simulation moves). */
    recordedAt: timestamp("recorded_at", { withTimezone: true }),
    /** The chain's latest block time when the call was prepared: a transaction mined well before it is not this call's. */
    preparedAtChain: timestamp("prepared_at_chain", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    check("pool_pause_events_scope_check", inList("scope", POOL_PAUSE_SCOPES)),
    check(
      "pool_pause_events_action_check",
      inList("action", POOL_PAUSE_ACTIONS),
    ),
    check(
      "pool_pause_events_status_check",
      inList("status", POOL_PAUSE_STATUSES),
    ),
    check(
      "pool_pause_events_koperasi_check",
      sql`(${t.scope} = 'pool') = (${t.koperasiId} is not null)`,
    ),
    check(
      "pool_pause_events_confirmed_check",
      sql`${t.status} <> 'confirmed' or (${t.txHash} is not null and ${t.confirmedAt} is not null)`,
    ),
    index("pool_pause_events_target_idx").on(
      t.scope,
      t.koperasiId,
      t.action,
      t.status,
    ),
  ],
);

export const RECONCILIATION_RUN_STATUSES = ["ok", "mismatch"] as const;
export const RECONCILIATION_ALARM_KINDS = [
  "escrow_mismatch",
  "deposit_held",
  "qris_gap",
] as const;

/**
 * One koperasi's reconciliation for one simulated day: the pool's token
 * balance (`pool_units`, read at one block) and the tokens still on their way
 * to be burned (`in_flight_units`) against the escrow account
 * (`escrow_units`, the ledger's Rupiah times 100), the deposits held back and
 * the QRIS split not matched by repayments. Every amount in units is exact
 * (100 per Rupiah); `difference_units` is escrow less pool and in flight, and
 * `qris_gap_units` the day's splits less what the pool got and what was given
 * back. Running a day again updates its row: only the figures, the status and
 * the time of the update change.
 */
export const reconciliationRuns = pgTable(
  "reconciliation_runs",
  {
    id: id(),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    simDay: date("sim_day", { mode: "string" }).notNull(),
    status: text("status").notNull(),
    poolUnits: numeric("pool_units", { precision: 40, scale: 0 }).notNull(),
    inFlightUnits: numeric("in_flight_units", {
      precision: 40,
      scale: 0,
    }).notNull(),
    escrowUnits: numeric("escrow_units", {
      precision: 40,
      scale: 0,
    }).notNull(),
    differenceUnits: numeric("difference_units", {
      precision: 40,
      scale: 0,
    }).notNull(),
    heldDeposits: integer("held_deposits").notNull(),
    qrisGapUnits: numeric("qris_gap_units", {
      precision: 40,
      scale: 0,
    }).notNull(),
    // Ids, counts and the block read: no names or personal data.
    details: jsonb("details").notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("reconciliation_runs_koperasi_day_key").on(t.koperasiId, t.simDay),
    check(
      "reconciliation_runs_status_check",
      inList("status", RECONCILIATION_RUN_STATUSES),
    ),
    check(
      "reconciliation_runs_amounts_check",
      sql`${t.poolUnits} >= 0 and ${t.inFlightUnits} >= 0 and ${t.escrowUnits} >= 0 and ${t.heldDeposits} >= 0`,
    ),
  ],
);

/**
 * A finding of a reconciliation run, open until resolved: by a later run that
 * finds it gone (`resolved_by` null, note `auto`) or by an admin, who leaves a
 * note. At most one alarm is open per koperasi, kind and `dedupe_key` (the
 * deposit's id, the simulated day, or `escrow`), so running again does not
 * open it twice. `amount` is Rupiah.
 */
export const reconciliationAlarms = pgTable(
  "reconciliation_alarms",
  {
    id: id(),
    koperasiId: uuid("koperasi_id")
      .notNull()
      .references(() => koperasi.id),
    runId: uuid("run_id")
      .notNull()
      .references(() => reconciliationRuns.id),
    kind: text("kind").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    amount: bigint("amount", { mode: "number" }).notNull(),
    details: jsonb("details").notNull(),
    openedAt: timestamp("opened_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    resolvedBy: uuid("resolved_by").references(() => users.id),
    note: text("note"),
  },
  (t) => [
    uniqueIndex("reconciliation_alarms_open_key")
      .on(t.koperasiId, t.kind, t.dedupeKey)
      .where(sql`${t.resolvedAt} is null`),
    index("reconciliation_alarms_koperasi_idx").on(t.koperasiId, t.openedAt),
    check(
      "reconciliation_alarms_kind_check",
      inList("kind", RECONCILIATION_ALARM_KINDS),
    ),
    check("reconciliation_alarms_amount_check", sql`${t.amount} >= 0`),
    check(
      "reconciliation_alarms_resolved_check",
      sql`(${t.resolvedAt} is null) = (${t.note} is null) and (${t.resolvedAt} is not null or ${t.resolvedBy} is null)`,
    ),
  ],
);
