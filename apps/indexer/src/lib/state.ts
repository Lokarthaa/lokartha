// Shared helpers of the handlers. Everything here is a pure function of event
// data and entity state: no clock, no RPC, no randomness.
import type {
  ChainState,
  EvmOnEventContext,
  Governance,
  Loan,
  Pool,
  PoolDailySnapshot,
  Withdrawal,
} from "envio";

export type Context = EvmOnEventContext;

const WIB_OFFSET_SECONDS = 7 * 3600;
const DAY_SECONDS = 86_400;

/** Addresses are stored lowercase so ids do not depend on checksum casing. */
export const lower = (value: string): string => value.toLowerCase();

export const chainStateId = (chainId: number): string => String(chainId);
export const poolId = (chainId: number, pool: string): string =>
  `${chainId}-${lower(pool)}`;
export const governanceId = (chainId: number, governance: string): string =>
  `${chainId}-${lower(governance)}`;
export const loanEntityId = (
  chainId: number,
  pool: string,
  loanId: string,
): string => `${chainId}-${lower(pool)}-${loanId}`;
export const withdrawalId = (
  chainId: number,
  pool: string,
  requestId: string,
): string => `${chainId}-${lower(pool)}-${requestId}`;
/** Id of a per-log row: unique per chain, independent of the transaction. */
export const logId = (
  chainId: number,
  blockNumber: number,
  logIndex: number,
): string => `${chainId}-${blockNumber}-${logIndex}`;

export const wibDay = (timestamp: number): number =>
  Math.floor((timestamp + WIB_OFFSET_SECONDS) / DAY_SECONDS);

export const LIVE_STATUSES: ReadonlySet<string> = new Set([
  "active",
  "restructured",
]);

export async function getChainState(
  context: Context,
  chainId: number,
  timestamp: number,
): Promise<ChainState> {
  return context.ChainState.getOrCreate({
    id: chainStateId(chainId),
    chainId,
    factory: undefined,
    scorer: undefined,
    globalPaused: false,
    updatedAt: BigInt(timestamp),
  });
}

/** The pool row; a placeholder when a pool event is seen before PoolCreated. */
export async function getPool(
  context: Context,
  chainId: number,
  address: string,
  block: { number: number; timestamp: number },
): Promise<Pool> {
  return context.Pool.getOrCreate({
    id: poolId(chainId, address),
    chainId,
    address: lower(address),
    koperasiRef: "",
    governance: "",
    cash: 0n,
    idleCash: 0n,
    totalFunded: 0n,
    pendingWithdrawals: 0n,
    paused: false,
    maxLoanBps: undefined,
    paramsJson: undefined,
    offRamp: undefined,
    withdrawalAccountRef: undefined,
    activeLoans: 0,
    outstandingPrincipal: 0n,
    createdAtBlock: BigInt(block.number),
    createdAtTimestamp: BigInt(block.timestamp),
  });
}

export async function getGovernance(
  context: Context,
  chainId: number,
  address: string,
): Promise<Governance> {
  return context.Governance.getOrCreate({
    id: governanceId(chainId, address),
    chainId,
    address: lower(address),
    pool_id: "",
    maxLoanBps: undefined,
    paramsJson: undefined,
    offRamp: undefined,
    withdrawalAccountRef: undefined,
    signerEpoch: 0,
  });
}

/** The loan row; a placeholder when a loan event is seen without its submission. */
export async function getLoan(
  context: Context,
  chainId: number,
  pool: string,
  loanId: string,
  timestamp: number,
): Promise<Loan> {
  return context.Loan.getOrCreate({
    id: loanEntityId(chainId, pool, loanId),
    chainId,
    pool_id: poolId(chainId, pool),
    poolAddress: lower(pool),
    loanId,
    status: "submitted",
    applicationCommitment: undefined,
    consentCommitment: undefined,
    decisionCommitment: undefined,
    termsCommitment: undefined,
    reverificationCommitment: undefined,
    reverificationCount: 0,
    principal: 0n,
    termMonths: undefined,
    aprBps: undefined,
    isOverride: false,
    totalDue: 0n,
    totalPaid: 0n,
    outstanding: 0n,
    principalRepaid: 0n,
    outstandingPrincipal: 0n,
    scheduleMonths: undefined,
    scheduleDue: 0n,
    offRampRef: undefined,
    daysPastDue: undefined,
    restructureCount: 0,
    writtenDown: 0n,
    submittedAt: BigInt(timestamp),
    approvedAt: undefined,
    disbursedAt: undefined,
    updatedAt: BigInt(timestamp),
  });
}

/**
 * Writes the pool and upserts the pool's snapshot of the event's WIB day with
 * the pool's state after the event. `repaid` is added to that day's total.
 */
export async function savePool(
  context: Context,
  pool: Pool,
  timestamp: number,
  repaid = 0n,
): Promise<void> {
  // The contract's idle cash: funds not owed to a withdrawal request.
  context.Pool.set({ ...pool, idleCash: pool.cash - pool.pendingWithdrawals });
  const day = wibDay(timestamp);
  const id = `${pool.id}-${day}`;
  const existing = await context.PoolDailySnapshot.get(id);
  const snapshot: PoolDailySnapshot = {
    id,
    chainId: pool.chainId,
    pool_id: pool.id,
    dayWIB: day,
    cash: pool.cash,
    activeLoans: pool.activeLoans,
    outstanding: pool.outstandingPrincipal,
    repaid: (existing?.repaid ?? 0n) + repaid,
  };
  context.PoolDailySnapshot.set(snapshot);
}

/** The withdrawal row; a placeholder when its request was not seen. */
export async function getWithdrawal(
  context: Context,
  chainId: number,
  pool: string,
  requestId: string,
  timestamp: number,
): Promise<Withdrawal> {
  return context.Withdrawal.getOrCreate({
    id: withdrawalId(chainId, pool, requestId),
    chainId,
    pool_id: poolId(chainId, pool),
    requestId,
    status: "requested",
    amount: 0n,
    accountRef: "",
    executableAt: 0n,
    offRamp: undefined,
    cancelledBy: undefined,
    requestedAt: BigInt(timestamp),
    updatedAt: BigInt(timestamp),
  });
}

type GovernancePatch = {
  maxLoanBps?: number;
  paramsJson?: string;
  offRamp?: string;
  withdrawalAccountRef?: string;
};

/**
 * Stores a governance setting on the governance row and, when the pool is
 * known, on the pool. A setting seen before PoolCreated is copied then.
 */
export async function applyGovernanceSetting(
  context: Context,
  chainId: number,
  governance: string,
  patch: GovernancePatch,
): Promise<void> {
  const link = await getGovernance(context, chainId, governance);
  context.Governance.set({ ...link, ...patch });
  if (link.pool_id === "") return;
  const pool = await context.Pool.get(link.pool_id);
  if (pool) context.Pool.set({ ...pool, ...patch });
}

/** JSON with bigints written as decimal strings. */
export const toJson = (value: unknown): string =>
  JSON.stringify(value, (_key, v) =>
    typeof v === "bigint" ? v.toString() : v,
  );
