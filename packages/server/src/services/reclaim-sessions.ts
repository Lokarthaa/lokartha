import { randomUUID } from "node:crypto";
import {
  type ProofVerifier,
  ReclaimProofSchema,
  type SourceKind,
} from "@lokartha/shared";
import type { ResultProofOutcome } from "@reclaimprotocol/client";
import { and, desc, eq, inArray, isNotNull, like, ne } from "drizzle-orm";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { decryptJson, encryptJson } from "../crypto";
import type { Db } from "../db/client";
import {
  applications,
  borrowers,
  directLoans,
  type RECLAIM_SESSION_STATUSES,
  reclaimSessions,
} from "../db/schema";
import { ApiError } from "../errors";
import type { IntegrationsConfig, ReclaimKind } from "../integrations/config";
import {
  ReclaimProofVerifier,
  verifyBuilderInvoice,
} from "../integrations/reclaim";
import { directExpectation, proveDirectIncome } from "./direct-loans";
import { intakeProof, reclaimVerifier } from "./proof-intake";

type ReclaimConfig = NonNullable<IntegrationsConfig["reclaim"]>;
export type ReclaimSession = typeof reclaimSessions.$inferSelect;
export type ReclaimSessionStatus = (typeof RECLAIM_SESSION_STATUSES)[number];

/** Remembers a session we just started, so its delivery can find its target. */
export async function recordReclaimSession(
  db: Db,
  input: {
    id: string;
    purpose: "application" | "direct";
    targetId: string;
    kind: ReclaimKind;
  },
): Promise<void> {
  await db.insert(reclaimSessions).values({ ...input, status: "pending" });
}

export async function findReclaimSession(
  db: Db,
  id: string,
): Promise<ReclaimSession | null> {
  const [row] = await db
    .select()
    .from(reclaimSessions)
    .where(eq(reclaimSessions.id, id));
  return row ?? null;
}

/**
 * Records how a session ended. A session that succeeded stays that way: a late
 * or repeated delivery cannot undo it. An `invalid` one may still succeed, when
 * Builder redelivers after a temporary failure.
 */
export async function markReclaimSession(
  db: Db,
  input: {
    id: string;
    status: ReclaimSessionStatus;
    reason?: string | null;
    nowMs: number;
  },
): Promise<void> {
  await db
    .update(reclaimSessions)
    .set({
      status: input.status,
      failureReason: input.reason ?? null,
      updatedAt: new Date(input.nowMs),
    })
    .where(
      and(
        eq(reclaimSessions.id, input.id),
        ne(reclaimSessions.status, "success"),
      ),
    );
}

export interface ReclaimIntakeDeps {
  db: Db;
  config: ApiConfig;
  clock: Clock;
  reclaim: ReclaimConfig;
}

/**
 * The sources a direct request is scored from: bank and QRIS for a cash-flow
 * loan; bank and the e-Faktur invoice (QRIS when it comes) for an invoice.
 * The credit history (iDeb) and pay slips are extras: iDeb is read into the
 * score when it arrives first, pay slips only show lenders more evidence.
 */
const DIRECT_KINDS = ["bank", "qris", "invoice", "payroll", "ideb"] as const;
export type DirectKind = (typeof DIRECT_KINDS)[number];

const isDirectKind = (kind: string): kind is DirectKind =>
  (DIRECT_KINDS as readonly string[]).includes(kind);

/** Checks each proof of a direct request with the verifier of its own provider. */
function directVerifier(reclaim: ReclaimConfig): ProofVerifier {
  return {
    verify(proof, expect) {
      const providerId = (proof as Partial<ResultProofOutcome> | null)
        ?.providerId;
      const kind =
        (["qris", "ideb", "payroll"] as const).find(
          (each) => providerId === reclaim.providers[each],
        ) ?? "bank";
      return new ReclaimProofVerifier(reclaim, kind).verify(proof, expect);
    },
  };
}

