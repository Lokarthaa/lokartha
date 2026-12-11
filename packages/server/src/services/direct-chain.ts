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
import {
  buildSchedule,
  directLoanBookAbi,
  invoiceBookAbi,
  lokarthaCreditSftAbi,
} from "@lokartha/shared";
import { and, asc, eq, inArray, isNull, like, sql } from "drizzle-orm";
import {
  type Address,
  ContractFunctionRevertedError,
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
  directBookTokens,
  directContributions,
  directInstallments,
  directLoans,
  directMatches,
  relayerJobs,
  users,
  VERIFIER_KIND_DEV,
} from "../db/schema";
import { ApiError } from "../errors";
import { logger } from "../logger";
import type { JobHandler } from "../relayer/handlers";
import {
  enqueue,
  type JobReceipt,
  type JobRow,
  type NewJob,
} from "../relayer/jobs";
import {
  ATTESTATION_DOMAIN,
  ATTESTATION_TTL_S,
  ATTESTATION_TYPES,
} from "./attestations";
import { audit } from "./audit";
import { monthsOf } from "./direct-terms";
import { credit, lockWallet } from "./wallet";

type LoanRow = typeof directLoans.$inferSelect;
export type DirectChainStatus = LoanRow["chainStatus"];

/** What the mirror needs from the config; absent when `DIRECT_ONCHAIN` is off. */
export interface DirectChain {
  chainId: number;
  /** DirectLoanBook, for level 1 cash-flow loans. */
  book: Address;
  /** InvoiceBook and its share token, for level 2 invoices (stage 3). */
  invoiceBook: Address;
  creditSft: Address;
  idrx: Address;
  registry: Address;
  /** The bridge account: custody, the on-chain borrower and lender. */
  custody: Address;
  attestorKey: Hex;
  nullifierKey: Uint8Array;
  columnKey: Uint8Array;
  /**
   * SALDO_ONCHAIN: users' own saldo wallets are on the books (the borrower,
   * lenders funding from saldo), and a loan that cannot go on a book is refused.
   */
  saldoOnchain?: boolean;
}

