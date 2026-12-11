/**
 * The koperasi loan cycle on KoperasiPool (POOL_ONCHAIN, docs/ONCHAIN.md).
 *
 * The database stays the record: it decides, funds, takes repayments and
 * defaults a loan exactly as before, and none of that waits for the chain.
 * This service copies what happened onto the loan's `KoperasiPool`:
 *
 *   startReview -> pool deposits -> approve -> confirmTerms -> disburse
 *   -> one repayment mint per payment -> restructure / markDefault + writeDown
 *
 * Approvals are the koperasi signers' own EIP-712 signatures, made in their
 * wallets (an officer, plus a manager above the pool's single-approval
 * limit). The server prepares the messages, checks each signature against the
 * signer's bound wallet and the pool's signer list, and only then queues the
 * calls. The scorer signs the score with the server's scorer key.
 *
 * Everything the staff see is derived from the database (the mirror row, the
 * requests, the relayer jobs), never from a chain read, so a refusal or an
 * outage cannot change a loan and cannot be missed. A call the contract
 * refuses ends `reverted` and is shown; `retry` queues it again under a new
 * key. Repayments and deposits carry a reference that is stable per payment,
 * so the contract itself refuses to book one twice.
 *
 * Steps run in order: a step queues the next one when it is confirmed (the
 * outbox orders one sender's jobs, not several senders').
 */

