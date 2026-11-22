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
} from "../db/schema";
import { ApiError } from "../errors";
import type { JobReceipt, JobRow } from "../relayer/jobs";
import { type LedgerRow, postEntry } from "./ledger";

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
  /** Credits a koperasi's escrow for a confirmed deposit mint (`mintToPool`). Returns that row. */
  creditDeposit(tx: Db, jobId: string): Promise<LedgerRow>;
}

const noMatch = (): ApiError => new ApiError(422, "NO_MATCHING_ONCHAIN_EVENT");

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
    return postEntry(tx, {
      owner: { kind: "koperasi_escrow", koperasiId: deposit.koperasiId },
      kind: "koperasi_deposit",
      amount: deposit.amount,
      relayerJobId: job.id,
      idempotencyKey: `deposit:${deposit.id}`,
    });
  }
}