export function directChainOf(config: ApiConfig): DirectChain | undefined {
  if (!config.directOnchain) return undefined;
  const { chain } = config;
  return {
    chainId: chain.chainId,
    book: chain.deployments.directLoanBook,
    invoiceBook: chain.deployments.invoiceBook,
    creditSft: chain.deployments.creditSft,
    idrx: chain.deployments.mockIdrx,
    registry: chain.deployments.attestationRegistry,
    custody: privateKeyToAccount(chain.keys.bridge).address,
    attestorKey: chain.keys.attestor,
    nullifierKey: config.nullifierKey,
    columnKey: config.columnKey,
    saldoOnchain: config.saldoOnchain === true,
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
const DEFAULT_AFTER_DAYS = 90;
/** A month is 30 days, on the book and in the database alike. */
const SECONDS_PER_MONTH = 30n * 86_400n;

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

export type MirrorPlan =
  | { ok: true; principal: bigint; termMonths: number }
  | { ok: false; reason: string };

/**
 * What `create` will be called with, or why the loan cannot be mirrored. The
 * request has no rate: the first lender names it when they fund, and the book
 * works out what is owed then.
 */
export function mirrorPlan(
  loan: Pick<
    LoanRow,
    "product" | "principal" | "tenorDays" | "installmentDays"
  >,
): MirrorPlan {
  if (loan.product !== "cashflow") {
    return { ok: false, reason: "INVOICE_NOT_MIRRORED" };
  }
  if (loan.principal < MIN_PRINCIPAL || loan.principal > MAX_PRINCIPAL) {
    return { ok: false, reason: "PRINCIPAL_OUT_OF_RANGE" };
  }
  const termMonths = monthsOf(loan);
  if (termMonths === null) return { ok: false, reason: "TERM_OUT_OF_RANGE" };
  return { ok: true, principal: units(loan.principal), termMonths };
}

/** Limits of InvoiceBook: the advance is 70% of a Rp25m to Rp150m invoice. */
const MIN_ADVANCE = 17_500_000;
const MAX_ADVANCE = 105_000_000;
/** InvoiceBook's own ceiling on the rate (level 2 is priced by grade). */
const MAX_INVOICE_APR_BPS = 3_600;
const MIN_TERM_DAYS = 30;
const MAX_TERM_DAYS = 180;
const BPS_TIMES_DAYS_PER_YEAR = 3_650_000n;

/** `InvoiceBook.ceilingDue`: the advance plus simple interest, rounded up to the Rupiah. */
export function invoiceCeilingDue(
  advance: bigint,
  aprBps: number,
  termDays: number,
): bigint {
  const interest = ceilDiv(
    advance * BigInt(aprBps) * BigInt(termDays),
    BPS_TIMES_DAYS_PER_YEAR,
  );
  return ceilDiv(advance + interest, UNITS_PER_RUPIAH) * UNITS_PER_RUPIAH;
}

export type InvoicePlan =
  | {
      ok: true;
      advance: bigint;
      totalDue: bigint;
      aprBps: number;
      termDays: number;
    }
  | { ok: false; reason: string };

const dayMs = 86_400_000;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const daysUntil = (nowMs: number, day: string): number =>
  Math.round(
    (Date.parse(`${day}T00:00:00Z`) -
      Date.parse(`${isoDay(nowMs)}T00:00:00Z`)) /
      dayMs,
  );

/**
 * What InvoiceBook's `create` gets for an invoice listed today: the advance,
 * the days left to the due date, and the one amount due then, as the database
 * would quote it today. The database fixes its own total only when the
 * advance is paid out, a few days later and so a little smaller; custody
 * repays the book's total and the platform covers the difference.
 */
export function invoicePlan(
  loan: Pick<LoanRow, "product" | "principal" | "aprBps">,
  invoice: { dueDate: string } | undefined,
  nowMs: number,
): InvoicePlan {
  if (loan.product !== "invoice" || !invoice) {
    return { ok: false, reason: "INVOICE_MISSING" };
  }
  if (loan.principal < MIN_ADVANCE || loan.principal > MAX_ADVANCE) {
    return { ok: false, reason: "ADVANCE_OUT_OF_RANGE" };
  }
  const termDays = daysUntil(nowMs, invoice.dueDate);
  if (termDays < MIN_TERM_DAYS || termDays > MAX_TERM_DAYS) {
    return { ok: false, reason: "TERM_OUT_OF_RANGE" };
  }
  if (
    loan.aprBps === null ||
    loan.aprBps < 0 ||
    loan.aprBps > MAX_INVOICE_APR_BPS
  ) {
    return { ok: false, reason: "APR_OUT_OF_RANGE" };
  }
  const [row] = buildSchedule({
    principal: loan.principal,
    aprBps: loan.aprBps,
    tenorDays: termDays,
    repayment: "bullet",
    startDate: isoDay(nowMs),
  });
  const advance = units(loan.principal);
  const totalDue = units(row?.amount ?? 0);
  if (
    totalDue < advance ||
    totalDue > invoiceCeilingDue(advance, loan.aprBps, termDays)
  ) {
    return { ok: false, reason: "TOTAL_DUE_OUT_OF_RANGE" };
  }
  return { ok: true, advance, totalDue, aprBps: loan.aprBps, termDays };
}

/** Which book a loan lives on, and the ABI its jobs use. */
export interface BookChoice {
  address: Address;
  abi: "directLoanBook" | "invoiceBook";
  invoice: boolean;
}

export function bookFor(
  chain: Pick<DirectChain, "book" | "invoiceBook">,
  loan: Pick<LoanRow, "product" | "chainBook">,
): BookChoice {
  const invoice = loan.product === "invoice";
  return {
    address:
      (loan.chainBook as Address | null) ??
      (invoice ? chain.invoiceBook : chain.book),
    abi: invoice ? "invoiceBook" : "directLoanBook",
    invoice,
  };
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
): Promise<boolean> {
  try {
    await tx.transaction(async (sp) => work(sp as unknown as Db));
    return true;
  } catch (error) {
    const reason = `${step}: ${messageOf(error)}`.slice(0, MAX_ERROR);
    logger.error("direct_chain_mirror_failed", { loanId, step, reason });
    await tx
      .update(directLoans)
      .set({ chainError: reason })
      .where(eq(directLoans.id, loanId));
  }
  return false;
}

async function loanRow(tx: Db, loanId: string): Promise<LoanRow | undefined> {
  const [row] = await tx
    .select()
    .from(directLoans)
    .where(eq(directLoans.id, loanId));
  return row;
}

/**
 * `enqueue`, keeping insertion order within the sender's queue. The outbox
 * runs a sender's jobs by `created_at`, then a random id; two inserts can
 * share a timestamp (PGlite shows it), and `create` before its `record`, or
 * `fund` before its `approve`, would revert, which is final. A newly queued
 * job is therefore moved just after every other job of its sender. A job that
 * already existed (same key) is left where it is.
 */
export async function queue(tx: Db, job: NewJob): Promise<JobRow> {
  const [existing] = await tx
    .select({ id: relayerJobs.id })
    .from(relayerJobs)
    .where(eq(relayerJobs.idempotencyKey, job.idempotencyKey));
  const row = await enqueue(tx, job);
  if (!existing) {
    await tx.execute(sql`
      update relayer_jobs as job
      set created_at = last.at + interval '1 millisecond'
      from (
        select max(created_at) as at from relayer_jobs
        where sender = ${job.sender} and id <> ${row.id}
      ) as last
      where job.id = ${row.id} and last.at is not null
        and job.created_at <= last.at`);
  }
  return row;
}

/** A call by the bridge on `book`, after its one-time approval of that book. */
async function bridgeCall(
  tx: Db,
  chain: Pick<DirectChain, "idrx" | "custody">,
  book: BookChoice,
  loanId: string,
  step: string,
  functionName: "fund" | "repay" | "refund" | "claim" | "claimPlatform",
  args: readonly unknown[],
): Promise<void> {
  // Queued once per book; it stays ahead of every later bridge call.
  const approveKey = `direct:approve:${book.address}:${chain.custody}`;
  await queue(tx, {
    kind: "directStep",
    idempotencyKey: approveKey,
    sender: "bridge",
    address: chain.idrx,
    abi: "mockIdrx",
    functionName: "approve",
    args: [book.address, maxUint256],
  });
  await queue(tx, {
    kind: "directStep",
    idempotencyKey: keyOf(loanId, step),
    sender: "bridge",
    address: book.address,
    abi: book.abi,
    functionName,
    args,
  });
}

/**
 * The arguments of custody's `fund`. DirectLoanBook takes the loan's rate: the
 * first share named it, so it always has one by now, and a share that names
 * another rate would be refused (`RateMismatch`). InvoiceBook has no rate.
 */
function fundArgs(
  loan: Pick<LoanRow, "product" | "aprBps">,
  chainLoanId: string,
  amount: bigint,
): unknown[] {
  if (loan.product === "invoice") return [chainLoanId, amount];
  if (loan.aprBps === null) throw new Error("a share on a loan with no rate");
  return [chainLoanId, amount, loan.aprBps];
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
  /** An invoice loan's invoice (stage 3): its due date sets the term. */
  invoice?: { dueDate: string } | undefined,
): Promise<void> {
  if (!chain || loan.chainStatus !== "none") return;
  const book = bookFor(chain, { ...loan, chainBook: null });
  const plan:
    | { ok: false; reason: string }
    | { ok: true; args: unknown[]; totalDue: bigint | null } = (() => {
    if (book.invoice) {
      const p = invoicePlan(loan, invoice, nowMs);
      return p.ok
        ? {
            ok: true as const,
            totalDue: p.totalDue,
            args: [p.advance, p.aprBps, p.termDays, p.totalDue],
          }
        : p;
    }
    const p = mirrorPlan(loan);
    return p.ok
      ? {
          ok: true as const,
          totalDue: null,
          args: [p.principal, p.termMonths],
        }
      : p;
  })();
  if (!plan.ok) {
    // With the saldo on chain every loan must be on a book: none is skipped.
    if (chain.saldoOnchain) throw new ApiError(422, "LOAN_NOT_ONCHAIN_FIT");
    await tx
      .update(directLoans)
      .set({ chainStatus: "skipped", chainError: plan.reason })
      .where(eq(directLoans.id, loan.id));
    return;
  }
  // The borrower on the book: their saldo wallet, so the principal lands
  // there when the loan fills; custody otherwise.
  let borrower: Address = chain.custody;
  if (chain.saldoOnchain) {
    const [user] = await tx
      .select({ saldoAddress: users.saldoAddress })
      .from(users)
      .where(eq(users.id, loan.borrowerUserId));
    if (!user?.saldoAddress) throw new ApiError(409, "SALDO_WALLET_NOT_BOUND");
    borrower = getAddress(user.saldoAddress);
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
    await queue(sp, {
      kind: "directRecord",
      idempotencyKey: keyOf(loan.id, "record"),
      sender: "relayer",
      address: chain.registry,
      abi: "attestationRegistry",
      functionName: "record",
      args: [message, signature],
    });
    // Same sender, queued after: mined once the attestation is.
    await queue(sp, {
      kind: "directCreate",
      idempotencyKey: keyOf(loan.id, "create"),
      sender: "relayer",
      address: book.address,
      abi: book.abi,
      functionName: "create",
      // DirectLoanBook: (id, borrower, principal, months, attestation), no rate yet.
      // InvoiceBook: (id, borrower, advance, apr, days, total, attestation).
      args: [loanId, borrower, ...plan.args, nullifier],
    });
    await sp
      .update(directLoans)
      .set({
        chainLoanId: loanId,
        chainBook: book.address,
        chainTotalDue: plan.totalDue === null ? null : plan.totalDue.toString(),
        chainToken: book.invoice ? chain.creditSft : null,
        chainStatus: "opening",
        chainError: null,
        chainAttestationId: nullifier,
        chainSaltEnc: encryptJson(chain.columnKey, salt),
      })
      .where(eq(directLoans.id, loan.id));
  });
}

/**
 * A lender's share went in. The key carries the share's own id: a share the
 * book refused is given back, and the room it held can be filled again by a
 * new share at the same `fundedBefore`, whose job must not be the refused one.
 * Before `create` is confirmed nothing is queued: its handler catches up.
 */
export async function mirrorFunded(
  tx: Db,
  chain: DirectChain | undefined,
  input: {
    loanId: string;
    shareId: string;
    amount: number;
    fundedBefore: number;
  },
): Promise<string | null> {
  if (!chain) return null;
  const loan = await loanRow(tx, input.loanId);
  if (!loan?.chainLoanId || !ON_CHAIN.includes(loan.chainStatus)) return null;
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
    return null;
  }
  const step = `fund:${input.fundedBefore}:${input.shareId}`;
  const queued = await safely(tx, loan.id, "fund", (sp) =>
    bridgeCall(
      sp,
      chain,
      bookFor(chain, loan),
      loan.id,
      step,
      "fund",
      fundArgs(loan, chainLoanId, units(input.amount)),
    ),
  );
  // The key of custody's job, so a refused one can give the share back.
  return queued ? keyOf(loan.id, step) : null;
}

