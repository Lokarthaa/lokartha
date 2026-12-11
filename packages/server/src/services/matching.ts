/**
 * The matching platform: lenders give a mandate once, and every request that
 * fits it is put to them at one clearing rate (`@lokartha/shared` matching).
 * An `auto` mandate is funded at once, within its limits; a `manual` one waits
 * for the lender's yes for `MATCH_APPROVAL_MS`, then the room moves on.
 *
 * Money moves through the paths that already exist: a saldo share
 * (`fundDirectLoan`), or with the saldo on chain a pull by custody from the
 * lender's saldo wallet, up to the permit they signed for their allocation,
 * after which custody funds the request like any saldo share.
 */
import {
  BORROWER_MAX_APR_BPS,
  DAYS_PER_MONTH,
  LENDER_MIN_APR_BPS,
  LOAN_MONTHS,
  lenderNetBps,
  MATCH_APPROVAL_MS,
  type MatchMandate,
  type MismatchReason,
  matchRequest,
  mismatchOf,
  type PricedGrade,
} from "@lokartha/shared";
import { and, asc, desc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import { type Address, getAddress, type Hex, parseSignature } from "viem";
import { type Clock, systemClock } from "../clock";
import type { Db } from "../db/client";
import {
  directContributions,
  directIdentities,
  directLoans,
  directMatches,
  lenderMandates,
  relayerJobs,
} from "../db/schema";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import type { IdrxGateway } from "../integrations/idrx";
import { logger } from "../logger";
import type { JobHandler } from "../relayer/handlers";
import { enqueue } from "../relayer/jobs";
import { audit } from "./audit";
import type { DirectChain } from "./direct-chain";
import { fundDirectLoan, MIN_CONTRIBUTION, reservedRate } from "./direct-loans";

/** A mandate's terms, in days: whole months, as loans run. */
const MANDATE_TENOR_DAYS = {
  min: LOAN_MONTHS.min * DAYS_PER_MONTH,
  max: LOAN_MONTHS.max * DAYS_PER_MONTH,
} as const;

/**
 * The rate a matched share names when it funds: a cash-flow loan's agreed
 * rate. An invoice is priced by its grade and names none.
 */
async function matchedRate(
  db: Db,
  match: Pick<MatchRow, "loanId" | "aprBps">,
): Promise<{ aprBps?: number }> {
  const [loan] = await db
    .select({ product: directLoans.product })
    .from(directLoans)
    .where(eq(directLoans.id, match.loanId));
  return loan?.product === "invoice" ? {} : { aprBps: match.aprBps };
}

import {
  isPricedGrade,
  LIVE_MATCH,
  lendersSeen,
  limitOf,
  type MandateMoney,
  type MandateRow,
  matchMandates,
  previewMatch,
  usedByMandate,
  WAITING_MATCH,
} from "./mandates";
import { saldoWalletOf } from "./saldo-onchain";
import { movedToCustody } from "./saldo-repay";

const UNITS = 100n;
/** How long a mandate's permit stays valid on chain. */
const PERMIT_DAYS = 365;
/** How many open requests one pass looks at. */
const SWEEP_LIMIT = 50;
const MATCH_KEY = /^match:([0-9a-f-]{36})$/;
export const matchJobKey = (matchId: string): string => `match:${matchId}`;

export interface MatchDeps extends MandateMoney {
  /** DIRECT_ONCHAIN: shares are mirrored on the book. */
  chain?: DirectChain | undefined;
  nowMs: number;
}

// ------------------------------------------------------------------ mandates

export interface MandateInput {
  minAprBps: number;
  grades: PricedGrade[];
  maxPerLoan: number;
  minTenorDays: number;
  maxTenorDays: number;
  allocation: number;
  mode: "auto" | "manual";
  active: boolean;
  /** The lender read that their rate is a minimum and that repayment is not guaranteed. */
  accepted: true;
  /** SALDO_ONCHAIN, auto mode: the saldo wallet's signed permit for the allocation. */
  permit?: { deadline: number; signature: Hex } | undefined;
}

export interface MandateView {
  minAprBps: number;
  /** What the lender receives at their minimum, after the platform's part. */
  minNetBps: number;
  grades: string[];
  maxPerLoan: number;
  minTenorDays: number;
  maxTenorDays: number;
  allocation: number;
  /** Put in or held by matches so far. */
  used: number;
  mode: "auto" | "manual";
  active: boolean;
  /** SALDO_ONCHAIN auto mode: whether the permit for the allocation is on chain yet. */
  permit: "none" | "pending" | "ready" | "failed";
  updatedAt: string;
}

/** The input limits, for the form. */
export const MANDATE_LIMITS = {
  minAprBps: LENDER_MIN_APR_BPS,
  borrowerMaxAprBps: BORROWER_MAX_APR_BPS,
  tenorDays: MANDATE_TENOR_DAYS,
  minShare: MIN_CONTRIBUTION,
  approvalHours: MATCH_APPROVAL_MS / 3_600_000,
};

async function mandateRow(
  db: Db,
  userId: string,
): Promise<MandateRow | undefined> {
  const [row] = await db
    .select()
    .from(lenderMandates)
    .where(eq(lenderMandates.userId, userId));
  return row;
}

async function permitState(
  db: Db,
  row: MandateRow,
): Promise<MandateView["permit"]> {
  if (!row.permitJobKey) return "none";
  const [job] = await db
    .select({ status: relayerJobs.status })
    .from(relayerJobs)
    .where(eq(relayerJobs.idempotencyKey, row.permitJobKey));
  if (!job) return "none";
  if (job.status === "confirmed") return "ready";
  if (["reverted", "failed", "needs_reconcile"].includes(job.status)) {
    return "failed";
  }
  return "pending";
}

export async function getMandate(
  db: Db,
  userId: string,
): Promise<MandateView | null> {
  const row = await mandateRow(db, userId);
  if (!row) return null;
  const used = (await usedByMandate(db, [row.id])).get(row.id) ?? 0;
  return {
    minAprBps: row.minAprBps,
    minNetBps: lenderNetBps(row.minAprBps),
    grades: row.grades,
    maxPerLoan: row.maxPerLoan,
    minTenorDays: row.minTenorDays,
    maxTenorDays: row.maxTenorDays,
    allocation: row.allocation,
    used,
    mode: row.mode === "manual" ? "manual" : "auto",
    active: row.active,
    permit: await permitState(db, row),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function checkMandate(input: MandateInput): void {
  const { minAprBps, maxPerLoan, allocation } = input;
  if (
    minAprBps < LENDER_MIN_APR_BPS.min ||
    minAprBps > LENDER_MIN_APR_BPS.max ||
    input.grades.length === 0 ||
    maxPerLoan < MIN_CONTRIBUTION ||
    allocation < maxPerLoan ||
    input.minTenorDays < MANDATE_TENOR_DAYS.min ||
    input.maxTenorDays > MANDATE_TENOR_DAYS.max ||
    input.minTenorDays > input.maxTenorDays
  ) {
    throw new InvalidRequest();
  }
}

/**
 * What the saldo wallet signs so custody may pull up to what is left of the
 * allocation (ERC-2612 `permit`). Only auto mode with the saldo on chain needs it.
 */
export async function mandatePermit(
  db: Db,
  gateway: IdrxGateway,
  input: { userId: string; allocation: number; nowMs: number },
): Promise<{
  deadline: number;
  typedData: {
    domain: {
      name: string;
      version: string;
      chainId: number;
      verifyingContract: Address;
    };
    types: Record<string, { name: string; type: string }[]>;
    primaryType: "Permit";
    message: Record<string, string>;
  };
}> {
  if (!gateway.nonces) throw new ApiError(409, "SALDO_NOT_ONCHAIN");
  const owner = await saldoWalletOf(db, input.userId);
  const row = await mandateRow(db, input.userId);
  const used = row ? ((await usedByMandate(db, [row.id])).get(row.id) ?? 0) : 0;
  const value = BigInt(Math.max(0, input.allocation - used)) * UNITS;
  const deadline = Math.floor(input.nowMs / 1000) + PERMIT_DAYS * 86_400;
  const nonce = await gateway.nonces(owner);
  return {
    deadline,
    typedData: {
      domain: {
        name: "Mock IDRX",
        version: "1",
        chainId: gateway.chainId,
        verifyingContract: gateway.token,
      },
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
        Permit: [
          { name: "owner", type: "address" },
          { name: "spender", type: "address" },
          { name: "value", type: "uint256" },
          { name: "nonce", type: "uint256" },
          { name: "deadline", type: "uint256" },
        ],
      },
      primaryType: "Permit",
      message: {
        owner,
        spender: gateway.custody,
        value: value.toString(),
        nonce: nonce.toString(),
        deadline: deadline.toString(),
      },
    },
  };
}

/**
 * Saves the lender's mandate (one per lender) and puts it to the requests
 * open now. With the saldo on chain, auto mode needs the signed permit: it
 * caps on chain what custody may ever pull, at what is left of the allocation.
 */
export async function saveMandate(
  db: Db,
  deps: MatchDeps & { token?: Address; custody?: Address },
  input: MandateInput & { userId: string },
): Promise<MandateView> {
  checkMandate(input);
  const [identity] = await db
    .select({ status: directIdentities.status })
    .from(directIdentities)
    .where(eq(directIdentities.userId, input.userId));
  if (identity?.status !== "verified") throw new ApiError(409, "EKYC_REQUIRED");
  const now = new Date(deps.nowMs);
  const needsPermit = deps.saldoOnchain && input.mode === "auto";
  if (needsPermit && !input.permit) {
    throw new ApiError(409, "SIGNATURE_REQUIRED");
  }
  if (needsPermit && (!deps.token || !deps.custody)) {
    throw new ApiError(409, "SALDO_NOT_ONCHAIN");
  }
  await db.transaction(async (tx) => {
    const fields = {
      minAprBps: input.minAprBps,
      grades: [...new Set(input.grades)],
      maxPerLoan: input.maxPerLoan,
      minTenorDays: input.minTenorDays,
      maxTenorDays: input.maxTenorDays,
      allocation: input.allocation,
      mode: input.mode,
      active: input.active,
      acceptedAt: now,
      updatedAt: now,
    };
    const [row] = await tx
      .insert(lenderMandates)
      .values({ userId: input.userId, ...fields })
      .onConflictDoUpdate({ target: lenderMandates.userId, set: fields })
      .returning();
    if (!row) throw new Error("mandate upsert returned no row");
    if (needsPermit && input.permit && deps.token && deps.custody) {
      if (input.permit.deadline * 1000 <= deps.nowMs) {
        throw new ApiError(409, "CHAIN_SIGNATURE_EXPIRED");
      }
      const owner = await saldoWalletOf(tx, input.userId);
      const used = (await usedByMandate(tx, [row.id])).get(row.id) ?? 0;
      const value = BigInt(Math.max(0, input.allocation - used)) * UNITS;
      const { v, r, s, yParity } = parseSignature(input.permit.signature);
      const key = `mandate-permit:${row.id}:${input.permit.signature.slice(2, 18)}`;
      await enqueue(tx, {
        kind: "matchPermit",
        idempotencyKey: key,
        sender: "relayer",
        address: deps.token,
        abi: "mockIdrx",
        functionName: "permit",
        args: [
          owner,
          deps.custody,
          value,
          BigInt(input.permit.deadline),
          Number(v ?? BigInt(yParity + 27)),
          r,
          s,
        ],
      });
      await tx
        .update(lenderMandates)
        .set({
          permitJobKey: key,
          permitDeadline: new Date(input.permit.deadline * 1000),
        })
        .where(eq(lenderMandates.id, row.id));
    }
    await audit(tx, {
      actorUserId: input.userId,
      action: "lender_mandate.saved",
      objectType: "lender_mandate",
      objectId: row.id,
      meta: {
        minAprBps: input.minAprBps,
        grades: fields.grades,
        maxPerLoan: input.maxPerLoan,
        allocation: input.allocation,
        minTenorDays: input.minTenorDays,
        maxTenorDays: input.maxTenorDays,
        mode: input.mode,
        active: input.active,
      },
    });
  });
  // New room may fit requests that are waiting: match them now.
  if (input.active) await matchOpenLoans(db, deps);
  const view = await getMandate(db, input.userId);
  if (!view) throw new Error("mandate vanished after save");
  return view;
}

/** Stops or restarts new matches; matches already made stand. */
export async function setMandateActive(
  db: Db,
  deps: MatchDeps,
  input: { userId: string; active: boolean },
): Promise<MandateView> {
  const [row] = await db
    .update(lenderMandates)
    .set({ active: input.active, updatedAt: new Date(deps.nowMs) })
    .where(eq(lenderMandates.userId, input.userId))
    .returning({ id: lenderMandates.id });
  if (!row) throw new NotFound();
  await audit(db, {
    actorUserId: input.userId,
    action: input.active ? "lender_mandate.resumed" : "lender_mandate.paused",
    objectType: "lender_mandate",
    objectId: row.id,
  });
  if (input.active) await matchOpenLoans(db, deps);
  const view = await getMandate(db, input.userId);
  if (!view) throw new NotFound();
  return view;
}

// ------------------------------------------------------------------ matching

type MatchRow = typeof directMatches.$inferSelect;

/**
 * Puts a listed request to the mandates that fit it, at its one rate. Waiting
 * matches and shares already in count as filled. Auto matches are funded
 * right after; manual ones wait for the lender.
 */
export async function runMatching(
  db: Db,
  deps: MatchDeps,
  loanId: string,
  /** Mandates read once for many requests; their room is used up in place. */
  loaded?: MatchMandate[],
): Promise<MatchRow[]> {
  // Read outside the lock: balances may come from the chain.
  const mandates = loaded ?? (await matchMandates(db, deps));
  const made = await db.transaction(async (tx) => {
    const [loan] = await tx
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, loanId))
      .for("update");
    if (!loan || loan.status !== "open" || !isPricedGrade(loan.grade)) {
      return [];
    }
    const [funded] = await tx
      .select({
        total: sql<string>`coalesce(sum(${directContributions.amount}), 0)`,
      })
      .from(directContributions)
      .where(
        and(
          eq(directContributions.loanId, loan.id),
          isNull(directContributions.reversedAt),
        ),
      );
    const [waiting] = await tx
      .select({
        total: sql<string>`coalesce(sum(${directMatches.amount}), 0)`,
      })
      .from(directMatches)
      .where(
        and(
          eq(directMatches.loanId, loan.id),
          inArray(directMatches.status, [...WAITING_MATCH]),
        ),
      );
    const open =
      loan.principal - Number(funded?.total ?? 0) - Number(waiting?.total ?? 0);
    if (open <= 0) return [];
    // Listed with a rate (or a lender's wallet reservation holds one): later
    // mandates must accept it. Without one, matching sets the clearing rate.
    const fixed =
      loan.aprBps ??
      (loan.product === "invoice"
        ? null
        : await reservedRate(tx, loan.id, deps.nowMs, loan.borrowerUserId));
    const result = matchRequest(
      {
        borrowerUserId: loan.borrowerUserId,
        grade: loan.grade,
        tenorDays: loan.tenorDays,
        open,
        maxAprBps: limitOf(loan),
        fixedAprBps: fixed,
        minShare: MIN_CONTRIBUTION,
        lenders: await lendersSeen(tx, loan.id),
      },
      mandates,
    );
    if (result.allocations.length === 0 || result.aprBps === null) return [];
    const aprBps = result.aprBps;
    if (loan.aprBps === null && loan.product !== "invoice") {
      // The first funding will set it on the book; the matched shares name it.
      await tx
        .update(directLoans)
        .set({ aprBps })
        .where(eq(directLoans.id, loan.id));
    }
    const rows = await tx
      .insert(directMatches)
      .values(
        result.allocations.map((a) => ({
          loanId: loan.id,
          mandateId: a.mandateId,
          lenderUserId: a.lenderUserId,
          amount: a.amount,
          aprBps,
          minAprBps: a.minAprBps,
          mode: a.mode,
          status: a.mode === "auto" ? "funding" : "pending",
          expiresAt:
            a.mode === "manual"
              ? new Date(deps.nowMs + MATCH_APPROVAL_MS)
              : null,
        })),
      )
      .onConflictDoNothing()
      .returning();
    await audit(tx, {
      actorUserId: null,
      action: "direct_loan.matched",
      objectType: "direct_loan",
      objectId: loan.id,
      meta: {
        aprBps,
        matched: rows.reduce((total, row) => total + row.amount, 0),
        mandates: rows.map(
          (row) => `${row.mandateId}:${row.mode}:${row.amount}`,
        ),
      },
    });
    return rows;
  });
  for (const match of made) {
    const mandate = mandates.find((m) => m.id === match.mandateId);
    if (mandate) mandate.room -= match.amount;
    if (match.mode === "auto") await fundAutoMatch(db, deps, match);
  }
  return made;
}

