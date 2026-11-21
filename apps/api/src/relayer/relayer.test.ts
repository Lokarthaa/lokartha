import { attestationRegistryAbi, mockIdrxAbi } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { type Address, type Hex, toHex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import { type ChainClients, chainClients } from "../chain/clients";
import type { Clock } from "../clock";
import { auditLog, relayerJobs } from "../db/schema";
import { audit } from "../services/audit";
import { type TestChain, testChain } from "../test/chain";
import { type TestDb, testDb } from "../test/db";
import { drain, MAX_ATTEMPTS, type RelayerDeps } from "./drain";
import { createHandlerRegistry, registerHandler } from "./handlers";
import { enqueue, type JobRow, type NewJob } from "./jobs";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const DEAD_RPC = "http://127.0.0.1:1";
const HOUR_MS = 3_600_000;

describe.skipIf(skip)("relayer", () => {
  let chain: TestChain;
  let t: TestDb;
  let clients: ChainClients;
  let deadClients: ChainClients;
  let registryAddress: Address;
  let nowMs: number;
  const clock: Clock = { nowMs: () => nowMs };

  beforeAll(async () => {
    [chain, t] = await Promise.all([testChain(), testDb()]);
    clients = chainClients(chainConfig(chain.rpcUrl));
    deadClients = chainClients(chainConfig(DEAD_RPC));
    registryAddress = chain.deployments.attestationRegistry;
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), t.close()]);
  });
  let errorLog: MockInstance<typeof console.error>;
  beforeEach(async () => {
    await t.reset();
    nowMs = Date.now();
    // Failed attempts are logged to stderr; keep the run quiet and inspectable.
    errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    errorLog.mockRestore();
  });

  const chainConfig = (rpcUrl: string) => ({
    rpcUrl,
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

  const depsWith = (overrides: Partial<RelayerDeps> = {}): RelayerDeps => ({
    db: t.db,
    clients,
    clock,
    handlers: createHandlerRegistry(),
    receiptPollMs: 50,
    ...overrides,
  });

  /** An `AttestationRegistry.record` call, signed by `signerKey`. */
  async function recordJob(
    signerKey: Hex,
    idempotencyKey: string,
  ): Promise<NewJob> {
    const block = await clients.public.getBlock();
    const input = {
      applicationRef: toHex(crypto.getRandomValues(new Uint8Array(32))),
      commitment: toHex(crypto.getRandomValues(new Uint8Array(32))),
      periodEnd: block.timestamp - 86_400n,
      nullifier: toHex(crypto.getRandomValues(new Uint8Array(32))),
      verifierKind: 0,
      deadline: block.timestamp + 3_600n,
    };
    const signature = await privateKeyToAccount(signerKey).signTypedData({
      domain: {
        name: "Lokartha Attestation Registry",
        version: "1",
        chainId: chain.deployments.chainId,
        verifyingContract: registryAddress,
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
    return {
      kind: "record",
      idempotencyKey,
      sender: "relayer",
      address: registryAddress,
      abi: "attestationRegistry",
      functionName: "record",
      args: [input, signature],
    };
  }

  const validJob = (key: string): Promise<NewJob> =>
    recordJob(chain.keys.attestor, key);

  const jobRow = async (id: string): Promise<JobRow> => {
    const [row] = await t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, id));
    if (!row) throw new Error("no such job");
    return row;
  };

  const sentByRelayer = (): Promise<number> =>
    clients.public.getTransactionCount({
      address: chain.deployments.roles.relayer,
    });

  describe("a successful job", () => {
    it("is sent, confirmed with its receipt, and its handler runs once", async () => {
      const handler = vi.fn(async () => {});
      const handlers = createHandlerRegistry();
      registerHandler(handlers, "record", handler);
      const job = await enqueue(t.db, await validJob("ok"));
      expect(job.status).toBe("queued");

      const result = await drain(depsWith({ handlers }));

      expect(result).toEqual({
        confirmed: 1,
        reverted: 0,
        retried: 0,
        failed: 0,
      });
      const row = await jobRow(job.id);
      expect(row.status).toBe("confirmed");
      expect(row.txHash).toMatch(/^0x[0-9a-f]{64}$/);
      expect(row.nonce).toBeTypeOf("number");
      expect(row.lastError).toBeNull();
      expect(row.receipt).toMatchObject({ status: "success" });
      const receipt = row.receipt as {
        blockNumber: number;
        logs: { address: Address; eventName: string }[];
      };
      expect(receipt.blockNumber).toBeGreaterThan(0);
      expect(receipt.logs.map((log) => log.eventName)).toEqual([
        "AttestationRecorded",
      ]);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ id: job.id, txHash: row.txHash }),
        expect.objectContaining({ status: "success" }),
      );
      // The call really landed on chain: the same nullifier is now taken.
      const args = job.args as [{ nullifier: Hex }, Hex];
      const stored = await clients.public.readContract({
        address: registryAddress,
        abi: attestationRegistryAbi,
        functionName: "getAttestation",
        args: [args[0].nullifier],
      });
      expect(stored[4]).toBeGreaterThan(0n);
    });

    it("needs no handler for its kind", async () => {
      const job = await enqueue(t.db, await validJob("no-handler"));
      await drain(depsWith());
      expect((await jobRow(job.id)).status).toBe("confirmed");
    });

    it("keeps one sender's jobs in order with consecutive nonces", async () => {
      const jobs: JobRow[] = [];
      for (const key of ["a", "b", "c"]) {
        jobs.push(await enqueue(t.db, await validJob(`order-${key}`)));
      }
      const result = await drain(depsWith());
      expect(result.confirmed).toBe(3);
      const rows = await Promise.all(jobs.map((j) => jobRow(j.id)));
      const nonces = rows.map((r) => r.nonce ?? -1);
      const [first = -1] = nonces;
      expect(nonces).toEqual([first, first + 1, first + 2]);
    });

    it("sends a job whose arguments hold bigints", async () => {
      const job = await enqueue(t.db, {
        kind: "record",
        idempotencyKey: "mock-idrx",
        sender: "relayer",
        address: chain.deployments.mockIdrx,
        abi: "mockIdrx",
        functionName: "approve",
        args: [chain.deployments.roles.bridge, 2n ** 100n],
      });
      expect(job.args).toEqual([
        chain.deployments.roles.bridge,
        (2n ** 100n).toString(),
      ]);
      await drain(depsWith());
      expect((await jobRow(job.id)).status).toBe("confirmed");
      const allowance = await clients.public.readContract({
        address: chain.deployments.mockIdrx,
        abi: mockIdrxAbi,
        functionName: "allowance",
        args: [chain.deployments.roles.relayer, chain.deployments.roles.bridge],
      });
      expect(allowance).toBe(2n ** 100n);
    });
  });

  describe("a reverting job", () => {
    it("ends reverted with the contract error, is not retried, and sends nothing", async () => {
      const before = await sentByRelayer();
      const job = await enqueue(
        t.db,
        await recordJob(chain.keys.spare[0] as Hex, "bad-signature"),
      );

      const result = await drain(depsWith());

      expect(result.reverted).toBe(1);
      const row = await jobRow(job.id);
      expect(row.status).toBe("reverted");
      expect(row.lastError).toBe("InvalidSigner");
      expect(row.attempts).toBe(1);
      expect(row.txHash).toBeNull();
      expect(row.nonce).toBeNull();
      expect(await sentByRelayer()).toBe(before);

      nowMs += HOUR_MS;
      expect(await drain(depsWith())).toEqual({
        confirmed: 0,
        reverted: 0,
        retried: 0,
        failed: 0,
      });
      expect((await jobRow(job.id)).attempts).toBe(1);
    });
  });

  describe("an unreachable RPC", () => {
    it("retries with backoff, fails after five attempts, then confirms once the RPC is back", async () => {
      const handler = vi.fn(async () => {});
      const handlers = createHandlerRegistry();
      registerHandler(handlers, "record", handler);
      const job = await enqueue(t.db, await validJob("rpc-down"));
      const dead = depsWith({ clients: deadClients, handlers });

      const start = nowMs;
      expect(await drain(dead)).toMatchObject({ retried: 1 });
      let row = await jobRow(job.id);
      expect(row.status).toBe("queued");
      expect(row.attempts).toBe(1);
      expect(row.lastError).toBeTruthy();
      // 2^attempts seconds from the injected clock.
      expect(row.nextAttemptAt?.getTime()).toBe(start + 2_000);

      // Not due yet: the same instant does nothing.
      expect(await drain(dead)).toMatchObject({ retried: 0, failed: 0 });
      expect((await jobRow(job.id)).attempts).toBe(1);

      for (let attempt = 2; attempt < MAX_ATTEMPTS; attempt++) {
        nowMs += HOUR_MS;
        expect(await drain(dead)).toMatchObject({ retried: 1 });
        row = await jobRow(job.id);
        expect(row.attempts).toBe(attempt);
        expect(row.status).toBe("queued");
        expect(row.nextAttemptAt?.getTime()).toBe(nowMs + 2 ** attempt * 1000);
      }
      nowMs += HOUR_MS;
      expect(await drain(dead)).toMatchObject({ failed: 1 });
      row = await jobRow(job.id);
      expect(row.status).toBe("failed");
      expect(row.attempts).toBe(MAX_ATTEMPTS);
      expect(row.txHash).toBeNull();
      expect(handler).not.toHaveBeenCalled();

      nowMs += HOUR_MS;
      expect(await drain(depsWith({ handlers }))).toMatchObject({
        confirmed: 1,
      });
      row = await jobRow(job.id);
      expect(row.status).toBe("confirmed");
      expect(row.lastError).toBeNull();
      expect(handler).toHaveBeenCalledTimes(1);
    }, 60_000);

    it("keeps a job that ended failed out of the queue until its backoff passes", async () => {
      const job = await enqueue(t.db, await validJob("failed-wait"));
      const dead = depsWith({ clients: deadClients });
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        nowMs += HOUR_MS;
        await drain(dead);
      }
      expect((await jobRow(job.id)).status).toBe("failed");
      expect(await drain(depsWith())).toMatchObject({ confirmed: 0 });
      expect((await jobRow(job.id)).status).toBe("failed");
    }, 60_000);
  });

  describe("idempotency", () => {
    it("gives one row and one transaction for the same key", async () => {
      const before = await sentByRelayer();
      const spec = await validJob("same-key");
      const first = await enqueue(t.db, spec);
      const second = await enqueue(t.db, { ...spec, functionName: "record" });
      expect(second.id).toBe(first.id);
      expect(await t.db.select().from(relayerJobs)).toHaveLength(1);

      await drain(depsWith());
      await drain(depsWith());
      expect(await sentByRelayer()).toBe(before + 1);
    });

    it("rolls the job back with the transaction that enqueued it", async () => {
      const spec = await validJob("rolled-back");
      await expect(
        t.db.transaction(async (tx) => {
          await enqueue(tx, spec);
          throw new Error("the triggering change failed");
        }),
      ).rejects.toThrow("the triggering change failed");
      expect(await t.db.select().from(relayerJobs)).toHaveLength(0);
    });

    it("refuses arguments the ABI cannot encode, before queueing", async () => {
      await expect(
        enqueue(t.db, { ...(await validJob("bad-args")), args: ["nope"] }),
      ).rejects.toThrow();
      expect(await t.db.select().from(relayerJobs)).toHaveLength(0);
    });
  });

  describe("a handler that throws", () => {
    it("leaves the job sent, undoes the handler's writes, and retries by reading the receipt", async () => {
      const before = await sentByRelayer();
      let calls = 0;
      const handlers = createHandlerRegistry();
      registerHandler(handlers, "record", async (tx, job) => {
        calls += 1;
        await audit(tx, {
          actorUserId: null,
          action: "relayer.handled",
          objectType: "relayer_job",
          objectId: job.id,
        });
        if (calls === 1) throw new Error("handler broke: secret detail");
      });
      const job = await enqueue(t.db, await validJob("handler-throws"));

      const first = await drain(depsWith({ handlers }));

      expect(first).toMatchObject({ confirmed: 0, retried: 1 });
      let row = await jobRow(job.id);
      expect(row.status).toBe("sent");
      expect(row.txHash).toMatch(/^0x/);
      expect(row.receipt).toBeNull();
      expect(row.attempts).toBe(1);
      expect(row.lastError).toBe("HANDLER_ERROR: Error");
      expect(await t.db.select().from(auditLog)).toHaveLength(0);
      // The log names the error, never its message.
      expect(errorLog).toHaveBeenCalledTimes(1);
      expect(String(errorLog.mock.calls[0]?.[0])).not.toContain(
        "secret detail",
      );
      const hash = row.txHash;

      nowMs += HOUR_MS;
      const second = await drain(depsWith({ handlers }));

      expect(second).toMatchObject({ confirmed: 1 });
      row = await jobRow(job.id);
      expect(row.status).toBe("confirmed");
      expect(row.txHash).toBe(hash);
      expect(row.receipt).toMatchObject({ status: "success" });
      expect(calls).toBe(2);
      expect(await t.db.select().from(auditLog)).toHaveLength(1);
      // Sent once: the retry read the receipt and did not send again.
      expect(await sentByRelayer()).toBe(before + 1);
    });
  });

  describe("receipts", () => {
    it("retries a sent job whose receipt cannot be read, without sending again", async () => {
      const before = await sentByRelayer();
      const job = await enqueue(t.db, await validJob("receipt-lost"));
      // Same hash, then an RPC that is down for the receipt.
      const handlers = createHandlerRegistry();
      registerHandler(handlers, "record", async () => {
        throw new Error("stop after sending");
      });
      await drain(depsWith({ handlers }));
      const sent = await jobRow(job.id);
      expect(sent.status).toBe("sent");

      nowMs += HOUR_MS;
      expect(await drain(depsWith({ clients: deadClients }))).toMatchObject({
        retried: 1,
      });
      const row = await jobRow(job.id);
      expect(row.status).toBe("sent");
      expect(row.txHash).toBe(sent.txHash);
      expect(row.attempts).toBe(2);
      expect(await sentByRelayer()).toBe(before + 1);
    });
  });
});