import { randomBytes } from "node:crypto";
import {
  attestationRegistryAbi,
  DAYS_PER_MONTH,
  fromUnits,
  GRADE_APR_BPS,
  IcsResultSchema,
  koperasiPoolAbi,
  LOAN_MONTHS,
  loanTotals,
  poolGovernanceAbi,
  toUnits,
} from "@lokartha/shared";
import { and, asc, desc, eq, inArray, like, or } from "drizzle-orm";
import {
  type Address,
  encodeAbiParameters,
  encodePacked,
  getAddress,
  type Hex,
  hashTypedData,
  keccak256,
  type PublicClient,
  recoverTypedDataAddress,
  stringToBytes,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { loanIdOf, newSalt, saltedCommitment } from "../chain/ids";
import type { ApiConfig } from "../config";
import { encryptJson } from "../crypto";
import type { Db } from "../db/client";
import {
  applications,
  attestations,
  creditScores,
  koperasi,
  koperasiCapital,
  koperasiMembers,
  loanEvents,
  loanPayments,
  loans,
  poolLoans,
  poolSignatureRequests,
  relayerJobs,
  users,
} from "../db/schema";
import { ApiError } from "../errors";
import type { JobHandler } from "../relayer/handlers";
import {
  abiOf,
  decodeArgs,
  type JobReceipt,
  type JobRow,
  type NewJob,
} from "../relayer/jobs";
import { audit } from "./audit";
import { commit } from "./commitments";
import { queue } from "./direct-chain";

type LoanRow = typeof loans.$inferSelect;
type MirrorRow = typeof poolLoans.$inferSelect;
type RequestRow = typeof poolSignatureRequests.$inferSelect;

/** How long a signature stays good: it must outlast the wait for the relayer. */
export const SIGNATURE_TTL_S = 3 * 86_400;
const ZERO32: Hex = `0x${"00".repeat(32)}`;
const MIN_PRINCIPAL = 2_000_000;
const MAX_PRINCIPAL = 25_000_000;
const DEFAULT_AFTER_DAYS = 90;
const MAX_RESTRUCTURES = 2;
const BPS = 10_000n;

/** `LoanStatus` of KoperasiPool. */
const CHAIN = {
  none: 0,
  submitted: 1,
  underReview: 2,
  approved: 3,
  active: 6,
  restructured: 7,
  repaid: 8,
  defaulted: 9,
  writtenOff: 10,
} as const;

/** `Action` of PoolGovernance. */
const ACTION = {
  startReview: 0,
  approve: 1,
  restructure: 5,
  markDefault: 6,
  writeDown: 7,
} as const;

const STAFF = [
  "koperasi_officer",
  "koperasi_manager",
  "koperasi_supervisor",
] as const;
/** The signer role (on chain, and in the koperasi) each slot needs. */
const ROLE_ON_CHAIN = { koperasi_officer: 1, koperasi_manager: 2 } as const;
type SlotRole = keyof typeof ROLE_ON_CHAIN;

export interface PoolChain {
  chainId: number;
  factory: Address;
  registry: Address;
  idrx: Address;
  scorerKey: Hex;
  columnKey: Uint8Array;
}

/** What the mirror needs from the config; absent when `POOL_ONCHAIN` is off. */
export function poolChainOf(config: ApiConfig): PoolChain | undefined {
  if (!config.poolOnchain) return undefined;
  const { chain } = config;
  return {
    chainId: chain.chainId,
    factory: chain.deployments.factory,
    registry: chain.deployments.attestationRegistry,
    idrx: chain.deployments.mockIdrx,
    scorerKey: chain.keys.scorer,
    columnKey: config.columnKey,
  };
}

// ---------------------------------------------------------------- amounts

/**
 * What one repayment mints into the pool, in token units: the amount paid,
 * never more than the chain loan still owes. The last payment of a loan the
 * database has closed also covers a gap of rounding (the contract rounds each
 * installment up to the Rupiah), but never a larger one: no money is invented.
 */
export function chainPaymentUnits(input: {
  /** Whole Rupiah paid in the database. */
  paid: number;
  totalDue: bigint;
  /** Units already queued or booked for this loan. */
  committed: bigint;
  termMonths: number;
  closing: boolean;
}): bigint {
  const remaining = input.totalDue - input.committed;
  if (remaining <= 0n) return 0n;
  let amount = toUnits(input.paid);
  const gap = remaining - amount;
  if (
    input.closing &&
    gap > 0n &&
    gap <= toUnits(2) * BigInt(input.termMonths)
  ) {
    amount = remaining;
  }
  return amount < remaining ? amount : remaining;
}

const refOf = (label: string): Hex => keccak256(stringToBytes(label));
const paymentRef = (paymentId: string): Hex =>
  refOf(`lokartha:koperasi-payment:${paymentId}`);
const seniorRef = (loanId: string): Hex =>
  refOf(`lokartha:senior-share:${loanId}`);
const capitalRef = (rowId: string): Hex =>
  refOf(`lokartha:koperasi-capital:${rowId}`);
const payoutRef = (loanId: string): Hex =>
  refOf(`lokartha:koperasi-payout:${loanId}`);

const lower = (value: unknown): string =>
  typeof value === "string" ? value.toLowerCase() : "";
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// ---------------------------------------------------------------- the contract's shape of a loan

/**
 * The months a loan has on chain: the database's original term (its days over a 30-day month),
 * before any reschedule. A reschedule's `tenorDays` is what it added to the loan's days.
 */
function originalMonths(
  loan: Pick<LoanRow, "tenorDays">,
  events: { kind: string; params: unknown }[],
): number {
  let days = loan.tenorDays;
  for (const event of events) {
    if (
      (event.kind === "reschedule" ||
        event.kind === "recondition" ||
        event.kind === "restructure") &&
      isRecord(event.params) &&
      typeof event.params.tenorDays === "number"
    ) {
      days -= event.params.tenorDays;
    }
  }
  return Math.ceil(days / DAYS_PER_MONTH);
}

/** Why the loan cannot be copied, or null. */
export function unsupportedReason(
  loan: Pick<LoanRow, "segment" | "principal" | "repayment">,
  months: number,
): string | null {
  if (loan.segment !== "micro" || loan.repayment !== "monthly") {
    return "BULLET_NOT_SUPPORTED";
  }
  if (
    loan.principal < MIN_PRINCIPAL ||
    loan.principal > MAX_PRINCIPAL ||
    months < LOAN_MONTHS.min ||
    months > LOAN_MONTHS.max
  ) {
    return "OUT_OF_CONTRACT_RANGE";
  }
  return null;
}

/** What `KoperasiPool.disburse` books: the rounded-up installment times the months. */
const chainTotalDue = (loan: LoanRow, months: number): bigint =>
  loanTotals(toUnits(loan.principal), loan.aprBps, months).totalDue;

// ---------------------------------------------------------------- jobs

const keyOf = (loanId: string, step: string): string =>
  `pool:${loanId}:${step}`;
const baseOf = (key: string): string => key.replace(/#\d+$/, "");
/** The signature request a step belongs to (steps that need signatures only). */
const requestIdOf = (key: string): string | undefined =>
  /^pool:[0-9a-f-]{36}:(?:review|approve|restructure|default|writedown):([0-9a-f-]{36})#\d+$/.exec(
    key,
  )?.[1];
const attemptOf = (key: string): number => Number(key.split("#").at(-1));
const FINAL_BAD = ["reverted"] as const;
const IN_FLIGHT = ["queued", "sending", "sent"] as const;
const STUCK = ["failed", "needs_reconcile"] as const;

async function jobsLike(tx: Db, base: string): Promise<JobRow[]> {
  return tx
    .select()
    .from(relayerJobs)
    .where(like(relayerJobs.idempotencyKey, `${base}#%`))
    .orderBy(asc(relayerJobs.createdAt));
}

/**
 * Queues `job` under `base#n`, unless a job of that base is already queued,
 * sent or confirmed. A refused (reverted) one is queued again only with
 * `retry`: the call may be refused for a reason that has not changed.
 */
async function ensureJob(
  tx: Db,
  base: string,
  job: Omit<NewJob, "idempotencyKey" | "kind">,
  retry: boolean,
): Promise<JobRow | undefined> {
  const existing = await jobsLike(tx, base);
  if (existing.some((row) => row.status !== "reverted")) return undefined;
  if (existing.length > 0 && !retry) return undefined;
  return queue(tx, {
    ...job,
    kind: "poolStep",
    idempotencyKey: `${base}#${existing.length}`,
  });
}

interface Calls {
  idrx: Address;
}

function relayerCall(
  loan: LoanRow,
  mirror: MirrorRow,
  functionName: string,
  args: readonly unknown[],
): Omit<NewJob, "idempotencyKey" | "kind"> {
  return {
    sender: "relayer",
    address: getAddress(mirror.poolAddress),
    abi: "koperasiPool",
    functionName,
    args,
    applicationId: loan.applicationId,
    koperasiId: loan.koperasiId,
  };
}

function bridgeMint(
  loan: Pick<LoanRow, "applicationId" | "koperasiId">,
  calls: Calls,
  pool: string,
  units: bigint,
  kind: 0 | 1,
  ref: Hex,
  chainLoanId: Hex,
): Omit<NewJob, "idempotencyKey" | "kind"> {
  return {
    sender: "bridge",
    address: calls.idrx,
    abi: "mockIdrx",
    functionName: "mintToPool",
    args: [getAddress(pool), units, kind, ref, chainLoanId],
    applicationId: loan.applicationId,
    koperasiId: loan.koperasiId,
  };
}

async function lockLoan(tx: Db, loanId: string): Promise<LoanRow | undefined> {
  const [loan] = await tx
    .select()
    .from(loans)
    .where(eq(loans.id, loanId))
    .for("update");
  return loan;
}

async function mirrorOf(
  tx: Db,
  loanId: string,
): Promise<MirrorRow | undefined> {
  const [row] = await tx
    .select()
    .from(poolLoans)
    .where(eq(poolLoans.loanId, loanId));
  return row;
}

async function setStage(
  tx: Db,
  loanId: string,
  stage: MirrorRow["stage"],
): Promise<void> {
  await tx
    .update(poolLoans)
    .set({ stage, updatedAt: new Date() })
    .where(eq(poolLoans.loanId, loanId));
}

// ---------------------------------------------------------------- the requests

interface Slot {
  key: string;
  role: SlotRole;
  action: number;
  subject: Hex;
  paramsHash: Hex;
  /** Decimal string of a random uint256. */
  nonce: string;
}

interface ApproveCall {
  startReview: boolean;
  input: { principal: string; termMonths: number; decisionCommitment: Hex };
  score: Record<string, string | number>;
  scoreSig: Hex;
  attestationIds: Hex[];
  termsCommitment: Hex;
}

interface Payload {
  pool: Address;
  governance: Address;
  chainId: number;
  chainLoanId: Hex;
  termMonths: number;
  totalDueUnits: string;
  slots: Slot[];
  call: Record<string, unknown>;
}

type Signed = Record<string, { signer: Address; signature: Hex }>;

const payloadOf = (request: RequestRow): Payload => request.payload as Payload;
const signedOf = (request: RequestRow): Signed => request.signatures as Signed;

const APPROVAL_TYPES = {
  Approval: [
    { name: "pool", type: "address" },
    { name: "action", type: "uint8" },
    { name: "subject", type: "bytes32" },
    { name: "paramsHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;
const SCORE_TYPES = {
  Score: [
    { name: "applicationRef", type: "bytes32" },
    { name: "grade", type: "uint8" },
    { name: "recommendedLimit", type: "uint256" },
    { name: "recommendedMonths", type: "uint8" },
    { name: "featureCommitment", type: "bytes32" },
    { name: "attestationsHash", type: "bytes32" },
    { name: "rulesVersion", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
  ],
} as const;
const GOVERNANCE_DOMAIN = { name: "Lokartha Pool Governance", version: "1" };
const FACTORY_DOMAIN = { name: "Lokartha Pool Factory", version: "1" };

function messageOf(payload: Payload, slot: Slot, deadline: number) {
  return {
    pool: payload.pool,
    action: slot.action,
    subject: slot.subject,
    paramsHash: slot.paramsHash,
    nonce: BigInt(slot.nonce),
    deadline: BigInt(deadline),
  };
}

function domainOf(payload: Payload) {
  return {
    ...GOVERNANCE_DOMAIN,
    chainId: payload.chainId,
    verifyingContract: payload.governance,
  };
}

/** What the signer's wallet is asked to sign (`eth_signTypedData_v4`: numbers as strings). */
function typedDataOf(payload: Payload, slot: Slot, deadline: number) {
  const domain = domainOf(payload);
  return {
    domain,
    types: {
      EIP712Domain: [
        { name: "name", type: "string" },
        { name: "version", type: "string" },
        { name: "chainId", type: "uint256" },
        { name: "verifyingContract", type: "address" },
      ],
      ...APPROVAL_TYPES,
    },
    primaryType: "Approval" as const,
    message: {
      pool: payload.pool,
      action: slot.action,
      subject: slot.subject,
      paramsHash: slot.paramsHash,
      nonce: slot.nonce,
      deadline: String(deadline),
    },
  };
}

function signedApproval(
  request: RequestRow,
  slotKey: string,
): {
  signer: Address;
  nonce: bigint;
  deadline: bigint;
  signature: Hex;
} {
  const slot = payloadOf(request).slots.find((row) => row.key === slotKey);
  const given = signedOf(request)[slotKey];
  if (!slot || !given) throw new Error(`slot ${slotKey} is not signed`);
  return {
    signer: given.signer,
    nonce: BigInt(slot.nonce),
    deadline: BigInt(request.deadline),
    signature: given.signature,
  };
}

// ---------------------------------------------------------------- queueing the steps

/** The pool's deposits: the koperasi's capital deposits and this loan's Senior Pool share. */
async function queueFunding(
  tx: Db,
  loan: LoanRow,
  mirror: MirrorRow,
  calls: Calls,
  retry: boolean,
): Promise<void> {
  const chainLoanId = mirror.chainLoanId as Hex;
  const deposits = await tx
    .select()
    .from(koperasiCapital)
    .where(
      and(
        eq(koperasiCapital.koperasiId, loan.koperasiId),
        eq(koperasiCapital.kind, "deposit"),
      ),
    )
    .orderBy(asc(koperasiCapital.createdAt), asc(koperasiCapital.id));
  for (const row of deposits) {
    await ensureJob(
      tx,
      `pool-capital:${row.id}`,
      bridgeMint(
        loan,
        calls,
        mirror.poolAddress,
        toUnits(row.amount),
        0,
        capitalRef(row.id),
        ZERO32,
      ),
      retry,
    );
  }
  const senior = await jobsLike(tx, keyOf(loan.id, "senior"));
  if (senior.some((row) => row.status === "confirmed")) {
    await setStage(tx, loan.id, "approving");
    await queueApprove(tx, loan, mirror);
    return;
  }
  await ensureJob(
    tx,
    keyOf(loan.id, "senior"),
    bridgeMint(
      loan,
      calls,
      mirror.poolAddress,
      toUnits(loan.seniorAmount),
      0,
      seniorRef(loan.id),
      ZERO32,
    ),
    retry,
  );
  void chainLoanId;
}

async function liveRequest(
  tx: Db,
  loanId: string,
  kind: RequestRow["kind"],
  statuses: RequestRow["status"][],
): Promise<RequestRow | undefined> {
  const [row] = await tx
    .select()
    .from(poolSignatureRequests)
    .where(
      and(
        eq(poolSignatureRequests.loanId, loanId),
        eq(poolSignatureRequests.kind, kind),
        inArray(poolSignatureRequests.status, statuses),
      ),
    )
    .orderBy(desc(poolSignatureRequests.createdAt))
    .limit(1);
  return row;
}

async function queueApprove(
  tx: Db,
  loan: LoanRow,
  mirror: MirrorRow,
): Promise<void> {
  const request = await liveRequest(tx, loan.id, "approve", ["submitted"]);
  if (!request) return;
  const call = payloadOf(request).call as unknown as ApproveCall;
  const approvals = [signedApproval(request, "approve_officer")];
  if (signedOf(request).approve_manager) {
    approvals.push(signedApproval(request, "approve_manager"));
  }
  await ensureJob(
    tx,
    keyOf(loan.id, `approve:${request.id}`),
    relayerCall(loan, mirror, "approve", [
      mirror.chainLoanId,
      call.input,
      call.score,
      call.scoreSig,
      call.attestationIds,
      approvals,
    ]),
    true,
  );
}

async function queueDisbursement(
  tx: Db,
  loan: LoanRow,
  mirror: MirrorRow,
  request: RequestRow,
): Promise<void> {
  const call = payloadOf(request).call as unknown as ApproveCall;
  await ensureJob(
    tx,
    keyOf(loan.id, "terms"),
    relayerCall(loan, mirror, "confirmTerms", [
      mirror.chainLoanId,
      call.termsCommitment,
    ]),
    true,
  );
  await ensureJob(
    tx,
    keyOf(loan.id, "disburse"),
    relayerCall(loan, mirror, "disburse", [
      mirror.chainLoanId,
      payoutRef(loan.id),
    ]),
    true,
  );
}

/**
 * Queues a repayment mint for every payment of the database that has none.
 * Each is the amount paid, capped at what the chain loan still owes.
 */
async function syncPayments(
  tx: Db,
  loanId: string,
  calls: Calls,
  retry: boolean,
): Promise<void> {
  const loan = await lockLoan(tx, loanId);
  const mirror = await mirrorOf(tx, loanId);
  if (!loan || mirror?.stage !== "active") return;
  const payments = await tx
    .select()
    .from(loanPayments)
    .where(eq(loanPayments.loanId, loanId))
    .orderBy(asc(loanPayments.createdAt), asc(loanPayments.id));
  const jobs = await tx
    .select()
    .from(relayerJobs)
    .where(like(relayerJobs.idempotencyKey, `${keyOf(loanId, "pay")}:%`));
  const live = jobs.filter((job) => job.status !== "reverted");
  let committed = live.reduce(
    (total, job) => total + BigInt((job.args as string[])[1] ?? "0"),
    0n,
  );
  const totalDue = BigInt(mirror.totalDueUnits);
  for (const [index, payment] of payments.entries()) {
    const base = keyOf(loanId, `pay:${payment.id}`);
    const mine = jobs.filter((job) => baseOf(job.idempotencyKey) === base);
    if (mine.some((job) => job.status !== "reverted")) continue;
    if (mine.length > 0 && !retry) continue;
    const units = chainPaymentUnits({
      paid: payment.amount,
      totalDue,
      committed,
      termMonths: mirror.termMonths,
      closing: loan.status === "repaid" && index === payments.length - 1,
    });
    if (units === 0n) continue;
    const queued = await ensureJob(
      tx,
      base,
      bridgeMint(
        loan,
        calls,
        mirror.poolAddress,
        units,
        1,
        paymentRef(payment.id),
        mirror.chainLoanId as Hex,
      ),
      retry,
    );
    if (queued) committed += units;
  }
}

/**
 * Queues the repayments the database took since the last pass, for every loan
 * that is disbursed on chain. Run by the relayer before each drain. It
 * changes nothing in the ledger.
 */
export async function syncPoolLoans(
  db: Db,
  calls: Pick<PoolChain, "idrx">,
): Promise<void> {
  const active = await db
    .select({ loanId: poolLoans.loanId })
    .from(poolLoans)
    .where(eq(poolLoans.stage, "active"));
  for (const { loanId } of active) {
    await db.transaction(async (tx) => {
      await syncPayments(tx as unknown as Db, loanId, calls, false);
    });
  }
}

// ---------------------------------------------------------------- confirmation handler

const JOB_KEY = /^pool:([0-9a-f-]{36}):([a-z]+)(?::([0-9a-f-]+))?#\d+$/;

/**
 * Runs when a step of the cycle is confirmed: checks the pool's own event for
 * this loan and queues the next step. A receipt that does not show the event
 * throws, which leaves the job unconfirmed.
 */
export function poolStepConfirmed(idrx: Address): JobHandler {
  const calls: Calls = { idrx };
  return async (dbTx, job, receipt) => {
    const tx = dbTx as unknown as Db;
    const key = job.idempotencyKey;
    if (key.startsWith("pool-capital:")) {
      requireEvent(receipt, getAddress(String((job.args as string[])[0])), {
        name: "Funded",
        ref: lower((job.args as string[])[3]),
      });
      return;
    }
    const match = JOB_KEY.exec(key);
    if (!match) throw new Error("not a pool step");
    const [, loanId = "", step = "", extra] = match;
    const loan = await lockLoan(tx, loanId);
    const mirror = await mirrorOf(tx, loanId);
    if (!loan || !mirror) throw new Error("pool step of an unknown loan");
    const pool = getAddress(mirror.poolAddress);
    const id = mirror.chainLoanId;
    const event = (name: string, ref?: Hex) =>
      requireEvent(receipt, pool, {
        name,
        loanId: id,
        ...(ref ? { ref } : {}),
      });

    switch (step) {
      case "review":
        event("ReviewStarted");
        await setStage(tx, loanId, "funding");
        await queueFunding(tx, loan, mirror, calls, true);
        return;
      case "senior":
        requireEvent(receipt, pool, {
          name: "Funded",
          ref: seniorRef(loanId),
        });
        await setStage(tx, loanId, "approving");
        await queueApprove(tx, loan, mirror);
        return;
      case "approve": {
        event("LoanApproved");
        await setStage(tx, loanId, "disbursing");
        const request = await liveRequest(tx, loanId, "approve", ["submitted"]);
        if (request) await queueDisbursement(tx, loan, mirror, request);
        return;
      }
      case "terms":
        event("TermsConfirmed");
        return;
      case "disburse":
        event("LoanDisbursed");
        await setStage(tx, loanId, "active");
        await tx
          .update(poolSignatureRequests)
          .set({ status: "done" })
          .where(
            and(
              eq(poolSignatureRequests.loanId, loanId),
              eq(poolSignatureRequests.kind, "approve"),
              eq(poolSignatureRequests.status, "submitted"),
            ),
          );
        await syncPayments(tx, loanId, calls, false);
        return;
      case "pay": {
        const ref = paymentRef(extra ?? "");
        event("LoanRepaid", ref);
        if (
          receipt.logs.some(
            (log) =>
              log.address === pool && log.eventName === "LoanFullyRepaid",
          )
        ) {
          await setStage(tx, loanId, "repaid");
        }
        return;
      }
      case "restructure":
        event("LoanRestructured");
        await finishRequest(tx, extra);
        return;
      case "default":
        event("LoanDefaulted");
        await setStage(tx, loanId, "defaulted");
        return;
      case "writedown":
        event("LoanWrittenDown");
        await setStage(tx, loanId, "written_off");
        await finishRequest(tx, extra);
        return;
      default:
        throw new Error(`unknown pool step ${step}`);
    }
  };
}

async function finishRequest(tx: Db, requestId: string | undefined) {
  if (!requestId) return;
  await tx
    .update(poolSignatureRequests)
    .set({ status: "done" })
    .where(eq(poolSignatureRequests.id, requestId));
}

/** The pool itself must have logged `name` (for this loan, and this payment reference when given). */
function requireEvent(
  receipt: JobReceipt,
  pool: Address,
  want: { name: string; loanId?: string; ref?: string },
): void {
  const found = receipt.logs.some(
    (log) =>
      log.address === pool &&
      log.eventName === want.name &&
      isRecord(log.args) &&
      (want.loanId === undefined ||
        lower(log.args.loanId) === lower(want.loanId)) &&
      (want.ref === undefined ||
        lower(log.args.ref ?? log.args.paymentRef) === lower(want.ref)),
  );
  if (!found) throw new Error(`no matching ${want.name} event`);
}

// ---------------------------------------------------------------- the view

export interface SlotView {
  key: string;
  role: SlotRole;
  signed: boolean;
  typedData: ReturnType<typeof typedDataOf> | null;
}

export interface PoolChainView {
  enabled: true;
  state:
    | "waiting_ledger"
    | "unsupported"
    | "needs_signature"
    | "collecting"
    | "processing"
    | "active"
    | "repaid"
    | "defaulted"
    | "written_off"
    | "error";
  stage: string | null;
  next: "approve" | "restructure" | "default" | null;
  blocker: string | null;
  problem: string | null;
  canRetry: boolean;
  notes: { code: string; amount?: number }[];
  onchain: {
    chainLoanId: string;
    pool: string;
    totalDue: number;
    mirroredPaid: number;
  } | null;
  request: { id: string; kind: string; slots: SlotView[] } | null;
}

interface Viewer {
  userId: string;
  roles: string[];
  wallet: string | null;
}

interface Derived {
  loan: LoanRow;
  mirror: MirrorRow | undefined;
  requests: RequestRow[];
  jobs: JobRow[];
  events: (typeof loanEvents.$inferSelect)[];
  payments: (typeof loanPayments.$inferSelect)[];
  pool: { address: string | null; governance: string | null };
  open: RequestRow | undefined;
  next: {
    kind: "approve" | "restructure" | "default";
    eventId?: string;
  } | null;
  blocker: string | null;
  problem: string | null;
  canRetry: boolean;
  busy: boolean;
  notes: PoolChainView["notes"];
}

async function derive(db: Db, loan: LoanRow, nowS: number): Promise<Derived> {
  const [mirror] = await db
    .select()
    .from(poolLoans)
    .where(eq(poolLoans.loanId, loan.id));
  const requests = await db
    .select()
    .from(poolSignatureRequests)
    .where(eq(poolSignatureRequests.loanId, loan.id))
    .orderBy(asc(poolSignatureRequests.createdAt));
  const replaced = new Set(
    requests.filter((row) => row.status === "replaced").map((row) => row.id),
  );
  const allJobs = await db
    .select()
    .from(relayerJobs)
    .where(
      or(
        like(relayerJobs.idempotencyKey, `pool:${loan.id}:%`),
        and(
          eq(relayerJobs.koperasiId, loan.koperasiId),
          like(relayerJobs.idempotencyKey, "pool-capital:%"),
        ),
      ),
    )
    .orderBy(asc(relayerJobs.createdAt));
  const jobs = allJobs.filter((job) => {
    const request = requestIdOf(job.idempotencyKey);
    return !(request && replaced.has(request));
  });
  const events = await db
    .select()
    .from(loanEvents)
    .where(eq(loanEvents.loanId, loan.id))
    .orderBy(asc(loanEvents.createdAt));
  const payments = await db
    .select()
    .from(loanPayments)
    .where(eq(loanPayments.loanId, loan.id))
    .orderBy(asc(loanPayments.createdAt), asc(loanPayments.id));
  const [pool] = await db
    .select({
      address: koperasi.poolAddress,
      governance: koperasi.governanceAddress,
    })
    .from(koperasi)
    .where(eq(koperasi.id, loan.koperasiId));

  // The latest job of each step decides: an older refusal that was retried is history.
  const latest = new Map<string, JobRow>();
  for (const job of jobs) {
    const base = baseOf(job.idempotencyKey);
    const seen = latest.get(base);
    if (
      !seen ||
      attemptOf(job.idempotencyKey) > attemptOf(seen.idempotencyKey)
    ) {
      latest.set(base, job);
    }
  }
  const funding =
    mirror && ["review", "funding", "approving"].includes(mirror.stage);
  const relevant = [...latest.values()].filter(
    (job) => !job.idempotencyKey.startsWith("pool-capital:") || funding,
  );
  const bad = relevant.find((job) =>
    ([...FINAL_BAD, ...STUCK] as string[]).includes(job.status),
  );
  const problem = bad ? (bad.lastError ?? bad.status) : null;
  const canRetry = relevant.some((job) => job.status === "reverted");
  const busy = relevant.some((job) =>
    ([...IN_FLIGHT, ...STUCK] as string[]).includes(job.status),
  );

  const open = requests.find(
    (row) => row.status === "collecting" && row.deadline >= nowS,
  );
  const notes: PoolChainView["notes"] = [];
  let next: Derived["next"] = null;
  let blocker: string | null = null;

  const months = originalMonths(loan, events);
  if (!mirror) {
    if (["under_review", "awaiting_funding"].includes(loan.status)) {
      blocker = "waiting";
    } else if (loan.status === "rejected") {
      blocker = "REJECTED_NOT_MIRRORED";
    } else if (loan.status === "defaulted") {
      blocker = "DEFAULTED_BEFORE_MIRROR";
    } else if (!pool?.address || !pool.governance) {
      blocker = "POOL_NOT_READY";
    } else {
      blocker = unsupportedReason(loan, months);
    }
    if (!blocker) next = { kind: "approve" };
  } else if (["review", "funding", "approving"].includes(mirror.stage)) {
    const submitted = requests.some(
      (row) => row.kind === "approve" && row.status === "submitted",
    );
    if (!submitted) next = { kind: "approve" };
  } else if (mirror.stage === "active") {
    const restructures = events.filter((row) =>
      ["reschedule", "recondition", "restructure"].includes(row.kind),
    );
    const last = restructures.at(-1);
    if (last) {
      const covered = requests.some(
        (row) =>
          row.kind === "restructure" &&
          row.loanEventId === last.id &&
          row.status !== "replaced",
      );
      const params = isRecord(last.params) ? last.params : {};
      // Only a monthly plan, whose term is in months, can be copied: an older event has none.
      const newMonths = Number(params.termMonths ?? 0);
      const expressible =
        params.repayment === "monthly" &&
        Number.isInteger(newMonths) &&
        newMonths >= LOAN_MONTHS.min &&
        newMonths <= LOAN_MONTHS.max;
      if (!covered && !expressible) {
        notes.push({ code: "RESTRUCTURE_NOT_EXPRESSIBLE" });
      } else if (!covered) {
        next = { kind: "restructure", eventId: last.id };
        if (last.kind === "recondition") {
          notes.push({ code: "WAIVER_NOT_EXPRESSIBLE" });
        }
      }
    }
    if (
      loan.status === "defaulted" &&
      !requests.some(
        (row) => row.kind === "default" && row.status !== "replaced",
      )
    ) {
      next = { kind: "default" };
    }
  }
  if (
    mirror &&
    requests.some(
      (row) => row.kind === "restructure" && row.status !== "replaced",
    )
  ) {
    notes.push({ code: "SCHEDULE_DIFFERS" });
  }
  if (mirror) {
    const totalDue = BigInt(mirror.totalDueUnits);
    const committed = jobs
      .filter(
        (job) =>
          job.idempotencyKey.startsWith(keyOf(loan.id, "pay:")) &&
          job.status !== "reverted",
      )
      .reduce(
        (total, job) => total + BigInt((job.args as string[])[1] ?? "0"),
        0n,
      );
    const paidUnits = payments.reduce(
      (total, row) => total + toUnits(row.amount),
      0n,
    );
    if (
      loan.status === "repaid" &&
      committed < totalDue &&
      !busy &&
      !canRetry
    ) {
      notes.push({
        code: "CHAIN_STILL_OWED",
        amount: fromUnits(totalDue - committed),
      });
    }
    if (paidUnits > committed && committed >= totalDue) {
      notes.push({
        code: "PAID_ABOVE_CHAIN",
        amount: fromUnits(paidUnits - committed),
      });
    }
  }
  return {
    loan,
    mirror,
    requests,
    jobs,
    events,
    payments,
    pool: pool ?? { address: null, governance: null },
    open,
    next,
    blocker,
    problem,
    canRetry,
    busy,
    notes,
  };
}

/** What the koperasi staff see of one loan's copy on the pool. Reads the database only. */
export async function poolChainView(
  db: Db,
  loan: LoanRow,
  viewer: Viewer,
  nowS: number,
): Promise<PoolChainView> {
  const d = await derive(db, loan, nowS);
  const { mirror } = d;
  const stage = mirror?.stage ?? null;
  let state: PoolChainView["state"];
  if (d.problem) state = "error";
  else if (d.blocker === "waiting") state = "waiting_ledger";
  else if (d.blocker) state = "unsupported";
  else if (d.open) {
    state =
      Object.keys(signedOf(d.open)).length > 0
        ? "collecting"
        : "needs_signature";
  } else if (
    d.busy ||
    (stage &&
      ["review", "funding", "approving", "disbursing"].includes(stage) &&
      !d.next)
  ) {
    state = "processing";
  } else if (d.next) state = "needs_signature";
  else if (stage === "repaid") state = "repaid";
  else if (stage === "written_off") state = "written_off";
  else if (stage === "defaulted") state = "defaulted";
  else state = "active";

  const request = d.open
    ? {
        id: d.open.id,
        kind: d.open.kind,
        slots: payloadOf(d.open).slots.map((slot): SlotView => {
          const signed = signedOf(d.open as RequestRow)[slot.key] !== undefined;
          const mine =
            !signed &&
            viewer.wallet !== null &&
            viewer.roles.includes(slot.role);
          return {
            key: slot.key,
            role: slot.role,
            signed,
            typedData: mine
              ? typedDataOf(
                  payloadOf(d.open as RequestRow),
                  slot,
                  (d.open as RequestRow).deadline,
                )
              : null,
          };
        }),
      }
    : null;
  return {
    enabled: true,
    state,
    stage,
    next: d.open
      ? (d.open.kind as PoolChainView["next"])
      : (d.next?.kind ?? null),
    blocker: d.blocker === "waiting" ? null : d.blocker,
    problem: d.problem,
    canRetry: d.canRetry,
    notes: d.notes,
    onchain: mirror
      ? {
          chainLoanId: mirror.chainLoanId,
          pool: mirror.poolAddress,
          totalDue: fromUnits(BigInt(mirror.totalDueUnits)),
          mirroredPaid: fromUnits(
            d.jobs
              .filter(
                (job) =>
                  job.idempotencyKey.startsWith(keyOf(loan.id, "pay:")) &&
                  job.status === "confirmed",
              )
              .reduce(
                (total, job) =>
                  total + BigInt((job.args as string[])[1] ?? "0"),
                0n,
              ),
          ),
        }
      : null,
    request,
  };
}

/** The viewer's seats in the loan's koperasi, and their bound wallet. */
export async function viewerOf(
  db: Db,
  loan: Pick<LoanRow, "koperasiId">,
  userId: string,
): Promise<Viewer> {
  const seats = await db
    .select({ role: koperasiMembers.role })
    .from(koperasiMembers)
    .where(
      and(
        eq(koperasiMembers.userId, userId),
        eq(koperasiMembers.koperasiId, loan.koperasiId),
        eq(koperasiMembers.status, "active"),
        inArray(koperasiMembers.role, [...STAFF]),
      ),
    );
  const [user] = await db
    .select({ wallet: users.walletAddress })
    .from(users)
    .where(eq(users.id, userId));
  return {
    userId,
    roles: seats.map((row) => row.role),
    wallet: user?.wallet ?? null,
  };
}

// ---------------------------------------------------------------- preparing a request

export interface PoolChainDeps {
  db: Db;
  chain: PoolChain;
  client: PublicClient;
  nowS: number;
}

const unavailable = (): ApiError => new ApiError(503, "CHAIN_UNAVAILABLE");

async function guarded<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw unavailable();
  }
}

const randomUint = (): string =>
  BigInt(`0x${randomBytes(16).toString("hex")}`).toString();

function slot(
  key: string,
  role: SlotRole,
  action: number,
  loanId: Hex,
  paramsHash: Hex = ZERO32,
): Slot {
  return {
    key,
    role,
    action,
    subject: loanId,
    paramsHash,
    nonce: randomUint(),
  };
}

/**
 * Makes the next request for a loan: the messages its signers sign and the
 * calls they authorise, checked against the chain first so nobody signs for a
 * step the pool would refuse. Asking again while one is open returns it.
 */
export async function preparePoolRequest(
  deps: PoolChainDeps,
  loanId: string,
  userId: string,
): Promise<void> {
  const { db, chain, client, nowS } = deps;
  const [loan] = await db.select().from(loans).where(eq(loans.id, loanId));
  if (!loan) throw new ApiError(404, "NOT_FOUND");
  const d = await derive(db, loan, nowS);
  if (d.open) return;
  if (d.blocker === "waiting") throw new ApiError(409, "LOAN_NOT_ACTIVE");
  if (d.blocker) throw new ApiError(409, "CHAIN_NOTHING_TO_SIGN");
  if (!d.next) throw new ApiError(409, "CHAIN_NOTHING_TO_SIGN");
  if (d.busy || d.problem) throw new ApiError(409, "CHAIN_BUSY");
  const pool = getAddress(d.pool.address as string);
  const governance = getAddress(d.pool.governance as string);
  const chainLoanId = loanIdOf(
    (
      await db
        .select({ ref: applications.applicationRef })
        .from(applications)
        .where(eq(applications.id, loan.applicationId))
    )[0]?.ref ?? "",
  );

  const read = await guarded(async () => {
    const [onChain, params, block] = await Promise.all([
      client.readContract({
        address: pool,
        abi: koperasiPoolAbi,
        functionName: "getLoan",
        args: [chainLoanId],
      }),
      client.readContract({
        address: governance,
        abi: poolGovernanceAbi,
        functionName: "getParams",
      }),
      client.getBlock(),
    ]);
    return { onChain, params, blockTs: Number(block.timestamp) };
  });
  const deadline = Math.max(nowS, read.blockTs) + SIGNATURE_TTL_S;
  const base: Omit<Payload, "slots" | "call"> = {
    pool,
    governance,
    chainId: chain.chainId,
    chainLoanId,
    termMonths: originalMonths(loan, d.events),
    totalDueUnits: "0",
  };
  let payload: Payload;
  let eventId: string | null = null;

  if (d.next.kind === "approve") {
    payload = await prepareApprove(deps, loan, d, base, read, deadline);
  } else if (d.next.kind === "restructure") {
    eventId = d.next.eventId ?? null;
    payload = await prepareRestructure(deps, loan, d, base, read);
  } else {
    payload = await prepareDefault(deps, loan, d, base, read);
  }

  await db.transaction(async (tx) => {
    const locked = await lockLoan(tx as unknown as Db, loanId);
    if (!locked) throw new ApiError(404, "NOT_FOUND");
    const t = tx as unknown as Db;
    // An expired request is dropped, then the new one takes its place.
    await t
      .update(poolSignatureRequests)
      .set({ status: "replaced" })
      .where(
        and(
          eq(poolSignatureRequests.loanId, loanId),
          eq(poolSignatureRequests.status, "collecting"),
        ),
      );
    await t.insert(poolSignatureRequests).values({
      loanId,
      kind: d.next?.kind ?? "approve",
      loanEventId: eventId,
      payload,
      deadline,
      createdBy: userId,
    });
    await audit(t, {
      actorUserId: userId,
      action: "pool_chain.prepared",
      objectType: "loan",
      objectId: loanId,
      meta: { kind: d.next?.kind ?? "approve" },
    });
  });
}

type ChainRead = {
  onChain: {
    status: number;
    restructureCount: number;
    principal: bigint;
    principalRepaid: bigint;
    writtenDown: bigint;
  };
  params: {
    aprBps: readonly number[];
    singleApprovalLimit: bigint;
    maxLoanBps: number;
  };
  blockTs: number;
};

async function prepareApprove(
  deps: PoolChainDeps,
  loan: LoanRow,
  d: Derived,
  base: Omit<Payload, "slots" | "call">,
  read: ChainRead,
  deadline: number,
): Promise<Payload> {
  const { db, chain, client } = deps;
  const status = read.onChain.status;
  if (status === CHAIN.none)
    throw new ApiError(409, "CHAIN_APPLICATION_MISSING");
  if (status !== CHAIN.submitted && status !== CHAIN.underReview) {
    throw new ApiError(409, "CHAIN_STATE_MISMATCH");
  }
  const grade = ["A", "B", "C"].indexOf(loan.grade);
  if (grade < 0 || read.params.aprBps[grade] !== loan.aprBps) {
    throw new ApiError(409, "CHAIN_APR_MISMATCH");
  }
  const months = base.termMonths;
  const principal = toUnits(loan.principal);
  const totalDue = chainTotalDue(loan, months);

  const [scored] = await db
    .select()
    .from(creditScores)
    .where(eq(creditScores.applicationId, loan.applicationId));
  if (!scored) throw new ApiError(409, "SCORE_REQUIRED");
  const result = IcsResultSchema.parse(scored.result);
  const rows = await db
    .select({ id: attestations.attestationId })
    .from(attestations)
    .where(eq(attestations.applicationId, loan.applicationId))
    .orderBy(asc(attestations.createdAt), asc(attestations.id));
  const attestationIds: Hex[] = [];
  const valid = await guarded(() =>
    Promise.all(
      rows
        .filter((row) => row.id !== null)
        .map(async (row) => ({
          id: row.id as Hex,
          ok: await client.readContract({
            address: chain.registry,
            abi: attestationRegistryAbi,
            functionName: "isValidFor",
            args: [row.id as Hex, base.chainLoanId],
          }),
        })),
    ),
  );
  for (const row of valid) if (row.ok) attestationIds.push(row.id);
  if (attestationIds.length === 0) {
    throw new ApiError(409, "CHAIN_ATTESTATION_MISSING");
  }

  // The pool's own limits, with what its deposits will add.
  const unconfirmed = await unconfirmedDeposits(db, loan, d);
  const [poolValue, idle] = await guarded(() =>
    Promise.all([
      client.readContract({
        address: base.pool,
        abi: koperasiPoolAbi,
        functionName: "poolValue",
      }),
      client.readContract({
        address: base.pool,
        abi: koperasiPoolAbi,
        functionName: "idleCash",
      }),
    ]),
  );
  if (
    principal * BPS >
    (poolValue + unconfirmed) * BigInt(read.params.maxLoanBps)
  ) {
    throw new ApiError(409, "CHAIN_POOL_CONCENTRATION");
  }
  if (idle + unconfirmed < principal)
    throw new ApiError(409, "CHAIN_POOL_CASH");

  const featureCommitment = await commit(
    db,
    chain,
    loan.applicationId,
    "feature",
    {
      inputHash: scored.inputHash,
      rulesHash: scored.rulesHash,
      grade: result.grade,
      score: result.score,
    },
  );
  const decisionCommitment = await commit(
    db,
    chain,
    loan.applicationId,
    "decision",
    {
      loanId: loan.id,
      decisionMode: loan.decisionMode,
      grade: loan.grade,
      principal: loan.principal,
      termMonths: months,
    },
  );
  const termsCommitment = await commit(db, chain, loan.applicationId, "terms", {
    loanId: loan.id,
    principal: loan.principal,
    aprBps: loan.aprBps,
    termMonths: months,
    totalDue: totalDue.toString(),
  });

  const score = {
    applicationRef: base.chainLoanId,
    grade: grade,
    recommendedLimit: toUnits(loan.creditLine),
    recommendedMonths: months,
    featureCommitment,
    attestationsHash: keccak256(encodePacked(["bytes32[]"], [attestationIds])),
    rulesVersion: keccak256(stringToBytes(scored.rulesVersion)),
    nonce: BigInt(randomUint()),
    deadline: BigInt(deadline),
  };
  const scoreMessage = { ...score };
  const scoreDigest = hashTypedData({
    domain: {
      ...FACTORY_DOMAIN,
      chainId: chain.chainId,
      verifyingContract: chain.factory,
    },
    types: SCORE_TYPES,
    primaryType: "Score",
    message: scoreMessage,
  });
  const scoreSig = await privateKeyToAccount(chain.scorerKey).signTypedData({
    domain: {
      ...FACTORY_DOMAIN,
      chainId: chain.chainId,
      verifyingContract: chain.factory,
    },
    types: SCORE_TYPES,
    primaryType: "Score",
    message: scoreMessage,
  });
  const paramsHash = keccak256(
    encodeAbiParameters(
      [
        { type: "uint256" },
        { type: "uint8" },
        { type: "bytes32" },
        { type: "bytes32" },
      ],
      [principal, months, decisionCommitment, scoreDigest],
    ),
  );
  const slots: Slot[] = [];
  const startReview = status === CHAIN.submitted;
  if (startReview) {
    slots.push(
      slot(
        "start_review",
        "koperasi_officer",
        ACTION.startReview,
        base.chainLoanId,
      ),
    );
  }
  slots.push(
    slot(
      "approve_officer",
      "koperasi_officer",
      ACTION.approve,
      base.chainLoanId,
      paramsHash,
    ),
  );
  if (principal > read.params.singleApprovalLimit) {
    slots.push(
      slot(
        "approve_manager",
        "koperasi_manager",
        ACTION.approve,
        base.chainLoanId,
        paramsHash,
      ),
    );
  }
  const call: ApproveCall = {
    startReview,
    input: {
      principal: principal.toString(),
      termMonths: months,
      decisionCommitment,
    },
    score: {
      ...Object.fromEntries(
        Object.entries(score).map(([key, value]) => [
          key,
          typeof value === "bigint" ? value.toString() : value,
        ]),
      ),
    },
    scoreSig,
    attestationIds,
    termsCommitment,
  };
  return {
    ...base,
    termMonths: months,
    totalDueUnits: totalDue.toString(),
    slots,
    call: call as unknown as Record<string, unknown>,
  };
}

/** Deposits the pool has not confirmed yet: the koperasi's capital deposits and this loan's Senior Pool share. */
async function unconfirmedDeposits(
  db: Db,
  loan: LoanRow,
  d: Derived,
): Promise<bigint> {
  const deposits = await db
    .select()
    .from(koperasiCapital)
    .where(
      and(
        eq(koperasiCapital.koperasiId, loan.koperasiId),
        eq(koperasiCapital.kind, "deposit"),
      ),
    );
  const confirmed = async (base: string) =>
    (await jobsLike(db, base)).some((job) => job.status === "confirmed");
  let total = 0n;
  for (const row of deposits) {
    if (!(await confirmed(`pool-capital:${row.id}`)))
      total += toUnits(row.amount);
  }
  if (!(await confirmed(keyOf(loan.id, "senior")))) {
    total += toUnits(loan.seniorAmount);
  }
  void d;
  return total;
}

async function prepareRestructure(
  deps: PoolChainDeps,
  loan: LoanRow,
  d: Derived,
  base: Omit<Payload, "slots" | "call">,
  read: ChainRead,
): Promise<Payload> {
  const { db, chain, client } = deps;
  const status = read.onChain.status;
  if (status !== CHAIN.active && status !== CHAIN.restructured) {
    throw new ApiError(409, "CHAIN_STATE_MISMATCH");
  }
  if (read.onChain.restructureCount >= MAX_RESTRUCTURES) {
    throw new ApiError(409, "CHAIN_RESTRUCTURE_LIMIT");
  }
  const late = await guarded(() =>
    client.readContract({
      address: base.pool,
      abi: koperasiPoolAbi,
      functionName: "daysPastDue",
      args: [base.chainLoanId],
    }),
  );
  if (late < 1n || late > BigInt(DEFAULT_AFTER_DAYS)) {
    throw new ApiError(409, "CHAIN_NOT_LATE");
  }
  const event = d.events.find((row) => row.id === d.next?.eventId);
  const params = isRecord(event?.params) ? event.params : {};
  const newMonths = Number(params.termMonths ?? 0);
  const salt = newSalt();
  const reason = saltedCommitment(salt, {
    loanId: loan.id,
    eventId: event?.id,
    newMonths,
  });
  const paramsHash = keccak256(
    encodeAbiParameters(
      [{ type: "uint8" }, { type: "bytes32" }],
      [newMonths, reason],
    ),
  );
  void db;
  return {
    ...base,
    totalDueUnits: d.mirror?.totalDueUnits ?? "0",
    slots: [
      slot(
        "restructure",
        "koperasi_officer",
        ACTION.restructure,
        base.chainLoanId,
        paramsHash,
      ),
    ],
    call: {
      newMonths,
      reasonCommitment: reason,
      saltEnc: encryptJson(chain.columnKey, salt),
    },
  };
}

async function prepareDefault(
  deps: PoolChainDeps,
  _loan: LoanRow,
  d: Derived,
  base: Omit<Payload, "slots" | "call">,
  read: ChainRead,
): Promise<Payload> {
  const { client } = deps;
  const status = read.onChain.status;
  const markDefault = status === CHAIN.active || status === CHAIN.restructured;
  if (!markDefault && status !== CHAIN.defaulted) {
    throw new ApiError(409, "CHAIN_STATE_MISMATCH");
  }
  if (markDefault) {
    const late = await guarded(() =>
      client.readContract({
        address: base.pool,
        abi: koperasiPoolAbi,
        functionName: "daysPastDue",
        args: [base.chainLoanId],
      }),
    );
    if (late <= BigInt(DEFAULT_AFTER_DAYS)) {
      throw new ApiError(409, "CHAIN_NOT_LATE");
    }
  }
  const remaining =
    read.onChain.principal -
    read.onChain.principalRepaid -
    read.onChain.writtenDown;
  const slots: Slot[] = [];
  if (markDefault) {
    slots.push(
      slot(
        "mark_default",
        "koperasi_officer",
        ACTION.markDefault,
        base.chainLoanId,
      ),
    );
  }
  slots.push(
    slot(
      "write_down",
      "koperasi_officer",
      ACTION.writeDown,
      base.chainLoanId,
      keccak256(encodeAbiParameters([{ type: "uint256" }], [remaining])),
    ),
  );
  return {
    ...base,
    totalDueUnits: d.mirror?.totalDueUnits ?? "0",
    slots,
    call: { markDefault, writeDown: remaining.toString() },
  };
}

// ---------------------------------------------------------------- signing

/**
 * Takes the caller's signatures for the open request. Each must be made by
 * the caller's own bound wallet, which must hold that seat on the pool. When
 * the last one arrives the calls are queued, in the same transaction.
 */
export async function signPoolRequest(
  deps: PoolChainDeps,
  input: {
    loanId: string;
    requestId: string;
    userId: string;
    signatures: { slot: string; signature: Hex }[];
  },
): Promise<void> {
  const { db, chain, client, nowS } = deps;
  const [loan] = await db
    .select()
    .from(loans)
    .where(eq(loans.id, input.loanId));
  if (!loan) throw new ApiError(404, "NOT_FOUND");
  const viewer = await viewerOf(db, loan, input.userId);
  if (!viewer.wallet) throw new ApiError(409, "WALLET_NOT_BOUND");
  const [request] = await db
    .select()
    .from(poolSignatureRequests)
    .where(
      and(
        eq(poolSignatureRequests.id, input.requestId),
        eq(poolSignatureRequests.loanId, input.loanId),
      ),
    );
  if (!request || request.status !== "collecting")
    throw new ApiError(404, "NOT_FOUND");
  if (request.deadline < nowS)
    throw new ApiError(409, "CHAIN_SIGNATURE_EXPIRED");
  const payload = payloadOf(request);
  const wallet = getAddress(viewer.wallet);

  const onPool = await guarded(() =>
    client.readContract({
      address: payload.governance,
      abi: poolGovernanceAbi,
      functionName: "roleOf",
      args: [wallet],
    }),
  );
  const accepted: Signed = {};
  for (const given of input.signatures) {
    const found = payload.slots.find((row) => row.key === given.slot);
    if (!found || !viewer.roles.includes(found.role)) {
      throw new ApiError(404, "NOT_FOUND");
    }
    if (onPool !== ROLE_ON_CHAIN[found.role]) {
      throw new ApiError(409, "CHAIN_SIGNER_NOT_ON_POOL");
    }
    const typed = {
      domain: domainOf(payload),
      types: APPROVAL_TYPES,
      primaryType: "Approval" as const,
      message: messageOf(payload, found, request.deadline),
    };
    let signer: Address | undefined;
    try {
      signer = await recoverTypedDataAddress({
        ...typed,
        signature: given.signature,
      });
    } catch {
      signer = undefined;
    }
    if (!signer || signer.toLowerCase() !== wallet.toLowerCase()) {
      throw new ApiError(422, "APPROVAL_SIGNER_MISMATCH");
    }
    accepted[found.key] = { signer: wallet, signature: given.signature };
  }

  await db.transaction(async (dbTx) => {
    const tx = dbTx as unknown as Db;
    const locked = await lockLoan(tx, input.loanId);
    const [fresh] = await tx
      .select()
      .from(poolSignatureRequests)
      .where(eq(poolSignatureRequests.id, request.id))
      .for("update");
    if (!locked || fresh?.status !== "collecting") {
      throw new ApiError(409, "CHAIN_BUSY");
    }
    const all: Signed = { ...signedOf(fresh), ...accepted };
    await tx
      .update(poolSignatureRequests)
      .set({ signatures: all })
      .where(eq(poolSignatureRequests.id, request.id));
    await audit(tx, {
      actorUserId: input.userId,
      action: "pool_chain.signed",
      objectType: "loan",
      objectId: input.loanId,
      meta: { kind: request.kind, slots: Object.keys(accepted) },
    });
    if (!payload.slots.every((row) => all[row.key] !== undefined)) return;
    await submitRequest(tx, locked, { ...fresh, signatures: all }, chain);
  });
}

/** All signatures are in: record the copy and queue its first call. */
async function submitRequest(
  tx: Db,
  loan: LoanRow,
  request: RequestRow,
  calls: Calls,
): Promise<void> {
  const payload = payloadOf(request);
  await tx
    .update(poolSignatureRequests)
    .set({ status: "submitted" })
    .where(eq(poolSignatureRequests.id, request.id));
  const approval = (key: string) => signedApproval(request, key);
  if (request.kind === "approve") {
    const call = payload.call as unknown as ApproveCall;
    const values = {
      poolAddress: payload.pool,
      governanceAddress: payload.governance,
      chainLoanId: payload.chainLoanId,
      termMonths: payload.termMonths,
      totalDueUnits: payload.totalDueUnits,
      stage: call.startReview ? ("review" as const) : ("funding" as const),
      updatedAt: new Date(),
    };
    await tx
      .insert(poolLoans)
      .values({ loanId: loan.id, ...values })
      .onConflictDoUpdate({ target: poolLoans.loanId, set: values });
    const mirror = await mirrorOf(tx, loan.id);
    if (!mirror) throw new Error("mirror vanished");
    if (call.startReview) {
      await ensureJob(
        tx,
        keyOf(loan.id, `review:${request.id}`),
        relayerCall(loan, mirror, "startReview", [
          payload.chainLoanId,
          approval("start_review"),
        ]),
        true,
      );
    } else {
      await queueFunding(tx, loan, mirror, calls, true);
    }
    return;
  }
  const mirror = await mirrorOf(tx, loan.id);
  if (!mirror) throw new Error("no mirror for a restructure or default");
  if (request.kind === "restructure") {
    const call = payload.call as { newMonths: number; reasonCommitment: Hex };
    await ensureJob(
      tx,
      keyOf(loan.id, `restructure:${request.id}`),
      relayerCall(loan, mirror, "restructure", [
        payload.chainLoanId,
        call.newMonths,
        call.reasonCommitment,
        approval("restructure"),
      ]),
      true,
    );
    return;
  }
  const call = payload.call as { markDefault: boolean; writeDown: string };
  if (call.markDefault) {
    await ensureJob(
      tx,
      keyOf(loan.id, `default:${request.id}`),
      relayerCall(loan, mirror, "markDefault", [
        payload.chainLoanId,
        approval("mark_default"),
      ]),
      true,
    );
  }
  await ensureJob(
    tx,
    keyOf(loan.id, `writedown:${request.id}`),
    relayerCall(loan, mirror, "writeDown", [
      payload.chainLoanId,
      BigInt(call.writeDown),
      approval("write_down"),
    ]),
    true,
  );
}

// ---------------------------------------------------------------- retry

/**
 * After a refusal: a refused call that needed signatures drops its request, so
 * the next one is made from the chain's present state; every other refused
 * call is queued again as it was, under a new key.
 */
export async function retryPoolSteps(
  db: Db,
  loanId: string,
  userId: string,
  nowS: number,
): Promise<number> {
  return db.transaction(async (dbTx) => {
    const tx = dbTx as unknown as Db;
    const loan = await lockLoan(tx, loanId);
    if (!loan) throw new ApiError(404, "NOT_FOUND");
    const d = await derive(tx, loan, nowS);
    const refused = [
      ...new Map(
        d.jobs
          .filter((job) => job.status === "reverted")
          .map((job) => [baseOf(job.idempotencyKey), job] as const),
      ).values(),
    ].filter((job) => {
      const base = baseOf(job.idempotencyKey);
      const latest = d.jobs
        .filter((row) => baseOf(row.idempotencyKey) === base)
        .reduce((a, b) =>
          attemptOf(a.idempotencyKey) > attemptOf(b.idempotencyKey) ? a : b,
        );
      return latest.status === "reverted";
    });
    if (refused.length === 0) throw new ApiError(409, "CHAIN_NOTHING_TO_RETRY");
    for (const job of refused) {
      const requestId = requestIdOf(job.idempotencyKey);
      if (requestId) {
        await tx
          .update(poolSignatureRequests)
          .set({ status: "replaced" })
          .where(eq(poolSignatureRequests.id, requestId));
        continue;
      }
      const base = baseOf(job.idempotencyKey);
      await ensureJob(
        tx,
        base,
        {
          sender: job.sender as NewJob["sender"],
          address: getAddress(job.toAddress),
          abi: job.abiRef as NewJob["abi"],
          functionName: job.functionName,
          args: decodeArgs(abiOf(job.abiRef), job.functionName, job.args),
          ...(job.applicationId ? { applicationId: job.applicationId } : {}),
          ...(job.koperasiId ? { koperasiId: job.koperasiId } : {}),
        },
        true,
      );
    }
    await audit(tx, {
      actorUserId: userId,
      action: "pool_chain.retried",
      objectType: "loan",
      objectId: loanId,
      meta: { steps: refused.length },
    });
    return refused.length;
  });
}
