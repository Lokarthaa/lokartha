/**
 * The level 1 mirror on DirectLoanBook (docs/ONCHAIN.md, stage 1).
 *
 * The database stays the record and the money users see does not change. Each
 * step only queues relayer jobs, in the same DB transaction as the change that
 * causes it, inside a savepoint: if queueing fails, the savepoint is undone,
 * `chain_error` says why, and the user's action still goes through.
 *
 * Custodial proxy: the bridge account (custody of the IDRX behind the Rupiah
 * saldo) acts on chain for every user. It is the borrower (so the principal
 * comes back to custody when a loan fills) and the one lender: per-user shares
 * stay in the database.
 *
 * Stage 2: a lender who signed in with their own wallet funds, claims and
 * refunds on the book themselves; the database records those only from
 * verified receipts (services/direct-loans.ts, `fundDirectLoanFromWallet`).
 * Custody acts only for saldo shares.
 *
 * Calls of different senders are not ordered by the outbox, so the bridge's
 * calls for a loan are queued only once its `create` is confirmed (the
 * `directCreate` handler catches up on what happened meanwhile), and a refund
 * only once its `cancel` is confirmed.
 */
import { buildSchedule, directLoanBookAbi } from "@lokartha/shared";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import {
  type Address,
  getAddress,
  type Hex,
  maxUint256,
  type PublicClient,
  parseEventLogs,
  TransactionReceiptNotFoundError,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loanIdOf, newSalt, saltedCommitment } from "../chain/ids";
import type { ApiConfig } from "../config";
import { encryptJson, hmacHex } from "../crypto";
import type { Db } from "../db/client";
import {
  directContributions,
  directInstallments,
  directLoans,
  relayerJobs,
} from "../db/schema";
import { logger } from "../logger";
import type { JobHandler } from "../relayer/handlers";
import { enqueue, type JobReceipt } from "../relayer/jobs";
import {
  ATTESTATION_DOMAIN,
  ATTESTATION_TTL_S,
  ATTESTATION_TYPES,
  VERIFIER_KIND_DEV,
} from "./attestations";
import { audit } from "./audit";

type LoanRow = typeof directLoans.$inferSelect;
export type DirectChainStatus = LoanRow["chainStatus"];

/** What the mirror needs from the config; absent when `DIRECT_ONCHAIN` is off. */
export interface DirectChain {
  chainId: number;
  book: Address;
  idrx: Address;
  registry: Address;
  /** The bridge account: custody, the on-chain borrower and lender. */
  custody: Address;
  attestorKey: Hex;
  nullifierKey: Uint8Array;
  columnKey: Uint8Array;
}

export function directChainOf(config: ApiConfig): DirectChain | undefined {
  if (!config.directOnchain) return undefined;
  const { chain } = config;
  return {
    chainId: chain.chainId,
    book: chain.deployments.directLoanBook,
    idrx: chain.deployments.mockIdrx,
    registry: chain.deployments.attestationRegistry,
    custody: privateKeyToAccount(chain.keys.bridge).address,
    attestorKey: chain.keys.attestor,
    nullifierKey: config.nullifierKey,
    columnKey: config.columnKey,
  };
}

// ---------------------------------------------------------------- amounts

/** MockIDRX has 2 decimals: one Rupiah is 100 units. */
export const UNITS_PER_RUPIAH = 100n;
export const units = (rupiah: number): bigint =>
  BigInt(rupiah) * UNITS_PER_RUPIAH;