/** Moves the money of an auto match: from saldo, or a custody pull on chain. */
async function fundAutoMatch(
  db: Db,
  deps: MatchDeps,
  match: MatchRow,
): Promise<void> {
  if (!deps.saldoOnchain) {
    try {
      await fundDirectLoan(db, {
        loanId: match.loanId,
        userId: match.lenderUserId,
        amount: match.amount,
        ...(await matchedRate(db, match)),
        riskAccepted: true,
        nowMs: deps.nowMs,
        chain: deps.chain,
      });
    } catch (error) {
      if (!(error instanceof ApiError || error instanceof NotFound)) {
        throw error;
      }
      await markMatch(db, match.id, "failed", deps.nowMs);
      logger.info("match_fund_refused", {
        matchId: match.id,
        code: error instanceof ApiError ? error.code : "NOT_FOUND",
      });
    }
    return;
  }
  const token = deps.idrx?.token;
  const custody = deps.idrx?.custody;
  if (!token || !custody) {
    await markMatch(db, match.id, "failed", deps.nowMs);
    return;
  }
  const holder = await saldoWalletOf(db, match.lenderUserId);
  const key = matchJobKey(match.id);
  await db.transaction(async (tx) => {
    await enqueue(tx, {
      kind: "matchFund",
      idempotencyKey: key,
      sender: "bridge",
      address: token,
      abi: "mockIdrx",
      functionName: "transferFrom",
      args: [holder, custody, BigInt(match.amount) * UNITS],
    });
    await tx
      .update(directMatches)
      .set({ jobKey: key })
      .where(eq(directMatches.id, match.id));
  });
}