/** The newest proof kept for one source of a direct request. */
async function keptProof(
  db: Db,
  loanId: string,
  kind: DirectKind,
): Promise<string | null> {
  const [row] = await db
    .select({ proofEnc: reclaimSessions.proofEnc })
    .from(reclaimSessions)
    .where(
      and(
        eq(reclaimSessions.purpose, "direct"),
        eq(reclaimSessions.targetId, loanId),
        eq(reclaimSessions.kind, kind),
        isNotNull(reclaimSessions.proofEnc),
      ),
    )
    .orderBy(desc(reclaimSessions.createdAt))
    .limit(1);
  return row?.proofEnc ?? null;
}

/** The credit history pasted before the bank statement, ready for the score. */
export async function keptCreditProof(
  db: Db,
  config: Pick<ApiConfig, "columnKey">,
  loanId: string,
): Promise<unknown> {
  const kept = await keptProof(db, loanId, "ideb");
  return kept ? decryptJson(config.columnKey, kept) : undefined;
}

export const dropKeptProofs = (db: Db, loanId: string) =>
  db
    .update(reclaimSessions)
    .set({ proofEnc: null })
    .where(
      and(
        eq(reclaimSessions.purpose, "direct"),
        eq(reclaimSessions.targetId, loanId),
      ),
    );

/**
 * A direct request is scored from the bank statement and the QRIS sales
 * together, and each comes from its own session. The first to arrive is kept,
 * encrypted; the second scores the request, and both are then dropped.
 */
async function takeDirectProof(
  deps: ReclaimIntakeDeps,
  session: ReclaimSession,
  proofs: readonly ResultProofOutcome[],
): Promise<{ status: "success" | "invalid"; reason: string | null }> {
  const { db, config, clock, reclaim } = deps;
  const { targetId: loanId, kind } = session;
  if (!isDirectKind(kind)) return { status: "invalid", reason: "NO_PROOF" };
  const proof = proofs.find(
    (entry) => entry.providerId === reclaim.providers[kind],
  );
  if (!proof) {
    return {
      status: "invalid",
      reason: proofs.length ? "UNKNOWN_PROVIDER" : "NO_PROOF",
    };
  }
  if (proof.proofValid !== true) {
    return { status: "invalid", reason: "BAD_SIGNATURE" };
  }
  // Checked now, so a wrong proof is named at once and never kept.
  const [loan] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, loanId));
  if (!loan) return { status: "invalid", reason: "TARGET_NOT_FOUND" };
  if (loan.status !== "verifying" || loan.incomeClaimId !== null) {
    return { status: "invalid", reason: "LOAN_NOT_OPEN" };
  }
  const expected = directExpectation(loan, config, clock.nowMs());
  if (kind === "invoice") {
    if (loan.product !== "invoice") {
      return { status: "invalid", reason: "UNKNOWN_PROVIDER" };
    }
    const checked = verifyBuilderInvoice(reclaim, proof, expected);
    if (!checked.ok) return { status: "invalid", reason: checked.reason };
  } else {
    const checked = await new ReclaimProofVerifier(reclaim, kind).verify(
      proof,
      expected,
    );
    if (!checked.ok) return { status: "invalid", reason: checked.reason };
  }
  // Kept before looking for the other one, so of two deliveries at once at least one sees both.
  await db
    .update(reclaimSessions)
    .set({ proofEnc: encryptJson(config.columnKey, proof) })
    .where(eq(reclaimSessions.id, session.id));
  const kept = {
    bank: await keptProof(db, loanId, "bank"),
    qris: await keptProof(db, loanId, "qris"),
    invoice: await keptProof(db, loanId, "invoice"),
    ideb: await keptProof(db, loanId, "ideb"),
  };
  // An extra source waits for the scoring sources; it never scores alone.
  if (kind === "payroll" || kind === "ideb") {
    return { status: "success", reason: null };
  }
  const invoiceLoan = loan.product === "invoice";
  const ready = invoiceLoan
    ? kept.bank && kept.invoice
    : kept.bank && kept.qris;
  if (!ready || !kept.bank) return { status: "success", reason: null };
  try {
    await proveDirectIncome(
      { db, config, nowMs: clock.nowMs(), verifier: directVerifier(reclaim) },
      {
        loanId,
        proof: decryptJson(config.columnKey, kept.bank),
        ...(kept.qris
          ? { qrisProof: decryptJson(config.columnKey, kept.qris) }
          : { withoutQris: true }),
        ...(kept.ideb
          ? { creditProof: decryptJson(config.columnKey, kept.ideb) }
          : {}),
        ...(kept.invoice
          ? {
              invoiceProof: decryptJson(config.columnKey, kept.invoice),
              // Kept only after `receive` verified the result it came in.
              builderInvoice: reclaim,
            }
          : {}),
      },
    );
  } catch (error) {
    if (!(error instanceof ApiError) || error.status >= 500) throw error;
    const [now] = await db
      .select({ incomeClaimId: directLoans.incomeClaimId })
      .from(directLoans)
      .where(eq(directLoans.id, loanId));
    await dropKeptProofs(db, loanId);
    // A twin delivery may have scored it a moment ago.
    return now?.incomeClaimId
      ? { status: "success", reason: null }
      : { status: "invalid", reason: error.code };
  }
  await dropKeptProofs(db, loanId);
  return { status: "success", reason: null };
}