/** Limits of DirectLoanBook (contracts/src/types/LokarthaTypes.sol). */
const MIN_PRINCIPAL = 2_000_000;
const MAX_PRINCIPAL = 25_000_000;
const MIN_WEEKS = 2;
const MAX_WEEKS = 12;
const MAX_APR_BPS = 3_600;
const DEFAULT_AFTER_DAYS = 90;
const WAD = 10n ** 18n;
const BPS_TIMES_WEEKS = 520_000n;

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** `LoanMath.weeklyInstallment`, the same integer steps: the cap `create` checks. */
export function chainInstallment(
  principalUnits: bigint,
  aprBps: number,
  termWeeks: number,
): bigint {
  if (termWeeks < MIN_WEEKS || termWeeks > MAX_WEEKS) {
    throw new Error("term out of range");
  }
  if (aprBps < 0 || aprBps > MAX_APR_BPS) throw new Error("apr out of range");
  let raw: bigint;
  if (aprBps === 0) {
    raw = ceilDiv(principalUnits, BigInt(termWeeks));
  } else {
    const r = (BigInt(aprBps) * WAD) / BPS_TIMES_WEEKS;
    const growth = WAD + r;
    let pow = WAD;
    for (let i = 0; i < termWeeks; i++) pow = (pow * growth) / WAD;
    raw = ceilDiv(principalUnits * (r * pow), (pow - WAD) * WAD);
  }
  return ceilDiv(raw, UNITS_PER_RUPIAH) * UNITS_PER_RUPIAH;
}

/** What `create` accepts: from the principal up to the on-chain annuity. */
export function totalDueFits(
  principal: bigint,
  totalDue: bigint,
  aprBps: number,
  termWeeks: number,
): boolean {
  const cap =
    chainInstallment(principal, aprBps, termWeeks) * BigInt(termWeeks);
  return (
    totalDue >= principal &&
    totalDue <= cap &&
    totalDue % UNITS_PER_RUPIAH === 0n
  );
}

export type MirrorPlan =
  | {
      ok: true;
      principal: bigint;
      totalDue: bigint;
      aprBps: number;
      termWeeks: number;
    }
  | { ok: false; reason: string };

/**
 * What `create` will be called with, or why the loan cannot be mirrored. The
 * total is the database schedule's own, so both sides owe the same.
 */
export function mirrorPlan(
  loan: Pick<LoanRow, "product" | "principal" | "aprBps" | "tenorDays">,
): MirrorPlan {
  if (loan.product !== "cashflow") {
    return { ok: false, reason: "INVOICE_NOT_MIRRORED" };
  }
  if (loan.principal < MIN_PRINCIPAL || loan.principal > MAX_PRINCIPAL) {
    return { ok: false, reason: "PRINCIPAL_OUT_OF_RANGE" };
  }
  const termWeeks = Math.ceil(loan.tenorDays / 7);
  if (termWeeks < MIN_WEEKS || termWeeks > MAX_WEEKS) {
    return { ok: false, reason: "TERM_OUT_OF_RANGE" };
  }
  if (loan.aprBps < 0 || loan.aprBps > MAX_APR_BPS) {
    return { ok: false, reason: "APR_OUT_OF_RANGE" };
  }
  const schedule = buildSchedule({
    principal: loan.principal,
    aprBps: loan.aprBps,
    tenorDays: loan.tenorDays,
    repayment: "weekly",
    // The amounts do not depend on the start date.
    startDate: "2026-01-05",
  });
  const principal = units(loan.principal);
  const totalDue = units(schedule.reduce((a, row) => a + row.amount, 0));
  if (!totalDueFits(principal, totalDue, loan.aprBps, termWeeks)) {
    return { ok: false, reason: "TOTAL_DUE_OUT_OF_RANGE" };
  }
  return { ok: true, principal, totalDue, aprBps: loan.aprBps, termWeeks };
}

// ---------------------------------------------------------------- queueing

const MAX_ERROR = 200;
const messageOf = (error: unknown): string =>
  (error instanceof Error ? error.message : String(error)).slice(0, MAX_ERROR);

/** The idempotency key of a loan's step; the handlers read the loan id back from it. */
const keyOf = (loanId: string, step: string): string =>
  `direct:${loanId}:${step}`;
const LOAN_KEY = /^direct:([0-9a-f-]{36}):/;

/**
 * Runs `work` in a savepoint. If it throws, only the savepoint is undone: the
 * reason is kept on the loan and the caller's transaction carries on.
 */