async function markMatch(
  db: Db,
  matchId: string,
  status: "failed" | "expired" | "declined" | "void",
  nowMs: number,
): Promise<void> {
  await db
    .update(directMatches)
    .set({ status, decidedAt: new Date(nowMs) })
    .where(
      and(
        eq(directMatches.id, matchId),
        inArray(directMatches.status, [...WAITING_MATCH]),
      ),
    );
}

/** Puts the open requests (or only `loanIds`), oldest first, to the mandates. */
export async function matchOpenLoans(
  db: Db,
  deps: MatchDeps,
  loanIds?: readonly string[],
): Promise<void> {
  if (loanIds?.length === 0) return;
  const open = await db
    .select({ id: directLoans.id })
    .from(directLoans)
    .where(
      and(
        eq(directLoans.status, "open"),
        ...(loanIds ? [inArray(directLoans.id, [...loanIds])] : []),
      ),
    )
    .orderBy(asc(directLoans.listedAt))
    .limit(SWEEP_LIMIT);
  if (open.length === 0) return;
  const mandates = await matchMandates(db, deps);
  for (const loan of open) await runMatching(db, deps, loan.id, mandates);
}

/**
 * One pass over waiting matches: a manual match not answered in time expires,
 * a custody pull the chain refused fails, matches on closed requests are
 * void. The room they free goes to the next mandates.
 */
