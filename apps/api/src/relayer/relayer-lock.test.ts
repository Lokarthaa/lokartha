import { eq } from "drizzle-orm";
import { type Hex, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { chainClients } from "../chain/clients";
import { relayerJobs } from "../db/schema";
import { type TestChain, testChain } from "../test/chain";
import { type TestDb, testDb } from "../test/db";
import { drain, type RelayerDeps } from "./drain";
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

  it("two drains on separate pools send one transaction and run the handler once", async () => {
    const config = {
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
    };
    // Each "process" has its own clients, so its own nonce manager too.
    const first = chainClients(config);
    const second = chainClients(config);
    const handler = vi.fn(async () => {});
    const handlers = createHandlerRegistry();
    registerHandler(handlers, "record", handler);
    const clock = { nowMs: () => Date.now() };
    const depsA: RelayerDeps = { db: t.db, clients: first, clock, handlers };
    const depsB: RelayerDeps = {
      db: t.pool(),
      clients: second,
      clock,
      handlers,
    };

    const block = await first.public.getBlock();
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
    const job = await enqueue(t.db, {
      kind: "record",
      idempotencyKey: "two-pools",
      sender: "relayer",
      address: chain.deployments.attestationRegistry,
      abi: "attestationRegistry",
      functionName: "record",
      args: [input, signature],
    });
    const before = await first.public.getTransactionCount({
      address: chain.deployments.roles.relayer,
    });

    const results = await Promise.all([drain(depsA), drain(depsB)]);

    expect(results.reduce((n, r) => n + r.confirmed, 0)).toBe(1);
    const [row] = await t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, job.id));
    expect(row?.status).toBe("confirmed");
    expect(handler).toHaveBeenCalledTimes(1);
    expect(
      await first.public.getTransactionCount({
        address: chain.deployments.roles.relayer,
      }),
    ).toBe(before + 1);
  });
});