async function safely(
  tx: Db,
  loanId: string,
  step: string,
  work: (sp: Db) => Promise<void>,
): Promise<void> {
  try {
    await tx.transaction(async (sp) => work(sp as unknown as Db));
  } catch (error) {
    const reason = `${step}: ${messageOf(error)}`.slice(0, MAX_ERROR);
    logger.error("direct_chain_mirror_failed", { loanId, step, reason });
    await tx
      .update(directLoans)
      .set({ chainError: reason })
      .where(eq(directLoans.id, loanId));
  }
}

async function loanRow(tx: Db, loanId: string): Promise<LoanRow | undefined> {
  const [row] = await tx
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, loanId));
  return row;
}

/**
 * Makes sure `later` sorts after `earlier` in its sender's queue. The outbox
 * orders by `created_at` then a random id, and two inserts in one transaction
 * can share a timestamp (PGlite shows it): `create` before its `record`, or a
 * `fund` before its `approve`, would revert, and a revert is final.
 */
async function keepOrder(
  tx: Db,
  earlierKey: string,
  laterKey: string,
): Promise<void> {
  await tx.execute(sql`
    update relayer_jobs as later
    set created_at = earlier.created_at + interval '1 millisecond'
    from relayer_jobs as earlier
    where earlier.idempotency_key = ${earlierKey}
      and later.idempotency_key = ${laterKey}
      and later.status = 'queued'
      and later.created_at <= earlier.created_at`);
}

/** A call by the bridge, after its one-time approval of the book. */
async function bridgeCall(
  tx: Db,
  chain: Pick<DirectChain, "book" | "idrx" | "custody">,
  loanId: string,
  step: string,
  functionName: "fund" | "repay" | "refund" | "claim" | "claimPlatform",
  args: readonly unknown[],
): Promise<void> {
  // Queued once; it stays ahead of every later bridge call.
  const approveKey = `direct:approve:${chain.book}:${chain.custody}`;
  await enqueue(tx, {
    kind: "directStep",
    idempotencyKey: approveKey,
    sender: "bridge",
    address: chain.idrx,
    abi: "mockIdrx",
    functionName: "approve",
    args: [chain.book, maxUint256],
  });
  await enqueue(tx, {
    kind: "directStep",
    idempotencyKey: keyOf(loanId, step),
    sender: "bridge",
    address: chain.book,
    abi: "directLoanBook",
    functionName,
    args,
  });
  await keepOrder(tx, approveKey, keyOf(loanId, step));
}

/** Statuses in which the request exists on chain (its `create` is confirmed). */
const ON_CHAIN: readonly DirectChainStatus[] = ["open", "active", "defaulted"];

/**
 * The borrower accepted the offer and the request is listed: attest the score
 * and queue `create`. A loan that cannot be mirrored is marked `skipped`.
 */