export async function sweepMatches(
  db: Db,
  deps: MatchDeps,
  /** Every open request, not only those whose matches just ended (the relayer pass). */
  options: { all?: boolean } = {},
): Promise<void> {
  const now = new Date(deps.nowMs);
  const expired = await db
    .update(directMatches)
    .set({ status: "expired", decidedAt: now })
    .where(
      and(
        eq(directMatches.status, "pending"),
        lt(directMatches.expiresAt, now),
      ),
    )
    .returning({ loanId: directMatches.loanId });
  const freed = new Set(expired.map((row) => row.loanId));
  const pulling = await db
    .select({
      id: directMatches.id,
      loanId: directMatches.loanId,
      jobStatus: relayerJobs.status,
    })
    .from(directMatches)
    .innerJoin(
      relayerJobs,
      eq(relayerJobs.idempotencyKey, directMatches.jobKey),
    )
    .where(eq(directMatches.status, "funding"));
  for (const row of pulling) {
    if (["reverted", "failed", "needs_reconcile"].includes(row.jobStatus)) {
      await markMatch(db, row.id, "failed", deps.nowMs);
      freed.add(row.loanId);
    }
  }
  const closed = await db
    .select({ id: directMatches.id })
    .from(directMatches)
    .innerJoin(directLoans, eq(directLoans.id, directMatches.loanId))
    .where(
      and(
        inArray(directMatches.status, [...WAITING_MATCH]),
        inArray(directLoans.status, ["cancelled", "rejected", "active"]),
        // A pull on its way finishes in its handler, which gives it back.
        isNull(directMatches.jobKey),
      ),
    );
  for (const row of closed) await markMatch(db, row.id, "void", deps.nowMs);
  await matchOpenLoans(db, deps, options.all ? undefined : [...freed]);
}