/**
 * One pasted link of a direct request, already fetched and proven. It is
 * checked now and kept encrypted; the request is scored once the other
 * source is in too. Returns the scored request, or what is still missing.
 */
export async function takeLinkProof(
  deps: { db: Db; config: ApiConfig; nowMs: number },
  input: {
    loanId: string;
    kind: DirectKind;
    proof: unknown;
    /** Score from the bank alone instead of waiting for QRIS. */
    withoutQris?: boolean;
  },
): Promise<
  | { status: "waiting"; missing: DirectKind }
  | Awaited<ReturnType<typeof proveDirectIncome>>
> {
  const { db, config, nowMs } = deps;
  const { loanId, kind, proof } = input;
  const reclaim = config.reclaim;
  if (!reclaim) throw new ApiError(409, "PROOF_PROVIDER_DISABLED");
  const [loan] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, loanId));
  if (!loan) throw new ApiError(404, "NOT_FOUND");
  if (loan.status !== "verifying" || loan.incomeClaimId !== null) {
    throw new ApiError(409, "LOAN_NOT_OPEN");
  }
  const attestors = reclaim.attestors;
  const trustedWitnesses = {
    bank: attestors,
    qris: attestors,
    payroll: attestors,
    ideb: attestors,
  };
  const verifier = reclaimVerifier(reclaim, proof);
  const checked = await verifier.verify(
    proof,
    directExpectation(loan, config, nowMs, trustedWitnesses),
  );
  if (!checked.ok) {
    // Field paths only, never values: enough to see which part of the proof was off.
    const shape = ReclaimProofSchema.safeParse(proof);
    console.warn(
      `link proof refused (${checked.reason}) for ${kind}${
        shape.success
          ? ""
          : `: ${shape.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`
      }`,
    );
    throw new ApiError(422, checked.reason);
  }
  if (checked.source.kind !== kind) throw new ApiError(422, "UNKNOWN_PROVIDER");
  await db.insert(reclaimSessions).values({
    id: `link-${randomUUID()}`,
    purpose: "direct",
    targetId: loanId,
    kind,
    status: "success",
    proofEnc: encryptJson(config.columnKey, proof),
  });
  // An extra source is kept until the bank statement scores the request.
  if (kind === "payroll" || kind === "ideb") {
    return { status: "waiting", missing: "bank" };
  }
  const other: DirectKind = kind === "bank" ? "qris" : "bank";
  const kept = {
    bank: await keptProof(db, loanId, "bank"),
    qris: await keptProof(db, loanId, "qris"),
    ideb: await keptProof(db, loanId, "ideb"),
  };
  const alone = input.withoutQris === true && kind === "bank";
  if (!kept[kind] || (!kept[other] && !alone)) {
    return { status: "waiting", missing: other };
  }
  try {
    return await proveDirectIncome(
      { db, config, nowMs, verifier, trustedWitnesses },
      {
        loanId,
        proof: decryptJson(config.columnKey, kept.bank as string),
        qrisProof: kept.qris
          ? decryptJson(config.columnKey, kept.qris)
          : undefined,
        creditProof: kept.ideb
          ? decryptJson(config.columnKey, kept.ideb)
          : undefined,
        withoutQris: alone,
        // Only in demo mode: the sample sources have made-up owners.
        sampleAccount: config.demoIncome,
      },
    );
  } catch (error) {
    console.warn(
      `direct scoring refused after link proofs: ${error instanceof ApiError ? error.code : error instanceof Error ? error.name : "error"}`,
    );
    throw error;
  } finally {
    await dropKeptProofs(db, loanId);
  }
}

