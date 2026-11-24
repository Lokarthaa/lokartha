import { fromUnits, toUnits } from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import {
  type Address,
  getAddress,
  type Hex,
  keccak256,
  stringToBytes,
} from "viem";
import { loanIdOf } from "../chain/ids";
import type { Db } from "../db/client";
import {
  applications,
  fiatDeposits,
  koperasi,
  loanTerms,
  relayerJobs,
  repayments,
  withdrawals,
} from "../db/schema";
import { ApiError } from "../errors";
import type { JobReceipt, JobRow } from "../relayer/jobs";
import { isRecord, lower } from "../util/values";
import { type LedgerRow, postEntry } from "./ledger";

export type { LedgerRow } from "./ledger";

/** The `depositRef` the pool's token mints under: `keccak256(utf8("deposit:" + ref))`. */
export const depositRefOf = (ref: string): Hex =>
  keccak256(stringToBytes(`deposit:${ref}`));

/** The `paymentRef` a repayment's mint carries: `keccak256(utf8("repay:" + repaymentId))`. */
export const repaymentRefOf = (repaymentId: string): Hex =>
  keccak256(stringToBytes(`repay:${repaymentId}`));

/**
 * The reference of the burn that follows a withdrawal's execution:
 * `keccak256(utf8("withdraw-burn:" + withdrawalId))`, and for the burn an admin
 * queued again after a revert, the same with `":" + attempt` (1, 2, ...).
 */
export const withdrawalBurnRefOf = (withdrawalId: string, attempt = 0): Hex =>
  keccak256(
    stringToBytes(
      attempt === 0
        ? `withdraw-burn:${withdrawalId}`
        : `withdraw-burn:${withdrawalId}:${attempt}`,
    ),
  );

/** The id of a withdrawal on chain: `keccak256(utf8("withdraw:" + withdrawalId))`. */
export const payoutRefOf = (withdrawalId: string): Hex =>
  keccak256(stringToBytes(`withdraw:${withdrawalId}`));

/** What a confirmed repayment mint settled. */
export interface RepaymentCredit {
  repaymentId: string;
  applicationId: string;
  /** The ledger rows of the repayment: the borrower's debit (manual only), then the escrow credit. */
  ledger: LedgerRow[];
  /** The pool's `LoanFullyRepaid` for this loan is in the same receipt. */
  fullyRepaid: boolean;
}

/**
 * The Rupiah side of the bridge. A balance changes only for a relayer job the
 * chain confirmed, whose receipt carries the event that matches the job's own
 * arguments: anything else is 422 `NO_MATCHING_ONCHAIN_EVENT`. Both methods
 * are idempotent: crediting the same thing again returns its ledger row and
 * moves no money. Call them with the transaction that needs the credit.
 *
 * The job must be `confirmed`, with its stored receipt: the relayer stores both
 * before it runs a job's handler, in the same transaction, so a handler asks
 * about the job it is handling like anyone else.
 */
export interface FiatBridge {
  /**
   * Pays a borrower for a confirmed off-ramp burn (`burnFrom`): the koperasi's
   * escrow is debited and the borrower's account credited, both citing the
   * burn job. Returns the borrower's row.
   */
  creditOffRamp(tx: Db, jobId: string): Promise<LedgerRow>;
  /**
   * Pays out a confirmed withdrawal burn (`burnFrom` of the tokens the pool
   * sent to the off-ramp): the koperasi's escrow is debited and its own
   * account credited, both citing the burn job. Returns the koperasi's row.
   */
  creditWithdrawal(tx: Db, jobId: string): Promise<LedgerRow>;
  /** Credits a koperasi's escrow for a confirmed deposit mint (`mintToPool`). Returns that row. */
  creditDeposit(tx: Db, jobId: string): Promise<LedgerRow>;
  /**
   * Settles a confirmed repayment mint (`mintToPool(Repayment)`): a manual
   * payment moves the Rupiah from the borrower's account to the escrow in two
   * legs, a QRIS split credits the escrow alone (the sales were collected
   * outside the ledger, like a deposit).
   */
  creditRepayment(tx: Db, jobId: string): Promise<RepaymentCredit>;
}