/** The lender says no to a manual match: its room goes to the next mandate. */
export async function declineMatch(
  db: Db,
  deps: MatchDeps,
  input: { matchId: string; userId: string },
): Promise<void> {
  const [match] = await db
    .select()
    .from(directMatches)
    .where(eq(directMatches.id, input.matchId));
  if (!match || match.lenderUserId !== input.userId) throw new NotFound();
  if (match.status !== "pending") throw new ApiError(409, "MATCH_NOT_PENDING");
  await markMatch(db, match.id, "declined", deps.nowMs);
  await audit(db, {
    actorUserId: input.userId,
    action: "direct_match.declined",
    objectType: "direct_loan",
    objectId: match.loanId,
  });
  await runMatching(db, deps, match.loanId);
}

/** A manual match the lender is about to fund: still theirs, and how much. */
export async function pendingMatch(
  db: Db,
  input: { matchId: string; userId: string; nowMs: number },
): Promise<MatchRow> {
  const [match] = await db
    .select()
    .from(directMatches)
    .where(eq(directMatches.id, input.matchId));
  if (!match || match.lenderUserId !== input.userId) throw new NotFound();
  if (
    match.status !== "pending" ||
    (match.expiresAt && match.expiresAt.getTime() <= input.nowMs)
  ) {
    throw new ApiError(409, "MATCH_NOT_PENDING");
  }
  return match;
}