export type SourceProgress =
  | "none"
  | "waiting"
  | "reading"
  | "received"
  | "failed";

/** Marks a pasted link being read in the background. */
const READ_PREFIX = "read-";
/** A read the server lost (a restart, a timeout) counts as failed after this. */
export const READ_STALE_MS = 5 * 60_000;

/**
 * Records that these sources are being read, so the borrower can leave and
 * come back to the same screen. Rows are only ever added or updated: the app's
 * database role cannot delete them.
 */
export async function startReading(
  db: Db,
  input: { loanId: string; kinds: readonly DirectKind[] },
): Promise<string[]> {
  const ids = input.kinds.map(() => `${READ_PREFIX}${randomUUID()}`);
  if (ids.length > 0) {
    await db.insert(reclaimSessions).values(
      input.kinds.map((kind, i) => ({
        id: ids[i] as string,
        purpose: "direct",
        targetId: input.loanId,
        kind,
        status: "pending",
      })),
    );
  }
  return ids;
}

/** Ends a background read, with its reason when it failed. */
export async function finishReading(
  db: Db,
  input: { ids: readonly string[]; failure?: string; nowMs: number },
): Promise<void> {
  if (input.ids.length === 0) return;
  await db
    .update(reclaimSessions)
    .set(
      input.failure === undefined
        ? { status: "success", updatedAt: new Date(input.nowMs) }
        : {
            status: "error",
            failureReason: input.failure,
            updatedAt: new Date(input.nowMs),
          },
    )
    .where(inArray(reclaimSessions.id, [...input.ids]));
}

/** Whether a read of this request is still under way. */
export async function readingUnderway(
  db: Db,
  input: { loanId: string; nowMs: number },
): Promise<boolean> {
  const rows = await db
    .select({ createdAt: reclaimSessions.createdAt })
    .from(reclaimSessions)
    .where(
      and(
        eq(reclaimSessions.purpose, "direct"),
        eq(reclaimSessions.targetId, input.loanId),
        eq(reclaimSessions.status, "pending"),
        like(reclaimSessions.id, `${READ_PREFIX}%`),
      ),
    );
  return rows.some(
    (row) => input.nowMs - row.createdAt.getTime() < READ_STALE_MS,
  );
}

/** Where each source of a direct request stands, from its newest session. */
export async function directSourceProgress(
  db: Db,
  loanId: string,
  nowMs: number,
): Promise<
  Record<DirectKind, SourceProgress> & {
    /** When the read under way started. */
    readingSince?: string;
    /** Why the last background read failed. */
    failure?: string;
  }