/** `MintKind.Deposit` of the token. */
export const DEPOSIT_KIND = 0;
/** `MintKind.Repayment` of the token. */
export const REPAYMENT_KIND = 1;

/** Which try of a withdrawal's burn a job is, by its key: 0 for the first, then 1, 2, ...; NaN for a key that is not one of its burns. */
function attemptOf(key: string, withdrawalId: string): number {
  const prefix = `withdraw-burn:${withdrawalId}`;
  if (key === prefix) return 0;
  const suffix = key.startsWith(`${prefix}:`)
    ? key.slice(prefix.length + 1)
    : "";
  return /^[1-9]\d*$/.test(suffix) ? Number(suffix) : Number.NaN;
}

const noMatch = (): ApiError => new ApiError(422, "NO_MATCHING_ONCHAIN_EVENT");

function amountOf(value: unknown): bigint | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  try {
    return BigInt(value);
  } catch {
    return undefined;
  }
}

/** The stored receipt of a confirmed job, or undefined when it is not one. */
function storedReceipt(value: unknown): JobReceipt | undefined {
  if (!isRecord(value) || value.status !== "success") return undefined;
  if (!Array.isArray(value.logs)) return undefined;
  return value as unknown as JobReceipt;
}

/**
 * The `MockFiatBridge`: play-money Rupiah accounts in the `fiat_*` tables,
 * moved from the receipts of the relayer's own jobs. `token` is the
 * `MockIDRX` address, the only emitter whose burn and mint events count.
 *
 * The ledger is double-entry. A koperasi's escrow account mirrors the pool's
 * `idleCash`: a settled deposit credits it (the cash itself arrived from the
 * bank, which the ledger holds no account for: the deposit row is the
 * receipt, so that credit is the one single-leg entry), and a disbursement
 * moves the principal out of it into the borrower's account in two legs that
 * sum to zero. The principal that is lent therefore sits with the borrower
 * (outstanding principal), and escrow == idle cash holds after every job.
 */
export class MockFiatBridge implements FiatBridge {
  private readonly token: Address;

  constructor(token: Address) {
    this.token = getAddress(token);
  }

  /** The job and the receipt that prove it, or `NO_MATCHING_ONCHAIN_EVENT`. */
  private async proven(
    tx: Db,
    jobId: string,
    kind: string,
    functionName: string,
  ): Promise<{ job: JobRow; receipt: JobReceipt; args: unknown[] }> {
    const [job] = await tx
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    if (!job) throw noMatch();
    const receipt = storedReceipt(job.receipt);
    if (
      job.status !== "confirmed" ||
      !receipt ||
      receipt.status !== "success" ||
      job.kind !== kind ||
      job.functionName !== functionName ||
      job.sender !== "bridge" ||
      lower(job.toAddress) !== lower(this.token) ||
      !Array.isArray(job.args)
    ) {
      throw noMatch();
    }
    return { job, receipt, args: job.args as unknown[] };
  }