export async function mirrorOpened(
  tx: Db,
  chain: DirectChain | undefined,
  loan: LoanRow,
  nowMs: number,
): Promise<void> {
  if (!chain || loan.chainStatus !== "none") return;
  const plan = mirrorPlan(loan);
  if (!plan.ok) {
    await tx
      .update(directLoans)
      .set({ chainStatus: "skipped", chainError: plan.reason })
      .where(eq(directLoans.id, loan.id));
    return;
  }
  await safely(tx, loan.id, "open", async (sp) => {
    const nowS = Math.floor(nowMs / 1000);
    const loanId = loanIdOf(loan.applicationRef);
    const nullifier: Hex = `0x${hmacHex(chain.nullifierKey, `direct-attest:${loan.id}`)}`;
    const salt = newSalt();
    const message = {
      applicationRef: loanId,
      // Score, grade, rules and the proof's claim id: no personal data.
      commitment: saltedCommitment(salt, {
        kind: "direct-score",
        score: loan.score,
        grade: loan.grade,
        rulesVersion: loan.rulesVersion,
        claimId: loan.incomeClaimId,
      }),
      // A little in the past, so a node clock behind ours never sees it as future.
      periodEnd: BigInt(nowS - 300),
      nullifier,
      verifierKind: VERIFIER_KIND_DEV,
      deadline: BigInt(nowS + ATTESTATION_TTL_S),
    };
    const signature = await privateKeyToAccount(
      chain.attestorKey,
    ).signTypedData({
      domain: {
        ...ATTESTATION_DOMAIN,
        chainId: chain.chainId,
        verifyingContract: chain.registry,
      },
      types: ATTESTATION_TYPES,
      primaryType: "Attestation",
      message,
    });
    await enqueue(sp, {
      kind: "directRecord",
      idempotencyKey: keyOf(loan.id, "record"),
      sender: "relayer",
      address: chain.registry,
      abi: "attestationRegistry",
      functionName: "record",
      args: [message, signature],
    });
    // Same sender, queued after: mined once the attestation is.
    await enqueue(sp, {
      kind: "directCreate",
      idempotencyKey: keyOf(loan.id, "create"),
      sender: "relayer",
      address: chain.book,
      abi: "directLoanBook",
      functionName: "create",
      args: [
        loanId,
        chain.custody,
        plan.principal,
        plan.aprBps,
        plan.termWeeks,
        plan.totalDue,
        nullifier,
      ],
    });
    await keepOrder(sp, keyOf(loan.id, "record"), keyOf(loan.id, "create"));
    await sp
      .update(directLoans)
      .set({
        chainLoanId: loanId,
        chainBook: chain.book,
        chainStatus: "opening",
        chainError: null,
        chainAttestationId: nullifier,
        chainSaltEnc: encryptJson(chain.columnKey, salt),
      })
      .where(eq(directLoans.id, loan.id));
  });
}

/**
 * A lender's share went in. `fundedBefore` (Rupiah) makes the key unique per
 * share. Before `create` is confirmed nothing is queued: its handler catches up.
 */
export async function mirrorFunded(
  tx: Db,
  chain: DirectChain | undefined,
  input: { loanId: string; amount: number; fundedBefore: number },
): Promise<void> {
  if (!chain) return;
  const loan = await loanRow(tx, input.loanId);
  if (!loan?.chainLoanId || !ON_CHAIN.includes(loan.chainStatus)) return;
  const chainLoanId = loan.chainLoanId;
  // `fundedBefore` counts wallet shares too (stage 2). Custody never sends more
  // than the database says is left: the book would refuse it, and a refused
  // job is final. A wallet share the database has not heard of yet can still
  // take the room first; reconcile reports that as drift.
  if (input.fundedBefore + input.amount > loan.principal) {
    await tx
      .update(directLoans)
      .set({ chainError: "drift: custody share above what is left" })
      .where(eq(directLoans.id, loan.id));
    return;
  }
  await safely(tx, loan.id, "fund", (sp) =>
    bridgeCall(sp, chain, loan.id, `fund:${input.fundedBefore}`, "fund", [
      chainLoanId,
      units(input.amount),
    ]),
  );
}

/**
 * The borrower paid. Only the part that went to the schedule is mirrored (the
 * late fee stays off-chain, like the contract says). `paidBefore` is what the
 * schedule had received, which keys each payment. Once repaid, custody takes
 * the lenders' and the platform's parts back out.
 */
export async function mirrorRepaid(
  tx: Db,
  chain: DirectChain | undefined,
  input: {
    loanId: string;
    toSchedule: number;
    paidBefore: number;
    closed: boolean;
  },
): Promise<void> {
  if (!chain) return;
  const loan = await loanRow(tx, input.loanId);
  if (!loan?.chainLoanId || !ON_CHAIN.includes(loan.chainStatus)) return;
  const chainLoanId = loan.chainLoanId;
  await safely(tx, loan.id, "repay", async (sp) => {
    if (input.toSchedule > 0) {
      await bridgeCall(
        sp,
        chain,
        loan.id,
        `repay:${input.paidBefore}`,
        "repay",
        [chainLoanId, units(input.toSchedule)],
      );
    }
    if (input.closed) await queueClaims(sp, chain, loan.id, chainLoanId);
  });
}