// --------------------------------------------------------------------- views

export interface LenderMatchView {
  id: string;
  loanId: string;
  /** An invoice is priced by its grade, so funding one names no rate. */
  product: "cashflow" | "invoice";
  businessName: string;
  grade: string | null;
  tenorDays: number;
  amount: number;
  /** The request's one rate, and what the lender keeps of it. */
  aprBps: number;
  netBps: number;
  minAprBps: number;
  mode: "auto" | "manual";
  status: string;
  expiresAt: string | null;
  createdAt: string;
}

/** The lender's matches, newest first. */
export async function lenderMatches(
  db: Db,
  userId: string,
): Promise<LenderMatchView[]> {
  const rows = await db
    .select({ match: directMatches, loan: directLoans })
    .from(directMatches)
    .innerJoin(directLoans, eq(directLoans.id, directMatches.loanId))
    .where(eq(directMatches.lenderUserId, userId))
    .orderBy(desc(directMatches.createdAt))
    .limit(50);
  return rows.map(({ match, loan }) => ({
    id: match.id,
    loanId: match.loanId,
    product: loan.product === "invoice" ? "invoice" : "cashflow",
    businessName: loan.businessName,
    grade: loan.grade,
    tenorDays: loan.tenorDays,
    amount: match.amount,
    aprBps: match.aprBps,
    netBps: lenderNetBps(match.aprBps),
    minAprBps: match.minAprBps,
    mode: match.mode === "manual" ? "manual" : "auto",
    status: match.status,
    expiresAt: match.expiresAt?.toISOString() ?? null,
    createdAt: match.createdAt.toISOString(),
  }));
}

export interface MatchPreviewView {
  /**
   * The rate the request would be listed at; at most the borrower's limit.
   * Null when no mandate fits: the first lender names it.
   */
  aprBps: number | null;
  maxAprBps: number;
  /** How much the mandates that fit would put in now, and how many lenders. */
  filled: number;
  lenders: number;
  /** Every active mandate and whether it fits, without saying whose. */
  mandates: Array<{
    minAprBps: number;
    fits: boolean;
    reason: MismatchReason | null;
  }>;
}