  async creditOffRamp(tx: Db, jobId: string): Promise<LedgerRow> {
    const { job, receipt, args } = await this.proven(
      tx,
      jobId,
      "burnFrom",
      "burnFrom",
    );
    const [pool, holder, amountArg, ref] = args;
    const amount = amountOf(amountArg);
    // `OffRampBurn(pool, holder, amount, ref)` of the token: all four must be the job's own.
    const burned = receipt.logs.some(
      (log) =>
        lower(log.address) === lower(this.token) &&
        log.eventName === "OffRampBurn" &&
        isRecord(log.args) &&
        lower(log.args.pool) === lower(pool) &&
        lower(log.args.holder) === lower(holder) &&
        amountOf(log.args.amount) === amount &&
        lower(log.args.ref) === lower(ref),
    );
    if (!burned || amount === undefined || !job.applicationId) throw noMatch();

    const [row] = await tx
      .select({
        borrowerId: applications.borrowerId,
        koperasiId: applications.koperasiId,
        applicationRef: applications.applicationRef,
        pool: koperasi.poolAddress,
        principal: loanTerms.principal,
      })
      .from(applications)
      .innerJoin(koperasi, eq(koperasi.id, applications.koperasiId))
      .innerJoin(loanTerms, eq(loanTerms.applicationId, applications.id))
      .where(eq(applications.id, job.applicationId));
    // The burn must be of this loan's own principal, from its own pool.
    if (
      !row?.pool ||
      lower(row.pool) !== lower(pool) ||
      amount !== toUnits(row.principal)
    ) {
      throw noMatch();
    }
    // The burn only follows a disbursement the chain confirmed: the pool's own
    // `LoanDisbursed` of this loan and principal, in a confirmed `disburse` job.
    const loanId = loanIdOf(row.applicationRef);
    const lent = await tx
      .select({ receipt: relayerJobs.receipt })
      .from(relayerJobs)
      .where(
        and(
          eq(relayerJobs.applicationId, job.applicationId),
          eq(relayerJobs.kind, "disburse"),
          eq(relayerJobs.status, "confirmed"),
        ),
      );
    const disbursed = lent.some(({ receipt: stored }) =>
      storedReceipt(stored)?.logs.some(
        (log) =>
          lower(log.address) === lower(pool) &&
          log.eventName === "LoanDisbursed" &&
          isRecord(log.args) &&
          lower(log.args.loanId) === lower(loanId) &&
          amountOf(log.args.principal) === amount,
      ),
    );
    if (!disbursed) throw noMatch();
    const rupiah = fromUnits(amount);
    const key = `${getAddress(row.pool)}:${loanId}`;
    await postEntry(tx, {
      owner: { kind: "koperasi_escrow", koperasiId: row.koperasiId },
      kind: "disbursement_escrow",
      amount: -rupiah,
      relayerJobId: job.id,
      idempotencyKey: `disbursement-escrow:${key}`,
    });
    return postEntry(tx, {
      owner: { kind: "borrower", borrowerId: row.borrowerId },
      kind: "disbursement",
      amount: rupiah,
      relayerJobId: job.id,
      idempotencyKey: `disbursement:${key}`,
    });
  }

  async creditWithdrawal(tx: Db, jobId: string): Promise<LedgerRow> {
    const { job, receipt, args } = await this.proven(
      tx,
      jobId,
      "burnFrom",
      "burnFrom",
    );
    const [pool, holder, amountArg, ref] = args;
    const amount = amountOf(amountArg);
    // `OffRampBurn(pool, holder, amount, ref)` of the token: all four must be the job's own.
    const burned = receipt.logs.some(
      (log) =>
        lower(log.address) === lower(this.token) &&
        log.eventName === "OffRampBurn" &&
        isRecord(log.args) &&
        lower(log.args.pool) === lower(pool) &&
        lower(log.args.holder) === lower(holder) &&
        amountOf(log.args.amount) === amount &&
        lower(log.args.ref) === lower(ref),
    );
    if (!burned || amount === undefined) throw noMatch();

    const [row] = await tx
      .select({
        id: withdrawals.id,
        koperasiId: withdrawals.koperasiId,
        amount: withdrawals.amount,
        payoutRef: withdrawals.payoutRef,
        executeJobId: withdrawals.executeJobId,
        pool: koperasi.poolAddress,
      })
      .from(withdrawals)
      .innerJoin(koperasi, eq(koperasi.id, withdrawals.koperasiId))
      .where(eq(withdrawals.burnJobId, job.id));
    // The burn must be of this withdrawal's own amount, from its own pool, under its own reference.
    if (
      !row?.pool ||
      lower(row.pool) !== lower(pool) ||
      amount !== toUnits(row.amount) ||
      lower(ref) !==
        lower(
          withdrawalBurnRefOf(row.id, attemptOf(job.idempotencyKey, row.id)),
        ) ||
      lower(row.payoutRef) !== lower(payoutRefOf(row.id)) ||
      !row.executeJobId
    ) {
      throw noMatch();
    }
    // The burn only follows an execution the chain confirmed: the pool's own
    // `WithdrawalExecuted` of this withdrawal and amount, naming the off-ramp
    // that is burned from, in a confirmed `executeWithdrawal` job.
    const [executed] = await tx
      .select({
        receipt: relayerJobs.receipt,
        status: relayerJobs.status,
        kind: relayerJobs.kind,
      })
      .from(relayerJobs)
      .where(eq(relayerJobs.id, row.executeJobId));
    const paid =
      executed?.status === "confirmed" &&
      executed.kind === "executeWithdrawal" &&
      storedReceipt(executed.receipt)?.logs.some(
        (log) =>
          lower(log.address) === lower(pool) &&
          log.eventName === "WithdrawalExecuted" &&
          isRecord(log.args) &&
          lower(log.args.requestId) === lower(row.payoutRef) &&
          amountOf(log.args.amount) === amount &&
          lower(log.args.offRamp) === lower(holder),
      );
    if (!paid) throw noMatch();
    const key = `${getAddress(row.pool)}:${row.payoutRef}`;
    await postEntry(tx, {
      owner: { kind: "koperasi_escrow", koperasiId: row.koperasiId },
      kind: "withdrawal_escrow",
      amount: -row.amount,
      relayerJobId: job.id,
      idempotencyKey: `withdrawal-escrow:${key}`,
    });
    return postEntry(tx, {
      owner: { kind: "koperasi", koperasiId: row.koperasiId },
      kind: "withdrawal",
      amount: row.amount,
      relayerJobId: job.id,
      idempotencyKey: `withdrawal:${key}`,
    });
  }