/**
 * The borrower paid. Only the part that went to the schedule is mirrored (the
 * late fee stays off-chain, like the contract says). `paidBefore` is what the
 * schedule had received, which keys each payment. Once repaid, custody takes
 * the lenders' and the platform's parts back out.
 */
export async function mirrorRepaid(
  tx: Db,
  chain:
    | Pick<
        DirectChain,
        "book" | "invoiceBook" | "idrx" | "custody" | "saldoOnchain"
      >
    | undefined,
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
  const book = bookFor(chain, loan);
  await safely(tx, loan.id, "repay", async (sp) => {
    if (book.invoice) {
      // An invoice is paid once, at the end: the book gets its whole total in
      // one call when the database closes the loan. Its claims follow the
      // `Closed` event (they need custody's token ids).
      if (input.closed) await repayInvoiceInFull(sp, chain, book, loan);
      return;
    }
    if (input.toSchedule > 0) {
      await bridgeCall(
        sp,
        chain,
        book,
        loan.id,
        `repay:${input.paidBefore}`,
        "repay",
        [chainLoanId, units(input.toSchedule)],
      );
      // Saldo-wallet lenders get their part at once, after custody's repay.
      if (chain.saldoOnchain) {
        const { addresses } = await saldoWalletShares(sp, loan.id);
        for (const address of addresses) {
          await forSaldoWallet(
            sp,
            book,
            loan.id,
            `claimfor:${input.paidBefore}:${address}`,
            "claimFor",
            [chainLoanId, address],
          );
        }
      }
    }
    if (input.closed) await queueClaims(sp, chain, book, loan.id, chainLoanId);
  });
}