> {
  const rows = await db
    .select({
      id: reclaimSessions.id,
      kind: reclaimSessions.kind,
      status: reclaimSessions.status,
      kept: isNotNull(reclaimSessions.proofEnc),
      createdAt: reclaimSessions.createdAt,
      failureReason: reclaimSessions.failureReason,
    })
    .from(reclaimSessions)
    .where(
      and(
        eq(reclaimSessions.purpose, "direct"),
        eq(reclaimSessions.targetId, loanId),
      ),
    )
    .orderBy(desc(reclaimSessions.createdAt));
  const [loan] = await db
    .select({ incomeClaimId: directLoans.incomeClaimId })
    .from(directLoans)
    .where(eq(directLoans.id, loanId));
  const scored = loan?.incomeClaimId != null;
  const fresh = (row: { createdAt: Date }) =>
    nowMs - row.createdAt.getTime() < READ_STALE_MS;
  // A finished read says nothing on its own: the proof rows it left do.
  const done = (row: { id: string; status: string }) =>
    row.id.startsWith(READ_PREFIX) && row.status === "success";
  const progress = (kind: DirectKind): SourceProgress => {
    const row = rows.find((item) => item.kind === kind && !done(item));
    if (row === undefined) return "none";
    if (row.id.startsWith(READ_PREFIX)) {
      return row.status === "pending" && fresh(row) ? "reading" : "failed";
    }
    if (row.status === "pending") return "waiting";
    if (row.status !== "success") return "failed";
    // A pasted link whose proof was dropped without scoring (the check
    // failed) is not "in": it has to be sent again.
    if (row.id.startsWith("link-") && !row.kept && !scored) return "none";
    return "received";
  };
  const reads = rows.filter((row) => row.id.startsWith(READ_PREFIX));
  const underway = reads.filter(
    (row) => row.status === "pending" && fresh(row),
  );
  const last = reads[0];
  const failure =
    underway.length > 0 || last === undefined || last.status === "success"
      ? undefined
      : last.status === "pending"
        ? "SOURCE_FETCH_FAILED"
        : (last.failureReason ?? "SOURCE_FETCH_FAILED");
  const since = underway.at(-1)?.createdAt;
  return {
    ...(since ? { readingSince: since.toISOString() } : {}),
    ...(failure ? { failure } : {}),
    bank: progress("bank"),
    qris: progress("qris"),
    invoice: progress("invoice"),
    payroll: progress("payroll"),
    ideb: progress("ideb"),
  };
}

/**
 * Takes the proofs of a verified Builder result into the application or loan
 * the session was started for, through the same intake as the demo proofs.
 * Returns how the session ended. A proof that was already taken counts as
 * taken; a proof that is rejected is a final answer (retrying the same result
 * cannot change it), so it is recorded instead of thrown. Anything else, such
 * as a database error, is thrown so Builder redelivers.
 */
export async function takeReclaimProofs(
  deps: ReclaimIntakeDeps,
  session: ReclaimSession,
  proofs: readonly ResultProofOutcome[],
): Promise<{ status: "success" | "invalid"; reason: string | null }> {
  if (session.purpose === "direct") {
    return takeDirectProof(deps, session, proofs);
  }
  const { db, config, clock, reclaim } = deps;
  const kind = session.kind as SourceKind;
  const verifier = new ReclaimProofVerifier(reclaim, kind);

  const [row] = await db
    .select({ application: applications, borrower: borrowers })
    .from(applications)
    .innerJoin(borrowers, eq(borrowers.id, applications.borrowerId))
    .where(eq(applications.id, session.targetId));
  if (!row) return { status: "invalid", reason: "TARGET_NOT_FOUND" };
  const take = async (proof: ResultProofOutcome): Promise<void> => {
    try {
      await intakeProof(
        { db, config, clock, verifier },
        row.application,
        row.borrower,
        { proof },
      );
    } catch (error) {
      // A proof already taken is done.
      if (!(error instanceof ApiError) || error.code !== "PROOF_REUSED") {
        throw error;
      }
    }
  };

  let reason: string | null = null;
  let taken = false;
  for (const proof of proofs) {
    try {
      await take(proof);
      taken = true;
    } catch (error) {
      if (!(error instanceof ApiError) || error.status >= 500) throw error;
      reason ??= error.code;
    }
  }
  return taken
    ? { status: "success", reason: null }
    : { status: "invalid", reason: reason ?? "NO_PROOF" };
}