  async creditDeposit(tx: Db, jobId: string): Promise<LedgerRow> {
    const { job, receipt, args } = await this.proven(
      tx,
      jobId,
      "mintToPool",
      "mintToPool",
    );
    const [pool, amountArg, kindArg, ref] = args;
    const amount = amountOf(amountArg);
    // `PoolMint(pool, amount, Deposit, ref, loanId)` of the token, for the job's own arguments.
    const minted = receipt.logs.some(
      (log) =>
        lower(log.address) === lower(this.token) &&
        log.eventName === "PoolMint" &&
        isRecord(log.args) &&
        lower(log.args.pool) === lower(pool) &&
        amountOf(log.args.amount) === amount &&
        lower(log.args.ref) === lower(ref) &&
        Number(log.args.kind) === DEPOSIT_KIND,
    );
    if (!minted || amount === undefined || Number(kindArg) !== DEPOSIT_KIND) {
      throw noMatch();
    }

    const [deposit] = await tx
      .select({
        id: fiatDeposits.id,
        koperasiId: fiatDeposits.koperasiId,
        amount: fiatDeposits.amount,
        ref: fiatDeposits.ref,
        pool: koperasi.poolAddress,
      })
      .from(fiatDeposits)
      .innerJoin(koperasi, eq(koperasi.id, fiatDeposits.koperasiId))
      .where(eq(fiatDeposits.settleJobId, job.id));
    // The mint must be of this deposit: its pool, its amount, its reference.
    if (
      !deposit?.pool ||
      lower(deposit.pool) !== lower(pool) ||
      amount !== toUnits(deposit.amount) ||
      lower(depositRefOf(deposit.ref)) !== lower(ref)
    ) {
      throw noMatch();
    }
    return postEntry(tx, {
      owner: { kind: "koperasi_escrow", koperasiId: deposit.koperasiId },
      kind: "koperasi_deposit",
      amount: deposit.amount,
      relayerJobId: job.id,
      idempotencyKey: `deposit:${deposit.id}`,
    });
  }
  async creditRepayment(tx: Db, jobId: string): Promise<RepaymentCredit> {
    const { job, receipt, args } = await this.proven(
      tx,
      jobId,
      "mintToPool",
      "mintToPool",
    );
    const [pool, amountArg, kindArg, ref, loanArg] = args;
    const amount = amountOf(amountArg);
    if (amount === undefined || Number(kindArg) !== REPAYMENT_KIND) {
      throw noMatch();
    }

    const [row] = await tx
      .select({
        id: repayments.id,
        applicationId: repayments.applicationId,
        source: repayments.source,
        amount: repayments.amount,
        paymentRef: repayments.paymentRef,
        status: repayments.status,
        borrowerId: applications.borrowerId,
        koperasiId: applications.koperasiId,
        applicationRef: applications.applicationRef,
        pool: koperasi.poolAddress,
      })
      .from(repayments)
      .innerJoin(applications, eq(applications.id, repayments.applicationId))
      .innerJoin(koperasi, eq(koperasi.id, applications.koperasiId))
      .where(eq(repayments.relayerJobId, job.id));
    const loanId = row ? loanIdOf(row.applicationRef) : undefined;
    // The mint must be of this repayment: its pool, loan, amount and reference.
    if (
      !row?.pool ||
      !loanId ||
      (row.status !== "minting" && row.status !== "settled") ||
      lower(row.pool) !== lower(pool) ||
      lower(loanId) !== lower(loanArg) ||
      amount !== toUnits(row.amount) ||
      lower(ref) !== lower(row.paymentRef) ||
      lower(ref) !== lower(repaymentRefOf(row.id))
    ) {
      throw noMatch();
    }
    // The token minted it, and the pool booked it as a payment of this loan.
    const minted = receipt.logs.some(
      (log) =>
        lower(log.address) === lower(this.token) &&
        log.eventName === "PoolMint" &&
        isRecord(log.args) &&
        lower(log.args.pool) === lower(pool) &&
        amountOf(log.args.amount) === amount &&
        lower(log.args.ref) === lower(ref) &&
        lower(log.args.loanId) === lower(loanId) &&
        Number(log.args.kind) === REPAYMENT_KIND,
    );
    const booked = receipt.logs.some(
      (log) =>
        lower(log.address) === lower(row.pool) &&
        log.eventName === "LoanRepaid" &&
        isRecord(log.args) &&
        lower(log.args.loanId) === lower(loanId) &&
        amountOf(log.args.amount) === amount &&
        lower(log.args.paymentRef) === lower(ref) &&
        // A service fee leaves the pool for its fee recipient and needs a ledger
        // leg of its own: until there is one, a payment that carries a fee is
        // not credited (the pools of the MVP are deployed with fee 0).
        amountOf(log.args.fee) === 0n,
    );
    if (!minted || !booked) throw noMatch();
    const fullyRepaid = receipt.logs.some(
      (log) =>
        lower(log.address) === lower(row.pool) &&
        log.eventName === "LoanFullyRepaid" &&
        isRecord(log.args) &&
        lower(log.args.loanId) === lower(loanId),
    );

    // Lock order: a manual payment locks the borrower's account, then the
    // escrow's; `creditOffRamp` takes them the other way round (escrow, then
    // borrower). The two can never wait on each other only because the relayer
    // drain is serialized: one confirmed job is handled at a time.
    const ledger: LedgerRow[] = [];
    if (row.source === "va_manual") {
      ledger.push(
        await postEntry(tx, {
          owner: { kind: "borrower", borrowerId: row.borrowerId },
          kind: "repayment_va",
          amount: -row.amount,
          relayerJobId: job.id,
          idempotencyKey: `repayment:${row.id}`,
        }),
        await postEntry(tx, {
          owner: { kind: "koperasi_escrow", koperasiId: row.koperasiId },
          kind: "repayment_va",
          amount: row.amount,
          relayerJobId: job.id,
          idempotencyKey: `repayment-escrow:${row.id}`,
        }),
      );
    } else {
      ledger.push(
        await postEntry(tx, {
          owner: { kind: "koperasi_escrow", koperasiId: row.koperasiId },
          kind: "repayment_qris",
          amount: row.amount,
          relayerJobId: job.id,
          idempotencyKey: `repayment:${row.id}`,
        }),
      );
    }
    return {
      repaymentId: row.id,
      applicationId: row.applicationId,
      ledger,
      fullyRepaid,
    };
  }
}
