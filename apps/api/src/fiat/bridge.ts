import { fromUnits, toUnits } from "@lokartha/shared";
import { eq } from "drizzle-orm";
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
} from "../db/schema";
import { ApiError } from "../errors";
import type { JobReceipt, JobRow } from "../relayer/jobs";
import { creditAccount, type LedgerRow } from "./ledger";

export type { LedgerRow } from "./ledger";

/** The `depositRef` the pool's token mints under: `keccak256(utf8("deposit:" + ref))`. */
export const depositRefOf = (ref: string): Hex =>
  keccak256(stringToBytes(`deposit:${ref}`));

/**
 * The Rupiah side of the bridge. A balance changes only for a relayer job the
 * chain confirmed, whose receipt carries the event that matches the job's own
 * arguments: anything else is 422 `NO_MATCHING_ONCHAIN_EVENT`. Both methods
 * are idempotent: crediting the same thing again returns its ledger row and
 * moves no money. Call them with the transaction that needs the credit.
 *
 * A job is only marked `confirmed` after its handler ran, in the same
 * transaction. The handler therefore passes the receipt it was given as
 * `confirming`: the job must then still be in flight, and the receipt takes
 * the place of the stored one. Everyone else passes nothing, and the job must
 * be `confirmed` with its stored receipt.
 */
export interface FiatBridge {
  /** Credits a borrower's account for a confirmed off-ramp burn (`burnFrom`). */
  creditOffRamp(
    tx: Db,
    jobId: string,
    confirming?: JobReceipt,
  ): Promise<LedgerRow>;
  /** Credits a koperasi's virtual account for a confirmed deposit mint (`mintToPool`). */
  creditDeposit(
    tx: Db,
    jobId: string,
    confirming?: JobReceipt,
  ): Promise<LedgerRow>;
}

const noMatch = (): ApiError => new ApiError(422, "NO_MATCHING_ONCHAIN_EVENT");

const IN_FLIGHT = ["sending", "sent"] as const;

type Args = Record<string, unknown>;

const isRecord = (value: unknown): value is Args =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";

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
 * credited from the receipts of the relayer's own jobs. `token` is the
 * `MockIDRX` address, the only emitter whose burn and mint events count.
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
    confirming: JobReceipt | undefined,
  ): Promise<{ job: JobRow; receipt: JobReceipt; args: unknown[] }> {
    const [job] = await tx
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    if (!job) throw noMatch();
    const receipt = confirming ?? storedReceipt(job.receipt);
    const statusOk = confirming
      ? (IN_FLIGHT as readonly string[]).includes(job.status)
      : job.status === "confirmed";
    if (
      !statusOk ||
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

  async creditOffRamp(
    tx: Db,
    jobId: string,
    confirming?: JobReceipt,
  ): Promise<LedgerRow> {
    const { job, receipt, args } = await this.proven(
      tx,
      jobId,
      "burnFrom",
      "burnFrom",
      confirming,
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
    return creditAccount(tx, {
      owner: { kind: "borrower", borrowerId: row.borrowerId },
      kind: "disbursement",
      amount: fromUnits(amount),
      relayerJobId: job.id,
      idempotencyKey: `disbursement:${getAddress(row.pool)}:${loanIdOf(row.applicationRef)}`,
    });
  }

  async creditDeposit(
    tx: Db,
    jobId: string,
    confirming?: JobReceipt,
  ): Promise<LedgerRow> {
    const { job, receipt, args } = await this.proven(
      tx,
      jobId,
      "mintToPool",
      "mintToPool",
      confirming,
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
        Number(log.args.kind) === 0,
    );
    if (!minted || amount === undefined || Number(kindArg) !== 0) {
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
    return creditAccount(tx, {
      owner: { kind: "koperasi", koperasiId: deposit.koperasiId },
      kind: "koperasi_deposit",
      amount: deposit.amount,
      relayerJobId: job.id,
      idempotencyKey: `deposit:${deposit.id}`,
    });
  }
}