async function queueClaims(
  tx: Db,
  chain: Pick<DirectChain, "book" | "idrx" | "custody">,
  loanId: string,
  chainLoanId: string,
): Promise<void> {
  // Custody claims only when it holds a share: wallet lenders claim their own,
  // and a claim of nothing reverts.
  const [held] = await tx
    .select({ id: directContributions.id })
    .from(directContributions)
    .where(
      and(
        eq(directContributions.loanId, loanId),
        eq(directContributions.source, "saldo"),
      ),
    )
    .limit(1);
  if (held) {
    await bridgeCall(tx, chain, loanId, "claim", "claim", [chainLoanId]);
  }
  await bridgeCall(tx, chain, loanId, "claim-platform", "claimPlatform", [
    chainLoanId,
  ]);
}

/**
 * The request was cancelled or ran out of time: queue `cancel` (the relayer is
 * OPERATOR). The refund to custody waits for its confirmation.
 */
export async function mirrorCancelled(
  tx: Db,
  chain: Pick<DirectChain, "book"> | undefined,
  loanId: string,
): Promise<void> {
  if (!chain) return;
  const loan = await loanRow(tx, loanId);
  if (
    !loan?.chainLoanId ||
    (loan.chainStatus !== "opening" && loan.chainStatus !== "open")
  ) {
    return;
  }
  const chainLoanId = loan.chainLoanId;
  await safely(tx, loan.id, "cancel", async (sp) => {
    await enqueue(sp, {
      kind: "directCancel",
      idempotencyKey: keyOf(loan.id, "cancel"),
      sender: "relayer",
      address: chain.book,
      abi: "directLoanBook",
      functionName: "cancel",
      args: [chainLoanId],
    });
  });
}

// ---------------------------------------------------------------- after a receipt

const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";

function bookEvents(
  receipt: JobReceipt,
  book: Address,
  chainLoanId: string,
): string[] {
  return receipt.logs
    .filter(
      (log) =>
        log.address === getAddress(book) &&
        typeof log.args === "object" &&
        log.args !== null &&
        !Array.isArray(log.args) &&
        lower((log.args as Record<string, unknown>).id) ===
          chainLoanId.toLowerCase(),
    )
    .map((log) => log.eventName);
}

async function lockedLoanOf(
  tx: Db,
  idempotencyKey: string,
): Promise<LoanRow | undefined> {
  const loanId = LOAN_KEY.exec(idempotencyKey)?.[1];
  if (!loanId) return undefined;
  const [row] = await tx
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, loanId))
    .for("update");
  return row;
}

const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);

/**
 * The handlers of the mirror's job kinds. `custody` is the bridge address;
 * `idrx` and `book` come from the deployments file.
 */
