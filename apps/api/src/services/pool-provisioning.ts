import {
  canonicalJson,
  koperasiPoolFactoryAbi,
  toUnits,
} from "@lokartha/shared";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import {
  type Address,
  encodeFunctionData,
  getAddress,
  type Hex,
  keccak256,
  type PublicClient,
  parseEventLogs,
  stringToBytes,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { newSalt, saltedCommitment } from "../chain/ids";
import type { ApiConfig } from "../config";
import { encryptJson } from "../crypto";
import type { Db } from "../db/client";
import {
  koperasi,
  koperasiCommitments,
  koperasiMembers,
  poolProvisioning,
  users,
} from "../db/schema";
import { ApiError } from "../errors";
import { audit } from "./audit";

/**
 * The pool parameters every koperasi starts with (PRD 11): APR by grade
 * A, B and C, the loan cap, the single-approval limit, the override ceiling,
 * the withdrawal delay in seconds and the service fee.
 */
export const DEFAULT_POOL_PARAMS = {
  aprBps: [1800, 2100, 2400],
  maxLoanBps: 2000,
  singleApprovalLimit: toUnits(10_000_000),
  maxOverrideBps: 12_000,
  withdrawDelay: 172_800,
  serviceFeeBps: 0,
} as const;

const WITHDRAWAL_ACCOUNT = "withdrawal_account";

/** What the admin's wallet needs to send the `createPool` transaction. */
export interface PoolTransaction {
  to: Address;
  data: Hex;
  chainId: number;
  koperasiRef: Hex;
  /** Plain Indonesian, for the person who confirms it in their wallet. */
  summary: string;
}

export interface CreatedPool {
  poolAddress: Address;
  governanceAddress: Address;
}

type KoperasiRef = Pick<typeof koperasi.$inferSelect, "id" | "name">;

/** An opaque, unguessable reference: the koperasi id is a random UUID. */
export const koperasiRefOf = (koperasiId: string): Hex =>
  keccak256(stringToBytes(`koperasi:${koperasiId}`));

const SIGNER_ROLES = {
  officers: "koperasi_officer",
  managers: "koperasi_manager",
  supervisors: "koperasi_supervisor",
} as const;

/** The active signers' bound wallets by role, in a fixed order so the call is the same every time. */
async function signerWallets(
  db: Db,
  koperasiId: string,
): Promise<Record<keyof typeof SIGNER_ROLES, Address[]>> {
  const rows = await db
    .select({ role: koperasiMembers.role, wallet: users.walletAddress })
    .from(koperasiMembers)
    .innerJoin(users, eq(users.id, koperasiMembers.userId))
    .where(
      and(
        eq(koperasiMembers.koperasiId, koperasiId),
        eq(koperasiMembers.status, "active"),
      ),
    )
    .orderBy(asc(sql`lower(${users.walletAddress})`));
  const signers = { officers: [], managers: [], supervisors: [] } as Record<
    keyof typeof SIGNER_ROLES,
    Address[]
  >;
  for (const [group, role] of Object.entries(SIGNER_ROLES)) {
    const members = rows.filter((row) => row.role === role);
    if (members.some((member) => member.wallet === null)) {
      throw new ApiError(422, "SIGNER_WALLET_MISSING");
    }
    signers[group as keyof typeof SIGNER_ROLES] = members.map((member) =>
      getAddress(member.wallet as string),
    );
  }
  return signers;
}

/**
 * The koperasi's withdrawal account reference: a salted commitment, created
 * once, its salt kept encrypted.
 *
 * The preimage is a placeholder, `{ koperasiId, kind }`, because the
 * koperasi's real withdrawal account does not exist yet. Once it does, the
 * preimage must include the real account fields (bank, number, holder): a
 * commitment over nothing but ids proves nothing about the account.
 */
async function withdrawalAccountRef(
  db: Db,
  config: Pick<ApiConfig, "columnKey">,
  koperasiId: string,
): Promise<Hex> {
  const find = async (): Promise<Hex | undefined> => {
    const [row] = await db
      .select({ commitment: koperasiCommitments.commitment })
      .from(koperasiCommitments)
      .where(
        and(
          eq(koperasiCommitments.koperasiId, koperasiId),
          eq(koperasiCommitments.kind, WITHDRAWAL_ACCOUNT),
          eq(koperasiCommitments.active, true),
        ),
      );
    return row?.commitment as Hex | undefined;
  };
  const existing = await find();
  if (existing) return existing;
  const preimage = { koperasiId, kind: WITHDRAWAL_ACCOUNT };
  const salt = newSalt();
  await db
    .insert(koperasiCommitments)
    .values({
      koperasiId,
      kind: WITHDRAWAL_ACCOUNT,
      saltEnc: encryptJson(config.columnKey, salt),
      commitment: saltedCommitment(salt, preimage),
      preimageHash: keccak256(stringToBytes(canonicalJson(preimage))),
    })
    // A concurrent request may have stored one first: that one stays.
    .onConflictDoNothing();
  const stored = await find();
  if (!stored) throw new Error("withdrawal account commitment vanished");
  return stored;
}

/**
 * The next version of the koperasi's withdrawal account commitment, for a
 * `SetWithdrawalAccount` change to put on chain: a fresh salt, stored
 * encrypted, and not active. It turns active only when the change is
 * executed (`activateWithdrawalAccount`). Call it inside a transaction that
 * holds a lock of the koperasi's changes: two versions made together would
 * collide on their number.
 */
export async function addWithdrawalAccountVersion(
  tx: Db,
  config: Pick<ApiConfig, "columnKey">,
  koperasiId: string,
): Promise<Hex> {
  const [latest] = await tx
    .select({
      version: sql<number>`coalesce(max(${koperasiCommitments.version}), 0)`,
    })
    .from(koperasiCommitments)
    .where(
      and(
        eq(koperasiCommitments.koperasiId, koperasiId),
        eq(koperasiCommitments.kind, WITHDRAWAL_ACCOUNT),
      ),
    );
  const version = Number(latest?.version ?? 0) + 1;
  const preimage = { koperasiId, kind: WITHDRAWAL_ACCOUNT, version };
  const salt = newSalt();
  const commitment = saltedCommitment(salt, preimage);
  await tx.insert(koperasiCommitments).values({
    koperasiId,
    kind: WITHDRAWAL_ACCOUNT,
    version,
    active: false,
    saltEnc: encryptJson(config.columnKey, salt),
    commitment,
    preimageHash: keccak256(stringToBytes(canonicalJson(preimage))),
  });
  return commitment;
}

/**
 * Makes the commitment `ref` the koperasi's active withdrawal account, and the
 * one before it inactive: the pool's change to `ref` was executed. Nothing
 * happens when `ref` is not one of the koperasi's own commitments.
 */
export async function activateWithdrawalAccount(
  tx: Db,
  koperasiId: string,
  ref: Hex,
): Promise<boolean> {
  const own = and(
    eq(koperasiCommitments.koperasiId, koperasiId),
    eq(koperasiCommitments.kind, WITHDRAWAL_ACCOUNT),
  );
  const [target] = await tx
    .select({ id: koperasiCommitments.id })
    .from(koperasiCommitments)
    .where(and(own, eq(koperasiCommitments.commitment, ref)));
  if (!target) return false;
  // One active at a time: the old one is switched off before the new one is on.
  await tx
    .update(koperasiCommitments)
    .set({ active: false })
    .where(and(own, eq(koperasiCommitments.active, true)));
  await tx
    .update(koperasiCommitments)
    .set({ active: true })
    .where(eq(koperasiCommitments.id, target.id));
  return true;
}

/**
 * Builds the `createPool` call for the Lokartha admin's own wallet to send,
 * and remembers its hash: only a call prepared here is accepted afterwards.
 * Every signer needs a bound wallet (422 `SIGNER_WALLET_MISSING`).
 */
export async function preparePoolTransaction(
  db: Db,
  config: ApiConfig,
  target: KoperasiRef,
): Promise<PoolTransaction> {
  const signers = await signerWallets(db, target.id);
  const koperasiRef = koperasiRefOf(target.id);
  const data = encodeFunctionData({
    abi: koperasiPoolFactoryAbi,
    functionName: "createPool",
    args: [
      koperasiRef,
      signers,
      DEFAULT_POOL_PARAMS,
      privateKeyToAccount(config.chain.keys.bridge).address,
      config.chain.feeRecipient,
      await withdrawalAccountRef(db, config, target.id),
    ],
  });
  // Every call prepared stays acceptable: the admin may have sent an earlier
  // one while a later GET (after a configuration change) prepared another.
  // The history cannot hold a stale signer set today: the signers are fixed
  // when the koperasi is created and no route changes them. When a route that
  // changes signers lands, it must clear `args_hashes` so a call prepared for
  // the old signers can no longer create the pool.
  const argsHash = keccak256(data);
  await db
    .insert(poolProvisioning)
    .values({ koperasiId: target.id, argsHashes: [argsHash] })
    .onConflictDoUpdate({
      target: poolProvisioning.koperasiId,
      set: {
        argsHashes: sql`case when ${poolProvisioning.argsHashes} @> to_jsonb(${argsHash}::text) then ${poolProvisioning.argsHashes} else ${poolProvisioning.argsHashes} || to_jsonb(${argsHash}::text) end`,
      },
      setWhere: isNull(poolProvisioning.txHash),
    });
  return {
    to: config.chain.deployments.factory,
    data,
    chainId: config.chain.chainId,
    koperasiRef,
    summary:
      `Buat pool koperasi ${target.name} dengan ${signers.officers.length} petugas, ` +
      `${signers.managers.length} pengurus, dan ${signers.supervisors.length} pengawas, ` +
      "memakai pengaturan bawaan. Kirim transaksi ini dari wallet admin Lokartha.",
  };
}

const NoMatchingEvent = (): ApiError =>
  new ApiError(422, "NO_MATCHING_ONCHAIN_EVENT");

/**
 * Accepts the admin's own `createPool` transaction: it must have succeeded,
 * been sent to the factory with exactly a call prepared for this koperasi,
 * and the factory must have announced the pool for this koperasi's reference.
 * The same transaction again returns the stored addresses; any other
 * transaction for a koperasi that has a pool is `POOL_EXISTS`.
 */
export async function confirmPoolTransaction(
  deps: { db: Db; config: ApiConfig; client: PublicClient },
  target: KoperasiRef,
  txHash: Hex,
  actorUserId: string,
): Promise<CreatedPool> {
  const { db, config, client } = deps;
  const factory = config.chain.deployments.factory;
  // `handle` is the open transaction when called inside one: asking the pool
  // for another connection there can wait forever for the one it holds.
  const stored = async (
    handle: Db = db,
  ): Promise<
    { pool: CreatedPool | undefined; txHash: string | null } | undefined
  > => {
    const [row] = await handle
      .select({
        poolAddress: koperasi.poolAddress,
        governanceAddress: koperasi.governanceAddress,
        txHash: poolProvisioning.txHash,
      })
      .from(koperasi)
      .leftJoin(poolProvisioning, eq(poolProvisioning.koperasiId, koperasi.id))
      .where(eq(koperasi.id, target.id));
    if (!row) return undefined;
    return {
      txHash: row.txHash,
      pool:
        row.poolAddress && row.governanceAddress
          ? {
              poolAddress: getAddress(row.poolAddress),
              governanceAddress: getAddress(row.governanceAddress),
            }
          : undefined,
    };
  };
  const already = (
    current: Awaited<ReturnType<typeof stored>>,
  ): CreatedPool | undefined => {
    if (!current?.pool) return undefined;
    if (current.txHash?.toLowerCase() === txHash.toLowerCase()) {
      return current.pool;
    }
    throw new ApiError(409, "POOL_EXISTS");
  };

  const before = already(await stored());
  if (before) return before;

  const [prepared] = await db
    .select({ argsHashes: poolProvisioning.argsHashes })
    .from(poolProvisioning)
    .where(eq(poolProvisioning.koperasiId, target.id));
  if (!prepared) throw NoMatchingEvent();

  const receipt = await client
    .getTransactionReceipt({ hash: txHash })
    .catch((error: unknown) => {
      if (error instanceof TransactionReceiptNotFoundError) {
        throw NoMatchingEvent();
      }
      throw error;
    });
  const transaction = await client
    .getTransaction({ hash: txHash })
    .catch((error: unknown) => {
      if (error instanceof TransactionNotFoundError) throw NoMatchingEvent();
      throw error;
    });
  if (
    receipt.status !== "success" ||
    !receipt.to ||
    getAddress(receipt.to) !== factory ||
    !prepared.argsHashes.includes(keccak256(transaction.input))
  ) {
    throw NoMatchingEvent();
  }
  // Only what the factory itself emitted counts: another contract can log any event.
  const koperasiRef = koperasiRefOf(target.id);
  const created = parseEventLogs({
    abi: koperasiPoolFactoryAbi,
    eventName: "PoolCreated",
    logs: receipt.logs.filter((log) => getAddress(log.address) === factory),
  }).find((log) => log.args.koperasiRef === koperasiRef);
  if (!created) throw NoMatchingEvent();
  const pool: CreatedPool = {
    poolAddress: getAddress(created.args.pool),
    governanceAddress: getAddress(created.args.governance),
  };

  return db.transaction(async (tx) => {
    const [updated] = await tx
      .update(koperasi)
      .set({
        poolAddress: pool.poolAddress,
        governanceAddress: pool.governanceAddress,
      })
      .where(and(eq(koperasi.id, target.id), isNull(koperasi.poolAddress)))
      .returning({ id: koperasi.id });
    if (!updated) {
      // Another request registered a pool first.
      const winner = already(await stored(tx));
      if (winner) return winner;
      throw new ApiError(409, "POOL_EXISTS");
    }
    await tx
      .update(poolProvisioning)
      .set({ txHash: receipt.transactionHash })
      .where(eq(poolProvisioning.koperasiId, target.id));
    await audit(tx, {
      actorUserId,
      action: "koperasi.pool_created",
      objectType: "koperasi",
      objectId: target.id,
      meta: {
        poolAddress: pool.poolAddress,
        governanceAddress: pool.governanceAddress,
      },
    });
    return pool;
  });
}