/** One `repay` of the invoice's whole on-chain total. */
async function repayInvoiceInFull(
  tx: Db,
  chain: Pick<DirectChain, "idrx" | "custody">,
  book: BookChoice,
  loan: LoanRow,
): Promise<void> {
  if (!loan.chainLoanId || !loan.chainTotalDue) {
    throw new Error("invoice without its on-chain total");
  }
  await bridgeCall(tx, chain, book, loan.id, "repay:final", "repay", [
    loan.chainLoanId,
    BigInt(loan.chainTotalDue),
  ]);
}

/** Custody takes its tokens' part of a repaid invoice, and the platform's. */
async function queueInvoiceClaims(
  tx: Db,
  chain: Pick<DirectChain, "idrx" | "custody">,
  book: BookChoice,
  loanId: string,
  chainLoanId: string,
): Promise<void> {
  for (const token of await custodyTokens(tx, loanId)) {
    await bridgeCall(tx, chain, book, loanId, `claim:${token}`, "claim", [
      BigInt(token),
    ]);
  }
  // A token held by a saldo wallet pays its holder: claimed for them.
  for (const token of (await saldoWalletShares(tx, loanId)).tokens) {
    await forSaldoWallet(tx, book, loanId, `claim:${token}`, "claim", [
      BigInt(token),
    ]);
  }
  await bridgeCall(tx, chain, book, loanId, "claim-platform", "claimPlatform", [
    chainLoanId,
  ]);
}

/** The share tokens custody got for a loan's saldo shares. */
async function custodyTokens(tx: Db, loanId: string): Promise<string[]> {
  const rows = await tx
    .select({ tokenId: directBookTokens.tokenId })
    .from(directBookTokens)
    .where(
      and(
        eq(directBookTokens.loanId, loanId),
        eq(directBookTokens.holder, "custody"),
      ),
    )
    .orderBy(asc(directBookTokens.createdAt), asc(directBookTokens.tokenId));
  return rows.map((row) => row.tokenId);
}

/**
 * The book shares funded from lenders' saldo wallets (SALDO_ONCHAIN): their
 * returns and refunds are taken for them, into those wallets.
 */
async function saldoWalletShares(
  tx: Db,
  loanId: string,
): Promise<{ addresses: Address[]; tokens: string[] }> {
  const rows = await tx
    .select({
      address: directContributions.walletAddress,
      tokenId: directContributions.tokenId,
    })
    .from(directContributions)
    .innerJoin(users, eq(users.id, directContributions.lenderUserId))
    .where(
      and(
        eq(directContributions.loanId, loanId),
        eq(directContributions.source, "wallet"),
        isNull(directContributions.reversedAt),
        sql`lower(${directContributions.walletAddress}) = lower(${users.saldoAddress})`,
      ),
    )
    .orderBy(asc(directContributions.createdAt));
  const addresses = [
    ...new Set(
      rows.flatMap((row) => (row.address ? [getAddress(row.address)] : [])),
    ),
  ];
  const tokens = rows.flatMap((row) => (row.tokenId ? [row.tokenId] : []));
  return { addresses, tokens };
}

/** One call by custody that moves money only to a lender's saldo wallet. */
async function forSaldoWallet(
  tx: Db,
  book: BookChoice,
  loanId: string,
  step: string,
  functionName: "claimFor" | "refundFor" | "claim",
  args: readonly unknown[],
): Promise<void> {
  await queue(tx, {
    kind: "directStep",
    idempotencyKey: keyOf(loanId, step),
    sender: "bridge",
    address: book.address,
    abi: book.abi,
    functionName,
    args,
  });
}

async function queueClaims(
  tx: Db,
  chain: Pick<DirectChain, "idrx" | "custody">,
  book: BookChoice,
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
        isNull(directContributions.reversedAt),
      ),
    )
    .limit(1);
  if (held) {
    await bridgeCall(tx, chain, book, loanId, "claim", "claim", [chainLoanId]);
  }
  await bridgeCall(tx, chain, book, loanId, "claim-platform", "claimPlatform", [
    chainLoanId,
  ]);
}

/**
 * The request was cancelled or ran out of time: queue `cancel` (the relayer is
 * OPERATOR). The refund to custody waits for its confirmation.
 */
export async function mirrorCancelled(
  tx: Db,
  chain: Pick<DirectChain, "book" | "invoiceBook"> | undefined,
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
  const book = bookFor(chain, loan);
  await safely(tx, loan.id, "cancel", async (sp) => {
    await queue(sp, {
      kind: "directCancel",
      idempotencyKey: keyOf(loan.id, "cancel"),
      sender: "relayer",
      address: book.address,
      abi: book.abi,
      functionName: "cancel",
      args: [chainLoanId],
    });
  });
}

