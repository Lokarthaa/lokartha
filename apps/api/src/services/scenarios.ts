import { type RogueAttempt, toUnits } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import {
  type Address,
  type Hex,
  keccak256,
  type PublicClient,
  toHex,
  zeroHash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Clock } from "../clock";
import type { Db } from "../db/client";
import { koperasi } from "../db/schema";
import { NotFound } from "../errors";
import { revertName } from "../relayer/drain";
import { abiForSimulation } from "../relayer/jobs";
import { audit } from "./audit";
import { recordDeposit } from "./deposits";
import { poolOf } from "./pool-gate";

/** A day after which a forged approval would have expired; the pool refuses it long before that. */
const FORGED_DEADLINE_S = 3600;

/** The pool of a koperasi the scenarios run on: 404 for an unknown koperasi, 409 `POOL_NOT_READY` for one without a pool. */
export async function scenarioPool(
  db: Db,
  koperasiId: string,
): Promise<Address> {
  const [row] = await db
    .select({ id: koperasi.id })
    .from(koperasi)
    .where(eq(koperasi.id, koperasiId));
  if (!row) throw new NotFound();
  return (await poolOf(db, koperasiId)).pool;
}

/**
 * Records a cash deposit to a koperasi's virtual account and leaves it
 * pending, as a bank deposit nobody settled would be: once more than a
 * simulated day has gone by, the daily reconciliation opens `deposit_held`
 * for it. 404 for an unknown koperasi, 409 `POOL_NOT_READY` for one without a
 * pool (nothing would reconcile it).
 */
export async function holdDeposit(
  deps: { db: Db; clock: Clock },
  input: { koperasiId: string; adminUserId: string; amount: number },
): Promise<{ depositId: string }> {
  const { db, clock } = deps;
  await scenarioPool(db, input.koperasiId);
  const deposit = await recordDeposit(db, {
    koperasiId: input.koperasiId,
    userId: input.adminUserId,
    amount: input.amount,
    ref: `scenario-held-${crypto.randomUUID()}`,
    at: new Date(clock.nowMs()),
  });
  await audit(db, {
    actorUserId: input.adminUserId,
    action: "scenario.held_deposit",
    objectType: "deposit",
    objectId: deposit.id,
    meta: { koperasiId: input.koperasiId, amount: input.amount },
  });
  return { depositId: deposit.id };
}

const randomBytes32 = (): Hex => keccak256(toHex(crypto.randomUUID()));

/**
 * What a rogue operator would try with the relayer key, each call only
 * simulated (`eth_call`): nothing is sent, queued or changed. The API holds
 * no signer key, so the "approvals" are signed by freshly made keys that the
 * pool's governance has never registered. The result of each attempt is the
 * name of the contract error that refused it.
 */
export async function simulateRogueOperator(deps: {
  client: PublicClient;
  clock: Clock;
  /** The relayer's address: the pool's operator. */
  relayer: Address;
  pool: Address;
}): Promise<RogueAttempt[]> {
  const { client, clock, relayer, pool } = deps;
  const stranger = privateKeyToAccount(generatePrivateKey());
  const sign = (message: string): Promise<Hex> =>
    stranger.signMessage({ message });
  const forged = {
    signer: stranger.address,
    nonce: 1n,
    deadline: BigInt(Math.floor(clock.nowMs() / 1000) + FORGED_DEADLINE_S),
    signature: await sign("rogue operator"),
  };
  const abi = abiForSimulation("koperasiPool");
  const attempts: {
    attempt: string;
    functionName: string;
    args: readonly unknown[];
  }[] = [
    {
      // No loan was approved at this id, so there is nothing to pay out.
      attempt: "disburse_without_approval",
      functionName: "disburse",
      args: [randomBytes32(), zeroHash],
    },
    {
      // An approval signed by a key that is not an officer of the pool.
      attempt: "approve_with_forged_officer",
      functionName: "approve",
      args: [
        randomBytes32(),
        {
          principal: toUnits(1_000_000),
          termWeeks: 8,
          decisionCommitment: randomBytes32(),
        },
        {
          applicationRef: randomBytes32(),
          grade: 0,
          recommendedLimit: toUnits(1_000_000),
          recommendedWeeks: 8,
          featureCommitment: randomBytes32(),
          attestationsHash: randomBytes32(),
          rulesVersion: randomBytes32(),
          nonce: 1n,
          deadline: forged.deadline,
        },
        await sign("rogue score"),
        [],
        [forged],
      ],
    },
    {
      // Two "signatures" from one key, where a manager and a supervisor are due.
      attempt: "withdraw_with_unknown_signer_twice",
      functionName: "requestWithdrawal",
      args: [1n, randomBytes32(), [forged, forged]],
    },
    {
      // One signature, and no supervisor's.
      attempt: "withdraw_without_supervisor",
      functionName: "requestWithdrawal",
      args: [1n, randomBytes32(), [forged]],
    },
    {
      // A withdrawal nobody requested cannot be executed.
      attempt: "execute_unknown_withdrawal",
      functionName: "executeWithdrawal",
      args: [randomBytes32()],
    },
  ];

  const results: RogueAttempt[] = [];
  for (const { attempt, functionName, args } of attempts) {
    let error: string | null = null;
    try {
      await client.simulateContract({
        address: pool,
        abi,
        functionName,
        args,
        account: relayer,
      });
    } catch (thrown) {
      error = revertName(thrown) ?? null;
      // Anything that is not a revert (the node, the transport) is not an answer.
      if (error === null) throw thrown;
    }
    results.push({ attempt, reverted: error !== null, error });
  }
  return results;
}