export function directChainHandlers(chain: {
  book: Address;
  idrx: Address;
  custody: Address;
}): {
  created: JobHandler;
  cancelled: JobHandler;
  step: JobHandler;
} {
  const created: JobHandler = async (tx, job, receipt) => {
    const db = tx as unknown as Db;
    const loan = await lockedLoanOf(db, job.idempotencyKey);
    if (!loan?.chainLoanId) throw new Error("no direct loan for this job");
    if (
      !bookEvents(receipt, chain.book, loan.chainLoanId).includes("LoanCreated")
    ) {
      throw new Error("no matching LoanCreated event");
    }
    await db
      .update(directLoans)
      .set({ chainStatus: "open", chainError: null })
      .where(eq(directLoans.id, loan.id));
    const chainLoanId = loan.chainLoanId;
    // Catch up on what happened while `create` was on its way.
    if (loan.status === "cancelled" || loan.status === "rejected") {
      await enqueue(db, {
        kind: "directCancel",
        idempotencyKey: keyOf(loan.id, "cancel"),
        sender: "relayer",
        address: chain.book,
        abi: "directLoanBook",
        functionName: "cancel",
        args: [chainLoanId],
      });
      return;
    }
    // Only what custody holds: wallet shares went into the book themselves.
    const shares = await db
      .select({ amount: directContributions.amount })
      .from(directContributions)
      .where(
        and(
          eq(directContributions.loanId, loan.id),
          eq(directContributions.source, "saldo"),
        ),
      );
    const funded = sum(shares.map((row) => row.amount));
    if (funded > 0) {
      await bridgeCall(db, chain, loan.id, "fund:catchup", "fund", [
        chainLoanId,
        units(funded),
      ]);
    }
    const installments = await db
      .select({ paid: directInstallments.paid })
      .from(directInstallments)
      .where(eq(directInstallments.loanId, loan.id));
    const paid = sum(installments.map((row) => row.paid));
    if (paid > 0) {
      await bridgeCall(db, chain, loan.id, "repay:catchup", "repay", [
        chainLoanId,
        units(paid),
      ]);
    }
    if (loan.status === "repaid") {
      await queueClaims(db, chain, loan.id, chainLoanId);
    }
  };

  const cancelled: JobHandler = async (tx, job, receipt) => {
    const db = tx as unknown as Db;
    const loan = await lockedLoanOf(db, job.idempotencyKey);
    if (!loan?.chainLoanId) throw new Error("no direct loan for this job");
    if (
      !bookEvents(receipt, chain.book, loan.chainLoanId).includes("Cancelled")
    ) {
      throw new Error("no matching Cancelled event");
    }
    await db
      .update(directLoans)
      .set({ chainStatus: "cancelled" })
      .where(eq(directLoans.id, loan.id));
    // Custody put money in only if a fund call was queued and did not revert.
    const [funded] = await db
      .select({ id: relayerJobs.id })
      .from(relayerJobs)
      .where(
        and(
          like(relayerJobs.idempotencyKey, keyOf(loan.id, "fund:%")),
          inArray(relayerJobs.status, [
            "queued",
            "sending",
            "sent",
            "confirmed",
          ]),
        ),
      )
      .limit(1);
    if (funded) {
      await bridgeCall(db, chain, loan.id, "refund", "refund", [
        loan.chainLoanId,
      ]);
    }
  };

  const STATUS_OF_EVENT: Record<string, DirectChainStatus> = {
    Activated: "active",
    Closed: "repaid",
    Defaulted: "defaulted",
  };
  const step: JobHandler = async (tx, job, receipt) => {
    const db = tx as unknown as Db;
    const loan = await lockedLoanOf(db, job.idempotencyKey);
    // The one-time approval belongs to no loan.
    if (!loan?.chainLoanId) return;
    const next = bookEvents(receipt, chain.book, loan.chainLoanId)
      .map((name) => STATUS_OF_EVENT[name])
      .filter((status): status is DirectChainStatus => status !== undefined)
      .at(-1);
    if (next && next !== loan.chainStatus) {
      await db
        .update(directLoans)
        .set({ chainStatus: next })
        .where(eq(directLoans.id, loan.id));
    }
  };

  return { created, cancelled, step };
}

// ---------------------------------------------------------------- reconciling

/** `DirectLoanBook.Status`, in order. */
const CHAIN_STATUS_BY_INDEX: readonly (DirectChainStatus | null)[] = [
  null,
  "open",
  "active",
  "repaid",
  "cancelled",
  "defaulted",
];

export interface ChainLoan {
  status: number;
  termWeeks: number;
  startedAt: bigint;
  principal: bigint;
  funded: bigint;
  totalDue: bigint;
  repaid: bigint;
}

/** A DirectLoanBook event a lender's own transaction made. */
export interface BookEvent {
  /** The contract that emitted it. */
  address: Address;
  eventName: "Funded" | "Activated" | "Claimed" | "Refunded";
  id: Hex;
  /** The lender (Funded, Claimed, Refunded); null for Activated. */
  lender: Address | null;
  /** Units moved (Funded, Claimed, Refunded); the principal for Activated. */
  amount: bigint;
}

/** A mined transaction: its status, where it was sent and its book events. */
export interface BookReceipt {
  success: boolean;
  to: Address | null;
  from: Address;
  events: BookEvent[];
}

