import { eq, sql } from "drizzle-orm";
import { type Hex, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type ChainClients, chainClients } from "../chain/clients";
import { rowsOf } from "../db/rows";
import { relayerJobs } from "../db/schema";
import { type TestChain, testChain } from "../test/chain";
import { type TestDb, testDb } from "../test/db";
import { DRAIN_LOCK_KEY, drain, type RelayerDeps } from "./drain";
import { createHandlerRegistry, registerHandler } from "./handlers";
import { enqueue } from "./jobs";

// Needs a real Postgres: PGlite has one connection, so its advisory lock cannot
// show two processes keeping out of each other.
const skip =
  process.env.LOKARTHA_SKIP_CHAIN === "1" || !process.env.TEST_DATABASE_URL;

describe.skipIf(skip)("drain across connection pools", () => {
  let chain: TestChain;
  let t: TestDb;

  beforeAll(async () => {
    [chain, t] = await Promise.all([testChain(), testDb()]);
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), t.close()]);
  });

  const clientsForOneProcess = (): ChainClients =>
    chainClients({
      rpcUrl: chain.rpcUrl,
      chainId: chain.deployments.chainId,
      keys: {
        relayer: chain.keys.relayer,
        attestor: chain.keys.attestor,
        scorer: chain.keys.scorer,
        bridge: chain.keys.bridge,
      },
      feeRecipient: chain.deployments.roles.deployer,
      deployments: chain.deployments,
    });

  /** An attestation the registry accepts, from the attestor key. */
  async function validRecordArgs(
    clients: ChainClients,
  ): Promise<readonly unknown[]> {
    const block = await clients.public.getBlock();
    const input = {
      applicationRef: toHex(crypto.getRandomValues(new Uint8Array(32))),
      commitment: toHex(crypto.getRandomValues(new Uint8Array(32))),
      periodEnd: block.timestamp - 86_400n,
      nullifier: toHex(crypto.getRandomValues(new Uint8Array(32))),
      verifierKind: 0,
      deadline: block.timestamp + 3_600n,
    };
    const signature = await privateKeyToAccount(
      chain.keys.attestor as Hex,
    ).signTypedData({
      domain: {
        name: "Lokartha Attestation Registry",
        version: "1",
        chainId: chain.deployments.chainId,
        verifyingContract: chain.deployments.attestationRegistry,
      },
      types: {
        Attestation: [
          { name: "applicationRef", type: "bytes32" },
          { name: "commitment", type: "bytes32" },
          { name: "periodEnd", type: "uint64" },
          { name: "nullifier", type: "bytes32" },
          { name: "verifierKind", type: "uint8" },
          { name: "deadline", type: "uint256" },
        ],
      },
      primaryType: "Attestation",
      message: input,
    });
    return [input, signature];
  }

  it("keeps a second pool's drain out for as long as the first one holds the lock", async () => {
    const processA = clientsForOneProcess();
    const processB = clientsForOneProcess();
    const poolB = t.pool();
    const handler = vi.fn(async () => {});
    const handlers = createHandlerRegistry();
    registerHandler(handlers, "record", handler);
    const clock = { nowMs: () => Date.now() };

    // Drain A is held inside its first simulation, so it holds the lock.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => {};
    const aIsInside = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const gatedPublic = new Proxy(processA.public, {
      get(target, property) {
        if (property !== "simulateContract") {
          return Reflect.get(target, property, target);
        }
        return async (
          ...args: Parameters<ChainClients["public"]["simulateContract"]>
        ) => {
          reached();
          await gate;
          return target.simulateContract(...args);
        };
      },
    });
    // B's chain client must never be touched while A runs.
    const touchedByB: string[] = [];
    const watchedPublic = new Proxy(processB.public, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          touchedByB.push(String(property));
          return (value as (...a: unknown[]) => unknown)(...args);
        };
      },
    });
    const depsA: RelayerDeps = {
      db: t.db,
      clients: { ...processA, public: gatedPublic },
      clock,
      handlers,
    };
    const depsB: RelayerDeps = {
      db: poolB,
      clients: { ...processB, public: watchedPublic },
      clock,
      handlers,
    };

    const job = await enqueue(t.db, {
      kind: "record",
      idempotencyKey: "two-pools",
      sender: "relayer",
      address: chain.deployments.attestationRegistry,
      abi: "attestationRegistry",
      functionName: "record",
      args: await validRecordArgs(processA),
    });
    const before = await processA.public.getTransactionCount({
      address: chain.deployments.roles.relayer,
    });

    const runA = drain(depsA);
    try {
      await aIsInside;

      // From the other pool the lock cannot be taken ...
      const [probe] = rowsOf<{ locked: boolean }>(
        await poolB.execute(
          sql`select pg_try_advisory_lock(${DRAIN_LOCK_KEY}) as locked`,
        ),
      );
      expect(probe?.locked).toBe(false);

      // ... and a drain there does nothing at all.
      expect(await drain(depsB)).toEqual({
        confirmed: 0,
        reverted: 0,
        retried: 0,
        failed: 0,
        needsReconcile: 0,
      });
      expect(touchedByB).toEqual([]);
    } finally {
      release();
    }
    expect(await runA).toMatchObject({ confirmed: 1 });

    const [row] = await t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, job.id));
    expect(row?.status).toBe("confirmed");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(
      await processA.public.getTransactionCount({
        address: chain.deployments.roles.relayer,
      }),
    ).toBe(before + 1);

    // Once A is done the lock is free again for the other pool.
    const [after] = rowsOf<{ locked: boolean }>(
      await poolB.execute(
        sql`select pg_try_advisory_lock(${DRAIN_LOCK_KEY}) as locked`,
      ),
    );
    expect(after?.locked).toBe(true);
  });
});