/** What matching would give the borrower's scored request now. */
export async function matchPreview(
  db: Db,
  money: MandateMoney,
  input: { loanId: string; userId: string },
): Promise<MatchPreviewView> {
  const [loan] = await db
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, input.loanId));
  if (!loan || loan.borrowerUserId !== input.userId) throw new NotFound();
  const mandates = await matchMandates(db, money);
  const result = await previewMatch(db, money, loan, MIN_CONTRIBUTION);
  const limit = limitOf(loan);
  const why = new Map(
    (result?.unmatched ?? []).map((u) => [u.mandateId, u.reason]),
  );
  const grade = isPricedGrade(loan.grade) ? loan.grade : null;
  return {
    aprBps: result?.aprBps ?? loan.aprBps,
    maxAprBps: limit,
    filled: result?.filled ?? 0,
    lenders: result?.allocations.length ?? 0,
    mandates: mandates
      .filter((m: MatchMandate) => m.lenderUserId !== loan.borrowerUserId)
      .map((m) => {
        const reason =
          why.get(m.id) ??
          (grade
            ? mismatchOf(
                m,
                {
                  borrowerUserId: loan.borrowerUserId,
                  grade,
                  tenorDays: loan.tenorDays,
                  minShare: MIN_CONTRIBUTION,
                },
                limit,
              )
            : "GRADE");
        return {
          minAprBps: m.minAprBps,
          fits: reason === null,
          reason,
        };
      })
      .sort((a, b) => a.minAprBps - b.minAprBps),
  };
}

// ------------------------------------------------------------------- relayer

/**
 * Runs when custody's pull from a lender's saldo wallet is mined: records the
 * share (custody funds the book for it), or sends the money back when the
 * request can no longer take it.
 */
export function matchFundedHandler(
  chain: Pick<DirectChain, "book" | "invoiceBook" | "idrx" | "custody">,
  clock: Clock = systemClock,
): JobHandler {
  return async (tx, job, receipt) => {
    const db = tx as unknown as Db;
    const found = MATCH_KEY.exec(job.idempotencyKey);
    if (!found) throw new Error("not a match funding job");
    const matchId = found[1] as string;
    const [match] = await db
      .select()
      .from(directMatches)
      .where(eq(directMatches.id, matchId));
    if (!match) throw new Error("match funding job without its match");
    const holder = getAddress(String((job.args as unknown[])[0]));
    const units = movedToCustody(receipt, chain.idrx, holder, chain.custody);
    const amount = Number(units / UNITS);
    if (amount < 1) throw new Error("no transfer to custody in the receipt");
    try {
      if (!LIVE_MATCH.includes(match.status as (typeof LIVE_MATCH)[number])) {
        throw new ApiError(409, "MATCH_NOT_PENDING");
      }
      await fundDirectLoan(db, {
        loanId: match.loanId,
        userId: match.lenderUserId,
        amount,
        ...(await matchedRate(db, match)),
        riskAccepted: true,
        nowMs: clock.nowMs(),
        fromChain: true,
        // Custody now holds it and funds the book like any saldo share.
        chain: { ...chain, saldoOnchain: true } as DirectChain,
      });
    } catch (error) {
      if (!(error instanceof ApiError || error instanceof NotFound)) {
        throw error;
      }
      await markMatch(db, match.id, "void", clock.nowMs());
      // Filled or closed while the pull was on its way: it goes back.
      await enqueue(db, {
        kind: "saldoProof",
        idempotencyKey: `match-back:${job.id}`,
        sender: "bridge",
        address: chain.idrx,
        abi: "mockIdrx",
        functionName: "transfer",
        args: [holder, units],
      });
    }
  };
}

/** Sends `amount` from saldo for a manual match (saldo not on chain). */
export async function approveMatchFromSaldo(
  db: Db,
  deps: MatchDeps,
  input: { matchId: string; userId: string },
): Promise<MatchRow> {
  const match = await pendingMatch(db, { ...input, nowMs: deps.nowMs });
  if (deps.saldoOnchain) throw new ApiError(409, "SIGNATURE_REQUIRED");
  await fundDirectLoan(db, {
    loanId: match.loanId,
    userId: input.userId,
    amount: match.amount,
    ...(await matchedRate(db, match)),
    riskAccepted: true,
    nowMs: deps.nowMs,
    chain: deps.chain,
  });
  return match;
}