// ---------------------------------------------------------------- after a receipt

const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";

type LogArgs = Record<string, unknown>;

/** The book's logs about this loan: `address` checked, then its `id`. */
function bookLogs(
  receipt: JobReceipt,
  book: Address,
  chainLoanId: string,
): Array<{ eventName: string; args: LogArgs }> {
  return receipt.logs
    .filter(
      (log) =>
        log.address === getAddress(book) &&
        typeof log.args === "object" &&
        log.args !== null &&
        !Array.isArray(log.args) &&
        lower((log.args as LogArgs).id) === chainLoanId.toLowerCase(),
    )
    .map((log) => ({ eventName: log.eventName, args: log.args as LogArgs }));
}

const bookEvents = (receipt: JobReceipt, book: Address, chainLoanId: string) =>
  bookLogs(receipt, book, chainLoanId).map((log) => log.eventName);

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
 * the books and `idrx` come from the deployments file.
 */
export function directChainHandlers(chain: {
  book: Address;
  invoiceBook: Address;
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
    const book = bookFor(chain, loan);
    const createdEvent = book.invoice ? "InvoiceCreated" : "LoanCreated";
    if (
      !bookEvents(receipt, book.address, loan.chainLoanId).includes(
        createdEvent,
      )
    ) {
      throw new Error(`no matching ${createdEvent} event`);
    }
    await db
      .update(directLoans)
      .set({ chainStatus: "open", chainError: null })
      .where(eq(directLoans.id, loan.id));
    const chainLoanId = loan.chainLoanId;
    // Catch up on what happened while `create` was on its way.
    if (loan.status === "cancelled" || loan.status === "rejected") {
      await queue(db, {
        kind: "directCancel",
        idempotencyKey: keyOf(loan.id, "cancel"),
        sender: "relayer",
        address: book.address,
        abi: book.abi,
        functionName: "cancel",
        args: [chainLoanId],
      });
      return;
    }
    // Only what custody holds: wallet shares went into the book themselves.
    const custodyShares = and(
      eq(directContributions.loanId, loan.id),
      eq(directContributions.source, "saldo"),
      isNull(directContributions.reversedAt),
    );
    const shares = await db
      .select({ amount: directContributions.amount })
      .from(directContributions)
      .where(custodyShares);
    const funded = sum(shares.map((row) => row.amount));
    if (funded > 0) {
      await bridgeCall(
        db,
        chain,
        book,
        loan.id,
        "fund:catchup",
        "fund",
        fundArgs(loan, chainLoanId, units(funded)),
      );
      await db
        .update(directContributions)
        .set({ chainJobKey: keyOf(loan.id, "fund:catchup") })
        .where(custodyShares);
    }
    if (book.invoice) {
      // Paid once at the end: nothing to catch up before the loan closes.
      if (loan.status === "repaid") {
        await repayInvoiceInFull(db, chain, book, loan);
      }
      return;
    }
    const installments = await db
      .select({ paid: directInstallments.paid })
      .from(directInstallments)
      .where(eq(directInstallments.loanId, loan.id));
    const paid = sum(installments.map((row) => row.paid));
    if (paid > 0) {
      await bridgeCall(db, chain, book, loan.id, "repay:catchup", "repay", [
        chainLoanId,
        units(paid),
      ]);
    }
    if (loan.status === "repaid") {
      await queueClaims(db, chain, book, loan.id, chainLoanId);
    }
  };

  const cancelled: JobHandler = async (tx, job, receipt) => {
    const db = tx as unknown as Db;
    const loan = await lockedLoanOf(db, job.idempotencyKey);
    if (!loan?.chainLoanId) throw new Error("no direct loan for this job");
    const book = bookFor(chain, loan);
    if (
      !bookEvents(receipt, book.address, loan.chainLoanId).includes("Cancelled")
    ) {
      throw new Error("no matching Cancelled event");
    }
    await db
      .update(directLoans)
      .set({ chainStatus: "cancelled" })
      .where(eq(directLoans.id, loan.id));
    // Saldo-wallet lenders get their money back into those wallets.
    const saldoShares = await saldoWalletShares(db, loan.id);
    if (book.invoice) {
      for (const token of saldoShares.tokens) {
        await forSaldoWallet(
          db,
          book,
          loan.id,
          `refund:${token}`,
          "refundFor",
          [BigInt(token)],
        );
      }
    } else {
      for (const address of saldoShares.addresses) {
        await forSaldoWallet(
          db,
          book,
          loan.id,
          `refundfor:${address}`,
          "refundFor",
          [loan.chainLoanId, address],
        );
      }
    }
    if (book.invoice) {
      // Each of custody's share tokens is refunded on its own. A fund still
      // on its way when the book closed will be refused, and its share was
      // already given back by the database's own cancel.
      for (const token of await custodyTokens(db, loan.id)) {
        await bridgeCall(
          db,
          chain,
          book,
          loan.id,
          `refund:${token}`,
          "refund",
          [BigInt(token)],
        );
      }
      return;
    }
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
      await bridgeCall(db, chain, book, loan.id, "refund", "refund", [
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
    const book = bookFor(chain, loan);
    const logs = bookLogs(receipt, book.address, loan.chainLoanId);
    if (book.invoice) {
      // Custody's new share token, from its own `fund`.
      for (const log of logs) {
        if (
          log.eventName !== "Funded" ||
          lower(log.args.lender) !== chain.custody.toLowerCase()
        ) {
          continue;
        }
        await db
          .insert(directBookTokens)
          .values({
            loanId: loan.id,
            tokenId: String(log.args.tokenId),
            holder: "custody",
            units: String(log.args.amount),
            txHash: job.txHash ?? "",
          })
          .onConflictDoNothing({ target: directBookTokens.tokenId });
      }
    }
    const next = logs
      .map((log) => STATUS_OF_EVENT[log.eventName])
      .filter((status): status is DirectChainStatus => status !== undefined)
      .at(-1);
    if (next && next !== loan.chainStatus) {
      await db
        .update(directLoans)
        .set({ chainStatus: next })
        .where(eq(directLoans.id, loan.id));
    }
    if (book.invoice && next === "repaid") {
      await queueInvoiceClaims(db, chain, book, loan.id, loan.chainLoanId);
    }
  };

  return { created, cancelled, step };
}

// ---------------------------------------------------------------- reconciling

/** What reconcile needs from either book, already judged. */
interface ChainView {
  /** Null while the loan is not created yet. */
  status: DirectChainStatus | null;
  funded: bigint;
  /** Whether `funded` should match the database (not after refunds). */
  comparable: boolean;
  /** Whether the book would accept `markDefault` now. */
  defaultable: boolean;
  /** The yearly rate the book holds (0 until its first lender sets it); null for an invoice. */
  aprBps: number | null;
}

function loanView(loan: ChainLoan, nowS: number): ChainView {
  const status = CHAIN_STATUS_BY_INDEX[loan.status] ?? null;
  return {
    status,
    funded: loan.funded,
    comparable: status !== null,
    defaultable: chainDaysPastDue(loan, nowS) > DEFAULT_AFTER_DAYS,
    aprBps: loan.aprBps,
  };
}

/** `InvoiceBook.Status`, in order; an expired invoice counts as cancelled. */
const INVOICE_STATUS_BY_INDEX: readonly (DirectChainStatus | null)[] = [
  null,
  "open",
  "active",
  "repaid",
  "defaulted",
  "cancelled",
  "cancelled",
];

/** An invoice defaults more than 90 days after its due date (`markDefault`). */
function invoiceView(inv: ChainInvoice, nowS: number): ChainView {
  const status = INVOICE_STATUS_BY_INDEX[inv.status] ?? null;
  const dueS = inv.startedAt + BigInt(inv.termDays) * 86_400n;
  return {
    status,
    funded: inv.funded,
    // A refund burns its token and lowers `funded`: compare only before that.
    comparable: status === "open" || status === "active",
    defaultable:
      inv.startedAt > 0n &&
      BigInt(nowS) > dueS + BigInt(DEFAULT_AFTER_DAYS) * 86_400n,
    aprBps: null,
  };
}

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
  termMonths: number;
  /** The yearly rate in bps; 0 until the first lender sets it. */
  aprBps: number;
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
  eventName: "Funded" | "Activated" | "Claimed" | "Refunded" | "RateSet";
  /** The loan's chain id; null for InvoiceBook's `Claimed`, which names only the token. */
  id: Hex | null;
  /** The lender or token holder (Funded, Claimed, Refunded); null for Activated. */
  lender: Address | null;
  /** Units moved (Funded, Claimed, Refunded); the principal or advance for Activated. */
  amount: bigint;
  /** InvoiceBook's share token (Funded, Claimed, Refunded); null on DirectLoanBook. */
  tokenId: bigint | null;
  /** The yearly rate the first lender set (`RateSet`); null for every other event. */
  aprBps?: number | null;
}

/** An invoice as InvoiceBook keeps it (`invoiceOf`). */
export interface ChainInvoice {
  /** None, Open, Active, Repaid, Defaulted, Cancelled, Expired. */
  status: number;
  termDays: number;
  startedAt: bigint;
  advance: bigint;
  funded: bigint;
  totalDue: bigint;
  repaid: bigint;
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
  /** InvoiceBook's record of an invoice. */
  invoiceOf(book: Address, id: Hex): Promise<ChainInvoice>;
  /** Who holds a share token now, or null once it is burned (refunded). */
  tokenOwner(sft: Address, tokenId: bigint): Promise<Address | null>;
  /** A share token's value, in units. */
  tokenValue(sft: Address, tokenId: bigint): Promise<bigint>;
  /** Units a share token's holder can `claim` now. */
  tokenClaimable(book: Address, tokenId: bigint): Promise<bigint>;
}

const BOOK_EVENTS = new Set([
  "Funded",
  "Activated",
  "Claimed",
  "Refunded",
  "RateSet",
]);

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
        termMonths: Number(loan.termMonths),
        aprBps: Number(loan.aprBps),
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
    async invoiceOf(book, id) {
      const inv = await client.readContract({
        address: book,
        abi: invoiceBookAbi,
        functionName: "invoiceOf",
        args: [id],
      });
      return {
        status: Number(inv.status),
        termDays: Number(inv.termDays),
        startedAt: BigInt(inv.startedAt),
        advance: BigInt(inv.advance),
        funded: BigInt(inv.funded),
        totalDue: BigInt(inv.totalDue),
        repaid: BigInt(inv.repaid),
      };
    },
    async tokenOwner(sft, tokenId) {
      try {
        return getAddress(
          await client.readContract({
            address: sft,
            abi: lokarthaCreditSftAbi,
            functionName: "ownerOf",
            args: [tokenId],
          }),
        );
      } catch (error) {
        // A burned (refunded) token has no owner: the call reverts.
        if (error instanceof ContractFunctionRevertedError) return null;
        if (
          error instanceof Error &&
          "walk" in error &&
          typeof error.walk === "function" &&
          error.walk((e: unknown) => e instanceof ContractFunctionRevertedError)
        ) {
          return null;
        }
        throw error;
      }
    },
    tokenValue: (sft, tokenId) =>
      client.readContract({
        address: sft,
        abi: lokarthaCreditSftAbi,
        functionName: "balanceOf",
        args: [tokenId],
      }) as Promise<bigint>,
    tokenClaimable: (book, tokenId) =>
      client.readContract({
        address: book,
        abi: invoiceBookAbi,
        functionName: "claimable",
        args: [tokenId],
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
      // Both books: their events of one name differ in signature, so a log
      // matches only its own contract's event.
      for (const log of parseEventLogs({
        abi: [...directLoanBookAbi, ...invoiceBookAbi],
        logs: receipt.logs,
        strict: false,
      })) {
        if (!BOOK_EVENTS.has(log.eventName)) continue;
        const args = log.args as Record<string, unknown>;
        const who = args.lender ?? args.holder;
        events.push({
          address: getAddress(log.address),
          eventName: log.eventName as BookEvent["eventName"],
          id: typeof args.id === "string" ? (args.id as Hex) : null,
          lender: typeof who === "string" ? getAddress(who) : null,
          amount: BigInt(
            (args.amount ?? args.advance ?? args.principal ?? 0n) as
              | bigint
              | number,
          ),
          tokenId:
            args.tokenId === undefined
              ? null
              : BigInt(args.tokenId as bigint | number),
          aprBps:
            log.eventName === "RateSet" && args.aprBps !== undefined
              ? Number(args.aprBps)
              : null,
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
 * Gives back saldo shares whose custody `fund` the book refused. A reverted
 * job is final, so the money never reached the book: the lender gets it back
 * in their saldo (a "reversal" entry) and the share stops counting
 * (`reversed_at`). Runs once per share: a share is reversed at most once. A
 * request the database already closed refunded every saldo share itself, so
 * it is left alone. `failed` jobs (RPC trouble, waiting for someone to
 * requeue them) are not touched: they may still go through.
 */
export async function reverseRefusedCustodyShares(
  db: Db,
  nowMs: number,
): Promise<number> {
  const refused = await db
    .select({
      key: relayerJobs.idempotencyKey,
      lastError: relayerJobs.lastError,
    })
    .from(relayerJobs)
    .where(
      and(
        like(relayerJobs.idempotencyKey, "direct:%:fund:%"),
        eq(relayerJobs.status, "reverted"),
      ),
    );
  let reversed = 0;
  for (const job of refused) {
    const loanId = LOAN_KEY.exec(job.key)?.[1];
    if (!loanId) continue;
    reversed += await db.transaction(async (tx) => {
      const [loan] = await tx
        .select()
        .from(directLoans)
        .where(eq(directLoans.id, loanId))
        .for("update");
      if (!loan || loan.status === "cancelled" || loan.status === "rejected") {
        return 0;
      }
      const shares = await tx
        .select()
        .from(directContributions)
        .where(
          and(
            eq(directContributions.chainJobKey, job.key),
            eq(directContributions.source, "saldo"),
            isNull(directContributions.reversedAt),
          ),
        );
      for (const share of shares) {
        await lockWallet(tx, share.lenderUserId);
        await credit(tx, {
          userId: share.lenderUserId,
          kind: "reversal",
          amount: share.amount,
          loanId: loan.id,
          at: new Date(nowMs),
        });
        await tx
          .update(directContributions)
          .set({ reversedAt: new Date(nowMs) })
          .where(eq(directContributions.id, share.id));
      }
      if (shares.length === 0) return 0;
      const reason = `drift: custody fund refused (${job.lastError ?? "reverted"}), ${shares.length} share(s) given back${loan.status === "open" ? "" : " after the loan started"}`;
      await tx
        .update(directLoans)
        .set({ chainError: reason.slice(0, MAX_ERROR) })
        .where(eq(directLoans.id, loan.id));
      await audit(tx, {
        actorUserId: null,
        action: "direct_loan.custody_share_reversed",
        objectType: "direct_loan",
        objectId: loan.id,
        meta: {
          jobKey: job.key,
          shares: shares.map(
            (share) => `${share.lenderUserId}:${share.amount}`,
          ),
        },
      });
      return shares.length;
    });
  }
  return reversed;
}

/** Whether custody still has a `fund` on its way for the loan. */
async function custodyFundPending(db: Db, loanId: string): Promise<boolean> {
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
  return pending !== undefined;
}

/**
 * The rate a cash-flow loan should have, judged by the book's. While open, the
 * book is the truth: where it holds a rate the loan takes it, so no lender is
 * asked for one the book refuses. Where it holds none and nothing of the
 * database's is on its way there (no share left, no custody `fund` pending),
 * the loan has none either. Once started, its schedule stays and a mismatch is
 * only noted. `note` is set whenever a rate the loan had disagrees with the book.
 */
async function rateByBook(
  db: Db,
  loan: Pick<LoanRow, "id" | "product" | "status" | "aprBps">,
  bookRate: number | null,
): Promise<{ aprBps: number | null; note: string | null }> {
  const keep = { aprBps: loan.aprBps, note: null };
  if (loan.product !== "cashflow" || bookRate === null) return keep;
  if (loan.status !== "open") {
    if (bookRate > 0 && loan.aprBps !== null && loan.aprBps !== bookRate) {
      return {
        aprBps: loan.aprBps,
        note: `drift: rate ${loan.aprBps} in the database, ${bookRate} on chain`,
      };
    }
    return keep;
  }
  if (bookRate > 0) {
    if (loan.aprBps === bookRate) return keep;
    return {
      aprBps: bookRate,
      note:
        loan.aprBps === null
          ? null
          : `drift: rate ${loan.aprBps} in the database, ${bookRate} on chain`,
    };
  }
  if (loan.aprBps === null) return keep;
  const [share] = await db
    .select({ id: directContributions.id })
    .from(directContributions)
    .where(
      and(
        eq(directContributions.loanId, loan.id),
        isNull(directContributions.reversedAt),
      ),
    )
    .limit(1);
  if (share || (await custodyFundPending(db, loan.id))) return keep;
  // Matching set it, and a matched lender is still to fund at it.
  const [matched] = await db
    .select({ id: directMatches.id })
    .from(directMatches)
    .where(
      and(
        eq(directMatches.loanId, loan.id),
        inArray(directMatches.status, ["pending", "funding"]),
      ),
    )
    .limit(1);
  if (matched) return keep;
  return { aprBps: null, note: null };
}

/**
 * Whether the book and the database disagree on how much went in: "drift: …",
 * or null. Not judged while custody still has a `fund` on its way.
 */
async function fundingDrift(
  db: Db,
  loanId: string,
  onChain: { funded: bigint; comparable: boolean },
): Promise<string | null> {
  if (!onChain.comparable) return null;
  if (await custodyFundPending(db, loanId)) return null;
  const shares = await db
    .select({ amount: directContributions.amount })
    .from(directContributions)
    .where(
      and(
        eq(directContributions.loanId, loanId),
        isNull(directContributions.reversedAt),
      ),
    );
  // A refund empties the shares on chain but `funded` stays: compare `funded`.
  const inDb = units(sum(shares.map((row) => row.amount)));
  return inDb === onChain.funded
    ? null
    : `drift: funded ${inDb} in the database, ${onChain.funded} on chain`;
}

/** `LoanMath.daysPastDue` of the on-chain loan: installment `k` is due `k * 30` days after the start. */
export function chainDaysPastDue(loan: ChainLoan, nowS: number): number {
  if (loan.totalDue === 0n || loan.termMonths === 0) return 0;
  const months = BigInt(loan.termMonths);
  const k = (loan.repaid * months) / loan.totalDue + 1n;
  if (k > months) return 0;
  const dueTs = loan.startedAt + k * SECONDS_PER_MONTH;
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
  gateway: Pick<DirectBookGateway, "loanOf"> &
    Partial<Pick<DirectBookGateway, "invoiceOf">>,
  nowMs: number,
): Promise<{ checked: number; updated: number }> {
  await reverseRefusedCustodyShares(db, nowMs);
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
    const book = bookFor(chain, candidate);
    const nowS = Math.floor(nowMs / 1000);
    let onChain: ChainView;
    try {
      onChain = book.invoice
        ? invoiceView(
            await (
              gateway.invoiceOf ??
              (() => Promise.reject(new Error("no invoice reader")))
            )(book.address, candidate.chainLoanId as Hex),
            nowS,
          )
        : loanView(
            await gateway.loanOf(book.address, candidate.chainLoanId as Hex),
            nowS,
          );
    } catch (error) {
      logger.error("direct_chain_read_failed", {
        loanId: candidate.id,
        reason: messageOf(error),
      });
      // A request the database closed is still cancelled on the book it is
      // on, even if that book cannot be read (a book from before a redeploy).
      if (
        (candidate.status === "cancelled" || candidate.status === "rejected") &&
        candidate.chainStatus === "open"
      ) {
        await db.transaction((tx) =>
          mirrorCancelled(tx as unknown as Db, chain, candidate.id),
        );
      }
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
        onChain.status ??
        // Not created yet: still on its way.
        loan.chainStatus;
      // The rate follows the book's, so a refused custody share (or a wallet
      // that fixed another rate first) cannot leave the loan asking lenders
      // for a rate the book refuses.
      const rate = await rateByBook(tx as unknown as Db, loan, onChain.aprBps);
      // Reported: someone has to look at what went wrong.
      const reasons = [
        rate.note,
        drift,
        problem
          ? `${problem.functionName}: ${problem.lastError ?? "reverted"}`
          : null,
      ].filter((reason): reason is string => reason !== null);
      const error =
        reasons.length > 0
          ? reasons.join("; ").slice(0, MAX_ERROR)
          : loan.chainError;
      const rateChanged = rate.aprBps !== loan.aprBps;
      const dirty =
        status !== loan.chainStatus || error !== loan.chainError || rateChanged;
      if (dirty) {
        await tx
          .update(directLoans)
          .set({
            chainStatus: status,
            chainError: error,
            ...(rateChanged ? { aprBps: rate.aprBps } : {}),
          })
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
        onChain.defaultable
      ) {
        const chainLoanId = loan.chainLoanId;
        await safely(tdb, loan.id, "default", async (sp) => {
          await queue(sp, {
            kind: "directStep",
            idempotencyKey: keyOf(loan.id, "default"),
            sender: "relayer",
            address: book.address,
            abi: book.abi,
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