/** What the server reads from DirectLoanBook; injectable so tests never need a chain. */
export interface DirectBookGateway {
  loanOf(book: Address, id: Hex): Promise<ChainLoan>;
  /** Units `lender` can `claim` now. */
  claimable(book: Address, id: Hex, lender: Address): Promise<bigint>;
  /** Units `lender` put into the loan (0 once refunded). */
  shareOf(book: Address, id: Hex, lender: Address): Promise<bigint>;
  /** The mined transaction `hash`, or null while it is unknown or pending. */
  receipt(hash: Hex): Promise<BookReceipt | null>;
}

const BOOK_EVENTS = new Set(["Funded", "Activated", "Claimed", "Refunded"]);

export function directBookGateway(
  client: Pick<PublicClient, "readContract" | "getTransactionReceipt">,
): DirectBookGateway {
  return {
    async loanOf(book, id) {
      const loan = await client.readContract({
        address: book,
        abi: directLoanBookAbi,
        functionName: "loanOf",
        args: [id],
      });
      return {
        status: Number(loan.status),
        termWeeks: Number(loan.termWeeks),
        startedAt: BigInt(loan.startedAt),
        principal: BigInt(loan.principal),
        funded: BigInt(loan.funded),
        totalDue: BigInt(loan.totalDue),
        repaid: BigInt(loan.repaid),
      };
    },
    claimable: (book, id, lender) =>
      client.readContract({
        address: book,
        abi: directLoanBookAbi,
        functionName: "claimable",
        args: [id, lender],
      }),
    shareOf: (book, id, lender) =>
      client.readContract({
        address: book,
        abi: directLoanBookAbi,
        functionName: "shareOf",
        args: [id, lender],
      }),
    async receipt(hash) {
      let receipt: Awaited<ReturnType<typeof client.getTransactionReceipt>>;
      try {
        receipt = await client.getTransactionReceipt({ hash });
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
      const events: BookEvent[] = [];
      for (const log of parseEventLogs({
        abi: directLoanBookAbi,
        logs: receipt.logs,
        strict: false,
      })) {
        if (!BOOK_EVENTS.has(log.eventName)) continue;
        const args = log.args as Record<string, unknown>;
        events.push({
          address: getAddress(log.address),
          eventName: log.eventName as BookEvent["eventName"],
          id: args.id as Hex,
          lender:
            typeof args.lender === "string" ? getAddress(args.lender) : null,
          amount: BigInt(
            (args.amount ?? args.principal ?? 0n) as bigint | number,
          ),
        });
      }
      return {
        success: receipt.status === "success",
        to: receipt.to ? getAddress(receipt.to) : null,
        from: getAddress(receipt.from),
        events,
      };
    },
  };
}

/**
 * Whether the book and the database disagree on how much went in: "drift: …",
 * or null. Not judged while custody still has a `fund` on its way.
 */
async function fundingDrift(
  db: Db,
  loanId: string,
  onChain: ChainLoan,
): Promise<string | null> {
  if (onChain.status === 0) return null;
  const [pending] = await db
    .select({ id: relayerJobs.id })
    .from(relayerJobs)
    .where(
      and(
        like(relayerJobs.idempotencyKey, keyOf(loanId, "fund:%")),
        inArray(relayerJobs.status, ["queued", "sending", "sent"]),
      ),
    )
    .limit(1);
  if (pending) return null;
  const shares = await db
    .select({ amount: directContributions.amount })
    .from(directContributions)
    .where(eq(directContributions.loanId, loanId));
  // A refund empties the shares on chain but `funded` stays: compare `funded`.
  const inDb = units(sum(shares.map((row) => row.amount)));
  return inDb === onChain.funded
    ? null
    : `drift: funded ${inDb} in the database, ${onChain.funded} on chain`;
}

/** `LoanMath.daysPastDue` of the on-chain loan. */
export function chainDaysPastDue(loan: ChainLoan, nowS: number): number {
  if (loan.totalDue === 0n || loan.termWeeks === 0) return 0;
  const weeks = BigInt(loan.termWeeks);
  const k = (loan.repaid * weeks) / loan.totalDue + 1n;
  if (k > weeks) return 0;
  const dueTs = loan.startedAt + k * 7n * 86_400n;
  const now = BigInt(nowS);
  return now > dueTs ? Number((now - dueTs) / 86_400n) : 0;
}

/**
 * Brings `chain_status` in line with the contract, keeps the last reverted
 * call in `chain_error`, and queues what the database decided on its own:
 * a cancel for a request it closed, and `markDefault` once the contract
 * would accept it (more than 90 days late by its own clock).
 */
export async function reconcileDirectChain(
  db: Db,
  chain: DirectChain,
  gateway: Pick<DirectBookGateway, "loanOf">,
  nowMs: number,
): Promise<{ checked: number; updated: number }> {
  const loans = await db
    .select()
    .from(directLoans)
    .where(
      inArray(directLoans.chainStatus, [
        "opening",
        "open",
        "active",
        "defaulted",
      ]),
    );
  let updated = 0;
  for (const candidate of loans) {
    if (!candidate.chainLoanId) continue;
    const book = (candidate.chainBook ?? chain.book) as Address;
    let onChain: ChainLoan;
    try {
      onChain = await gateway.loanOf(book, candidate.chainLoanId as Hex);
    } catch (error) {
      logger.error("direct_chain_read_failed", {
        loanId: candidate.id,
        reason: messageOf(error),
      });
      continue;
    }
    const [problem] = await db
      .select({
        functionName: relayerJobs.functionName,
        lastError: relayerJobs.lastError,
      })
      .from(relayerJobs)
      .where(
        and(
          like(relayerJobs.idempotencyKey, keyOf(candidate.id, "%")),
          inArray(relayerJobs.status, ["reverted", "failed"]),
        ),
      )
      .orderBy(sql`${relayerJobs.updatedAt} desc`)
      .limit(1);
    const drift = await fundingDrift(db, candidate.id, onChain);
    const changed = await db.transaction(async (tx) => {
      const [loan] = await tx
        .select()
        .from(directLoans)
        .where(eq(directLoans.id, candidate.id))
        .for("update");
      if (!loan?.chainLoanId) return false;
      const status =
        CHAIN_STATUS_BY_INDEX[onChain.status] ??
        // Not created yet: still on its way.
        loan.chainStatus;
      // Reported, never fixed by itself: someone has to look at it.
      const reasons = [
        drift,
        problem
          ? `${problem.functionName}: ${problem.lastError ?? "reverted"}`
          : null,
      ].filter((reason): reason is string => reason !== null);
      const error =
        reasons.length > 0
          ? reasons.join("; ").slice(0, MAX_ERROR)
          : loan.chainError;
      const dirty = status !== loan.chainStatus || error !== loan.chainError;
      if (dirty) {
        await tx
          .update(directLoans)
          .set({ chainStatus: status, chainError: error })
          .where(eq(directLoans.id, loan.id));
      }
      const tdb = tx as unknown as Db;
      if (
        status === "open" &&
        (loan.status === "cancelled" || loan.status === "rejected")
      ) {
        await mirrorCancelled(tdb, chain, loan.id);
      }
      if (
        status === "active" &&
        loan.status === "defaulted" &&
        chainDaysPastDue(onChain, Math.floor(nowMs / 1000)) > DEFAULT_AFTER_DAYS
      ) {
        const chainLoanId = loan.chainLoanId;
        await safely(tdb, loan.id, "default", async (sp) => {
          await enqueue(sp, {
            kind: "directStep",
            idempotencyKey: keyOf(loan.id, "default"),
            sender: "relayer",
            address: book,
            abi: "directLoanBook",
            functionName: "markDefault",
            args: [chainLoanId],
          });
        });
      }
      if (dirty) {
        await audit(tx, {
          actorUserId: null,
          action: "direct_loan.chain_reconciled",
          objectType: "direct_loan",
          objectId: loan.id,
          meta: { chainStatus: status },
        });
      }
      return dirty;
    });
    if (changed) updated += 1;
  }
  return { checked: loans.length, updated };
}
