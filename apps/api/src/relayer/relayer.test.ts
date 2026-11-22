import { attestationRegistryAbi, mockIdrxAbi } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import {
  type Address,
  BaseError,
  createWalletClient,
  encodeFunctionData,
  type Hex,
  http,
  keccak256,
  numberToHex,
  parseGwei,
  parseTransaction,
  TransactionReceiptNotFoundError,
  toHex,
} from "viem";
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
import { enqueue, type JobRow, type NewJob, requeueJob } from "./jobs";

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
        needsReconcile: 0,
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
      // Checksummed (EIP-55), the same form as the deployments file.
      expect(receipt.logs[0]?.address).toBe(registryAddress);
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

    it("shows its handler the job already confirmed, with its receipt stored", async () => {
      const seen: { status: string; receipt: unknown }[] = [];
      const handlers = createHandlerRegistry();
      registerHandler(handlers, "record", async (tx, job) => {
        const [row] = await tx
          .select()
          .from(relayerJobs)
          .where(eq(relayerJobs.id, job.id));
        if (row) seen.push({ status: row.status, receipt: row.receipt });
      });
      await enqueue(t.db, await validJob("sees-confirmed"));

      await drain(depsWith({ handlers }));

      expect(seen).toHaveLength(1);
      expect(seen[0]?.status).toBe("confirmed");
      expect(seen[0]?.receipt).toMatchObject({ status: "success" });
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

  describe("confirmations", () => {
    const mine = async (blocks: number): Promise<void> => {
      for (let i = 0; i < blocks; i++) {
        const response = await fetch(chain.rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "evm_mine",
            params: [],
          }),
        });
        expect(response.ok).toBe(true);
      }
    };

    it("keeps a mined job `sent` until it has its confirmations, and runs the handler only then", async () => {
      const handler = vi.fn(async () => {});
      const handlers = createHandlerRegistry();
      registerHandler(handlers, "record", handler);
      const job = await enqueue(t.db, await validJob("deep"));
      const deps = depsWith({ handlers, confirmations: 3 });

      // The transaction is in block N: it has one confirmation.
      expect(await drain(deps)).toMatchObject({ confirmed: 0, retried: 0 });
      expect((await jobRow(job.id)).status).toBe("sent");
      expect(handler).not.toHaveBeenCalled();

      // Two confirmations: still not final.
      await mine(1);
      expect(await drain(deps)).toMatchObject({ confirmed: 0, retried: 0 });
      expect((await jobRow(job.id)).status).toBe("sent");
      expect(handler).not.toHaveBeenCalled();

      // The third block on top (the transaction's own counts as the first).
      await mine(1);
      expect(await drain(deps)).toMatchObject({ confirmed: 1 });
      const row = await jobRow(job.id);
      expect(row.status).toBe("confirmed");
      expect(row.receipt).toMatchObject({ status: "success" });
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("holds a sender's later jobs behind a job that is not deep enough", async () => {
      const first = await enqueue(t.db, await validJob("deep-first"));
      const second = await enqueue(t.db, await validJob("deep-second"));
      const deps = depsWith({ confirmations: 2 });

      await drain(deps);
      expect((await jobRow(first.id)).status).toBe("sent");
      expect((await jobRow(second.id)).status).toBe("queued");

      await mine(1);
      await drain(deps);
      expect((await jobRow(first.id)).status).toBe("confirmed");
      expect((await jobRow(second.id)).status).toBe("sent");
    });

    it("confirms at once with the default of one confirmation", async () => {
      const job = await enqueue(t.db, await validJob("deep-default"));
      expect(await drain(depsWith())).toMatchObject({ confirmed: 1 });
      expect((await jobRow(job.id)).status).toBe("confirmed");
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
        needsReconcile: 0,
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

      // `failed` is final: no amount of waiting retries it.
      nowMs += HOUR_MS;
      expect(await drain(depsWith({ handlers }))).toMatchObject({
        confirmed: 0,
      });
      expect((await jobRow(job.id)).status).toBe("failed");

      // An admin requeues it.
      expect(await requeueJob(t.db, job.id)).toMatchObject({
        status: "queued",
        attempts: 0,
        lastError: null,
      });
      expect(await drain(depsWith({ handlers }))).toMatchObject({
        confirmed: 1,
      });
      row = await jobRow(job.id);
      expect(row.status).toBe("confirmed");
      expect(row.lastError).toBeNull();
      expect(handler).toHaveBeenCalledTimes(1);
    }, 60_000);

    it("requeues only a failed, needs_reconcile or handler_failed job", async () => {
      const job = await enqueue(t.db, await validJob("requeue-guard"));
      expect(await requeueJob(t.db, job.id)).toBeUndefined();
      await drain(depsWith());
      expect(await requeueJob(t.db, job.id)).toBeUndefined();
      expect((await jobRow(job.id)).status).toBe("confirmed");
    });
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

  describe("a handler that keeps throwing", () => {
    /** Fails `MAX_ATTEMPTS` drains of a mined job whose handler throws. */
    async function failHandler(
      job: JobRow,
      handlers: ReturnType<typeof createHandlerRegistry>,
    ): Promise<void> {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        nowMs += HOUR_MS;
        await drain(depsWith({ handlers }));
      }
      expect((await jobRow(job.id)).attempts).toBe(MAX_ATTEMPTS);
    }

    it("ends handler_failed, holds no sender back, and a requeue runs only the handler", async () => {
      const before = await sentByRelayer();
      let broken = true;
      const handled: string[] = [];
      const handlers = createHandlerRegistry();
      registerHandler(handlers, "record", async (_tx, job) => {
        handled.push(job.id);
        if (broken) throw new Error("handler broke");
      });
      const stuck = await enqueue(t.db, await validJob("hf-first"));
      await failHandler(stuck, handlers);

      let row = await jobRow(stuck.id);
      expect(row.status).toBe("handler_failed");
      expect(row.lastError).toBe("HANDLER_ERROR: Error");
      expect(row.receipt).toBeNull();
      const hash = row.txHash;
      expect(hash).toMatch(/^0x/);
      const logged = errorLog.mock.calls.map((call) => String(call[0]));
      expect(
        logged.some(
          (line) =>
            line.includes("relayer_handler_failed") && line.includes(stuck.id),
        ),
      ).toBe(true);

      // The sender is free: a later job runs, and nothing is sent twice.
      const later = await enqueue(t.db, await validJob("hf-later"));
      nowMs += HOUR_MS;
      broken = false;
      expect(
        await drain(depsWith({ handlers: createHandlerRegistry() })),
      ).toMatchObject({ confirmed: 1 });
      expect((await jobRow(later.id)).status).toBe("confirmed");
      expect((await jobRow(stuck.id)).status).toBe("handler_failed");
      expect(await sentByRelayer()).toBe(before + 2);

      // A requeue runs the handler again, on the receipt: no new transaction.
      expect(await requeueJob(t.db, stuck.id)).toMatchObject({
        status: "queued",
        attempts: 0,
        lastError: null,
      });
      expect(await drain(depsWith({ handlers }))).toMatchObject({
        confirmed: 1,
      });
      row = await jobRow(stuck.id);
      expect(row.status).toBe("confirmed");
      expect(row.txHash).toBe(hash);
      expect(row.receipt).toMatchObject({ status: "success" });
      expect(handled.at(-1)).toBe(stuck.id);
      expect(await sentByRelayer()).toBe(before + 2);
    });

    it("is not a handler failure when the receipt cannot be read", async () => {
      const job = await enqueue(t.db, await validJob("hf-rpc"));
      await drain(depsWith());
      await t.admin
        .update(relayerJobs)
        .set({ status: "sent", receipt: null })
        .where(eq(relayerJobs.id, job.id));
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        nowMs += HOUR_MS;
        await drain(depsWith({ clients: deadClients }));
      }
      expect((await jobRow(job.id)).status).toBe("failed");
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

  // -- Signed transactions, concurrency, ordering --------------------------

  type Public = ChainClients["public"];

  /** `clients` with some public-client calls replaced. */
  function proxied(
    overrides: Record<string, (...args: never[]) => unknown>,
  ): ChainClients {
    const publicClient = new Proxy(clients.public, {
      get(target, property) {
        const replaced =
          typeof property === "string" ? overrides[property] : undefined;
        return replaced ?? Reflect.get(target, property, target);
      },
    });
    return { ...clients, public: publicClient };
  }

  /** A broadcast that reaches the node and then fails, as a dropped connection would. */
  const broadcastThenFail = (): ChainClients =>
    proxied({
      sendRawTransaction: async (
        ...args: Parameters<Public["sendRawTransaction"]>
      ) => {
        await clients.public.sendRawTransaction(...args);
        throw new Error("socket hang up");
      },
    });

  /** A broadcast that never reaches the node. */
  const broadcastLost = (): ChainClients =>
    proxied({
      sendRawTransaction: async () => {
        throw new Error("socket hang up");
      },
    });

  async function rpc(method: string, params: unknown[] = []): Promise<void> {
    const response = await fetch(chain.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await response.json()) as { error?: { message: string } };
    if (body.error) throw new Error(body.error.message);
  }

  /** Runs `body` with automine off, so transactions wait until `evm_mine`. */
  async function withoutAutomine(body: () => Promise<void>): Promise<void> {
    await rpc("evm_setAutomine", [false]);
    try {
      await body();
    } finally {
      await rpc("evm_setAutomine", [true]);
    }
  }

  /** Runs `body` with the chain's base fee far above any fee signed before it. */
  async function withHighBaseFee(body: () => Promise<void>): Promise<void> {
    try {
      await rpc("anvil_setNextBlockBaseFeePerGas", [
        numberToHex(parseGwei("500")),
      ]);
      await rpc("evm_mine");
      await body();
    } finally {
      await rpc("anvil_setNextBlockBaseFeePerGas", [
        numberToHex(parseGwei("1")),
      ]);
      await rpc("evm_mine");
    }
  }

  async function waitForStatus(id: string, status: string): Promise<void> {
    const deadline = Date.now() + 15_000;
    while ((await jobRow(id)).status !== status) {
      if (Date.now() > deadline) throw new Error(`job never became ${status}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  const countingHandlers = (): {
    handlers: ReturnType<typeof createHandlerRegistry>;
    handler: ReturnType<typeof vi.fn>;
  } => {
    const handler = vi.fn(async () => {});
    const handlers = createHandlerRegistry();
    registerHandler(handlers, "record", handler);
    return { handlers, handler };
  };

  describe("the signed transaction", () => {
    it("is stored before broadcast, so a broadcast that succeeds and then errors is not sent twice", async () => {
      const before = await sentByRelayer();
      const { handlers, handler } = countingHandlers();
      const job = await enqueue(t.db, await validJob("broadcast-then-fail"));

      expect(
        await drain(depsWith({ clients: broadcastThenFail(), handlers })),
      ).toMatchObject({ retried: 1, confirmed: 0 });
      let row = await jobRow(job.id);
      expect(row.status).toBe("sending");
      expect(row.attempts).toBe(1);
      expect(row.rawTx).toMatch(/^0x/);
      expect(keccak256(row.rawTx as Hex)).toBe(row.txHash);
      expect(row.nonce).toBeTypeOf("number");
      expect(await sentByRelayer()).toBe(before + 1);
      const { txHash, rawTx, nonce } = row;

      nowMs += HOUR_MS;
      expect(await drain(depsWith({ handlers }))).toMatchObject({
        confirmed: 1,
      });
      row = await jobRow(job.id);
      expect(row.status).toBe("confirmed");
      expect({
        txHash: row.txHash,
        rawTx: row.rawTx,
        nonce: row.nonce,
      }).toEqual({ txHash, rawTx, nonce });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(await sentByRelayer()).toBe(before + 1);
    });

    it("is broadcast again, unchanged, when the first broadcast never arrived", async () => {
      const before = await sentByRelayer();
      const { handlers, handler } = countingHandlers();
      const job = await enqueue(t.db, await validJob("broadcast-lost"));

      await drain(depsWith({ clients: broadcastLost(), handlers }));
      const stored = await jobRow(job.id);
      expect(stored.status).toBe("sending");
      expect(await sentByRelayer()).toBe(before);

      nowMs += HOUR_MS;
      expect(await drain(depsWith({ handlers }))).toMatchObject({
        confirmed: 1,
      });
      const row = await jobRow(job.id);
      expect(row.status).toBe("confirmed");
      expect(row.txHash).toBe(stored.txHash);
      expect(row.nonce).toBe(stored.nonce);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(await sentByRelayer()).toBe(before + 1);
    });

    it("treats a node that already has the transaction as success", async () => {
      const before = await sentByRelayer();
      const { handlers, handler } = countingHandlers();
      const job = await enqueue(t.db, await validJob("already-known"));
      await withoutAutomine(async () => {
        // The first broadcast lands in the mempool, then the call errors.
        await drain(depsWith({ clients: broadcastThenFail(), handlers }));
        expect((await jobRow(job.id)).status).toBe("sending");

        nowMs += HOUR_MS;
        const run = drain(depsWith({ handlers }));
        await waitForStatus(job.id, "sent");
        await rpc("evm_mine");
        expect(await run).toMatchObject({ confirmed: 1 });
      });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(await sentByRelayer()).toBe(before + 1);
    });

    it("ends reverted when it is mined and reverts", async () => {
      const spec = await validJob("mined-revert");
      const { handlers, handler } = countingHandlers();
      const job = await enqueue(t.db, spec);
      await withoutAutomine(async () => {
        const run = drain(depsWith({ handlers }));
        await waitForStatus(job.id, "sent");
        // The same attestation, from another account with a higher tip, is mined first.
        const competitor = createWalletClient({
          account: privateKeyToAccount(chain.keys.spare[1] as Hex),
          chain: clients.wallets.relayer.chain,
          transport: http(chain.rpcUrl),
        });
        await competitor.sendTransaction({
          to: registryAddress,
          data: encodeFunctionData({
            abi: attestationRegistryAbi,
            functionName: "record",
            args: spec.args as never,
          }),
          gas: 500_000n,
          maxPriorityFeePerGas: parseGwei("20"),
          maxFeePerGas: parseGwei("40"),
        });
        await rpc("evm_mine");
        expect(await run).toMatchObject({ reverted: 1, confirmed: 0 });
      });
      const row = await jobRow(job.id);
      expect(row.status).toBe("reverted");
      expect(row.lastError).toBe("TransactionReverted");
      expect(row.attempts).toBe(1);
      expect(row.txHash).toMatch(/^0x/);
      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe("a call that reverts after an earlier attempt failed", () => {
    it("is reverted, not held for a person: no transaction of it was ever signed", async () => {
      const before = await sentByRelayer();
      const job = await enqueue(
        t.db,
        await recordJob(chain.keys.spare[0] as Hex, "revert-after-failure"),
      );
      await drain(depsWith({ clients: deadClients }));
      expect((await jobRow(job.id)).attempts).toBe(1);

      nowMs += HOUR_MS;
      expect(await drain(depsWith())).toMatchObject({
        needsReconcile: 0,
        reverted: 1,
      });
      const row = await jobRow(job.id);
      expect(row.status).toBe("reverted");
      expect(row.lastError).toBe("InvalidSigner");
      expect(row.attempts).toBe(2);
      expect(row.txHash).toBeNull();
      expect(await sentByRelayer()).toBe(before);

      // Nothing holds the sender: its next job goes through.
      const next = await enqueue(t.db, await validJob("after-revert"));
      expect(await drain(depsWith())).toMatchObject({ confirmed: 1 });
      expect((await jobRow(next.id)).status).toBe("confirmed");
    });
  });

  describe("concurrent drains", () => {
    it("send one transaction and run the handler once", async () => {
      const before = await sentByRelayer();
      const { handlers, handler } = countingHandlers();
      const job = await enqueue(t.db, await validJob("two-drains"));
      const deps = depsWith({ handlers });

      const results = await Promise.all([drain(deps), drain(deps)]);

      expect(results.reduce((n, r) => n + r.confirmed, 0)).toBe(1);
      expect((await jobRow(job.id)).status).toBe("confirmed");
      expect(handler).toHaveBeenCalledTimes(1);
      expect(await sentByRelayer()).toBe(before + 1);
    });

    it("cannot confirm a job another process already moved on, and undo the handler's writes", async () => {
      let failing = true;
      const handlers = createHandlerRegistry();
      registerHandler(handlers, "record", async (tx, job) => {
        await audit(tx, {
          actorUserId: null,
          action: "relayer.handled",
          objectType: "relayer_job",
          objectId: job.id,
        });
        if (failing) throw new Error("not yet");
      });
      const job = await enqueue(t.db, await validJob("cas-confirm"));
      await drain(depsWith({ handlers }));
      expect((await jobRow(job.id)).status).toBe("sent");

      // Another process ends the job between this drain's read and its confirm.
      failing = false;
      nowMs += HOUR_MS;
      const racing = proxied({
        getTransactionReceipt: async (
          ...args: Parameters<Public["getTransactionReceipt"]>
        ) => {
          await t.db
            .update(relayerJobs)
            .set({ status: "reverted" })
            .where(eq(relayerJobs.id, job.id));
          return clients.public.getTransactionReceipt(...args);
        },
      });
      expect(
        await drain(depsWith({ clients: racing, handlers })),
      ).toMatchObject({ confirmed: 0 });

      expect((await jobRow(job.id)).status).toBe("reverted");
      expect(await t.db.select().from(auditLog)).toHaveLength(0);
    });
  });

  describe("one sender's jobs", () => {
    it("wait for an earlier job of that sender, while other senders go on", async () => {
      const before = await sentByRelayer();
      const a = await enqueue(t.db, await validJob("order-a"));
      const b = await enqueue(t.db, await validJob("order-b"));
      const c = await enqueue(t.db, {
        ...(await validJob("order-c")),
        sender: "bridge",
      });
      // The node is unreachable for the relayer account's first job only.
      const flaky = proxied({
        simulateContract: async (
          ...args: Parameters<Public["simulateContract"]>
        ) => {
          if (args[0].account === clients.wallets.relayer.account) {
            throw new Error("timeout");
          }
          return clients.public.simulateContract(...args);
        },
      });

      expect(await drain(depsWith({ clients: flaky }))).toMatchObject({
        retried: 1,
        confirmed: 1,
      });
      expect((await jobRow(a.id)).status).toBe("queued");
      expect((await jobRow(a.id)).attempts).toBe(1);
      const waiting = await jobRow(b.id);
      expect([waiting.status, waiting.attempts]).toEqual(["queued", 0]);
      expect((await jobRow(c.id)).status).toBe("confirmed");

      // A is backing off, so B still waits behind it.
      expect(await drain(depsWith())).toMatchObject({ confirmed: 0 });
      expect((await jobRow(b.id)).status).toBe("queued");
      expect(await sentByRelayer()).toBe(before);

      nowMs += HOUR_MS;
      expect(await drain(depsWith())).toMatchObject({ confirmed: 2 });
      const [rowA, rowB] = await Promise.all([jobRow(a.id), jobRow(b.id)]);
      expect(rowA.nonce).toBeTypeOf("number");
      expect(rowB.nonce).toBe((rowA.nonce ?? -2) + 1);
    });
  });

  describe("a stuck nonce", () => {
    it("blocks the sender's later jobs while a failed job holds it, until it is requeued", async () => {
      const before = await sentByRelayer();
      const a = await enqueue(t.db, await validJob("blocker"));
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        nowMs += HOUR_MS;
        await drain(depsWith({ clients: broadcastLost() }));
      }
      const failed = await jobRow(a.id);
      expect(failed.status).toBe("failed");
      expect(failed.rawTx).toMatch(/^0x/);
      const b = await enqueue(t.db, await validJob("blocked"));

      nowMs += HOUR_MS;
      expect(await drain(depsWith())).toMatchObject({ confirmed: 0 });
      const waiting = await jobRow(b.id);
      expect([waiting.status, waiting.attempts]).toEqual(["queued", 0]);
      expect(await sentByRelayer()).toBe(before);
      // The operator is told which job holds the sender.
      const logged = errorLog.mock.calls.map((call) => String(call[0]));
      expect(
        logged.some(
          (line) =>
            line.includes("relayer_sender_blocked") && line.includes(a.id),
        ),
      ).toBe(true);

      expect(await requeueJob(t.db, a.id)).toMatchObject({ status: "queued" });
      expect(await drain(depsWith())).toMatchObject({ confirmed: 2 });
      const [rowA, rowB] = await Promise.all([jobRow(a.id), jobRow(b.id)]);
      expect(rowA.nonce).toBe(failed.nonce);
      expect(rowB.nonce).toBe((rowA.nonce ?? -2) + 1);
      expect(await sentByRelayer()).toBe(before + 2);
    });

    /** A job with a stored transaction, whose nonce another transaction then takes. */
    async function jobWithTakenNonce(key: string): Promise<JobRow> {
      const job = await enqueue(t.db, await validJob(key));
      await drain(depsWith({ clients: broadcastLost() }));
      const stored = await jobRow(job.id);
      expect(stored.status).toBe("sending");
      await clients.wallets.relayer.sendTransaction({
        to: chain.deployments.roles.bridge,
        value: 1n,
        nonce: stored.nonce as number,
      });
      return stored;
    }

    it("asks for the receipt once more before it calls a nonce taken", async () => {
      const { handlers, handler } = countingHandlers();
      const job = await enqueue(t.db, await validJob("receipt-lag"));
      await drain(depsWith({ clients: broadcastLost(), handlers }));
      const stored = await jobRow(job.id);
      expect(stored.status).toBe("sending");
      // The transaction reaches the chain by another road: the nonce is spent.
      await clients.public.sendRawTransaction({
        serializedTransaction: stored.rawTx as Hex,
      });
      // The node serves no receipt for the first two asks (the drain's own
      // look, then the settlement's), and the real one for the third.
      let asks = 0;
      const lagging = proxied({
        getTransactionReceipt: async (
          ...args: Parameters<Public["getTransactionReceipt"]>
        ) => {
          asks += 1;
          if (asks <= 2) {
            throw new TransactionReceiptNotFoundError({ hash: args[0].hash });
          }
          return clients.public.getTransactionReceipt(...args);
        },
      });
      nowMs += HOUR_MS;
      expect(
        await drain(depsWith({ clients: lagging, handlers })),
      ).toMatchObject({ confirmed: 1, needsReconcile: 0 });
      expect((await jobRow(job.id)).status).toBe("confirmed");
      expect(handler).toHaveBeenCalledTimes(1);
      expect(asks).toBeGreaterThanOrEqual(3);
    });

    it("is not mistaken for success when it was taken by another transaction, and can be signed again", async () => {
      const before = await sentByRelayer();
      const { handlers, handler } = countingHandlers();
      const stored = await jobWithTakenNonce("taken-nonce");
      const next = await enqueue(t.db, await validJob("behind-taken-nonce"));

      nowMs += HOUR_MS;
      expect(await drain(depsWith({ handlers }))).toMatchObject({
        needsReconcile: 1,
        confirmed: 0,
      });
      let row = await jobRow(stored.id);
      expect(row.status).toBe("needs_reconcile");
      expect(row.lastError).toBe("NonceConsumed");
      expect(row.txHash).toBe(stored.txHash);
      expect(handler).not.toHaveBeenCalled();
      expect((await jobRow(next.id)).status).toBe("queued");
      // Only the other transaction reached the chain.
      expect(await sentByRelayer()).toBe(before + 1);

      expect(
        await requeueJob(t.db, stored.id, {
          resign: true,
          client: clients.public,
        }),
      ).toMatchObject({
        status: "queued",
        rawTx: null,
        txHash: null,
        nonce: null,
        attempts: 0,
      });
      expect(await drain(depsWith({ handlers }))).toMatchObject({
        confirmed: 2,
      });
      row = await jobRow(stored.id);
      expect(row.status).toBe("confirmed");
      expect(row.nonce).toBeGreaterThan(stored.nonce as number);
      expect(row.txHash).not.toBe(stored.txHash);
      expect(handler).toHaveBeenCalledTimes(2);
      expect(await sentByRelayer()).toBe(before + 3);
    });

    it("is not mistaken for success when the node answers nonce too low", async () => {
      const { handlers, handler } = countingHandlers();
      const stored = await jobWithTakenNonce("nonce-too-low");
      // A node that has not caught up: it still reports the old nonce.
      const behind = proxied({
        getTransactionCount: async () => stored.nonce,
      });

      nowMs += HOUR_MS;
      expect(
        await drain(depsWith({ clients: behind, handlers })),
      ).toMatchObject({ needsReconcile: 1, confirmed: 0 });
      const row = await jobRow(stored.id);
      expect(row.status).toBe("needs_reconcile");
      expect(row.lastError).toBe("NonceConsumed");
      expect(handler).not.toHaveBeenCalled();
    });
  });

  describe("fees that no longer pay", () => {
    it("signs the same call again at the same nonce with higher fees and keeps the old hash", async () => {
      const before = await sentByRelayer();
      const { handlers, handler } = countingHandlers();
      const job = await enqueue(t.db, await validJob("underpriced"));
      await drain(depsWith({ clients: broadcastLost() }));
      const old = await jobRow(job.id);
      expect(old.status).toBe("sending");

      await withHighBaseFee(async () => {
        nowMs += HOUR_MS;
        expect(await drain(depsWith({ handlers }))).toMatchObject({
          confirmed: 1,
        });
      });

      const row = await jobRow(job.id);
      expect(row.status).toBe("confirmed");
      expect(row.nonce).toBe(old.nonce);
      expect(row.txHash).not.toBe(old.txHash);
      expect(row.supersededTxHashes).toEqual([old.txHash]);
      expect(keccak256(row.rawTx as Hex)).toBe(row.txHash);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(await sentByRelayer()).toBe(before + 1);
    });
  });

  describe("a re-signed transaction", () => {
    it("counts a failed broadcast against the re-signed row", async () => {
      const { handlers, handler } = countingHandlers();
      const job = await enqueue(t.db, await validJob("resign-fails"));
      await drain(depsWith({ clients: broadcastLost() }));
      const old = await jobRow(job.id);
      let calls = 0;
      // The stored transaction is refused as underpriced, then the re-signed
      // one meets a dead connection.
      const flaky = proxied({
        sendRawTransaction: async (
          ...args: Parameters<Public["sendRawTransaction"]>
        ) => {
          calls += 1;
          if (calls === 1) return clients.public.sendRawTransaction(...args);
          throw new Error("socket hang up");
        },
      });

      await withHighBaseFee(async () => {
        nowMs += HOUR_MS;
        expect(
          await drain(depsWith({ clients: flaky, handlers })),
        ).toMatchObject({ retried: 1 });
        const row = await jobRow(job.id);
        expect(row.status).toBe("sending");
        expect(row.attempts).toBe(2);
        expect(row.txHash).not.toBe(old.txHash);
        expect(row.supersededTxHashes).toEqual([old.txHash]);

        nowMs += HOUR_MS;
        expect(await drain(depsWith({ handlers }))).toMatchObject({
          confirmed: 1,
        });
      });
      expect(handler).toHaveBeenCalledTimes(1);
    });

    it("never estimates a gas limit again: a stored transaction without one needs a person", async () => {
      const { handlers, handler } = countingHandlers();
      const job = await enqueue(t.db, await validJob("no-gas-limit"));
      await drain(depsWith({ clients: broadcastLost() }));
      const stored = await jobRow(job.id);
      const old = parseTransaction(stored.rawTx as Hex);
      if (old.type !== "eip1559" || !old.to) throw new Error("unexpected tx");
      // The same call and nonce, signed with a zero gas limit (read back as none).
      const raw = await privateKeyToAccount(chain.keys.relayer).signTransaction(
        {
          type: "eip1559",
          chainId: old.chainId,
          nonce: old.nonce,
          to: old.to,
          data: old.data,
          gas: 0n,
          maxFeePerGas: old.maxFeePerGas,
          maxPriorityFeePerGas: old.maxPriorityFeePerGas,
        },
      );
      expect(parseTransaction(raw).gas).toBeUndefined();
      await t.db
        .update(relayerJobs)
        .set({ rawTx: raw, txHash: keccak256(raw) })
        .where(eq(relayerJobs.id, job.id));
      const underpriced = proxied({
        sendRawTransaction: async () => {
          throw new BaseError("replacement transaction underpriced");
        },
      });
      // A gas limit is asked for over the wallet's own HTTP transport, not the
      // public client's, as `eth_fillTransaction` or `eth_estimateGas`: the
      // JSON-RPC requests are what to look at.
      const fetched = vi.spyOn(globalThis, "fetch");
      const estimates = (): number =>
        fetched.mock.calls.filter(
          ([, init]) =>
            typeof init?.body === "string" &&
            /"eth_(estimateGas|fillTransaction)"/.test(init.body),
        ).length;

      try {
        nowMs += HOUR_MS;
        expect(
          await drain(depsWith({ clients: underpriced, handlers })),
        ).toMatchObject({ needsReconcile: 1, confirmed: 0 });

        const row = await jobRow(job.id);
        expect(row.status).toBe("needs_reconcile");
        expect(row.lastError).toBe("MissingGasLimit");
        expect(row.rawTx).toBe(raw);
        expect(estimates()).toBe(0);
        expect(handler).not.toHaveBeenCalled();
        // The spy does see an estimate when one is made.
        await clients.wallets.relayer.prepareTransactionRequest({
          to: chain.deployments.roles.deployer,
          value: 1n,
        });
        expect(estimates()).toBe(1);
      } finally {
        fetched.mockRestore();
      }
    });

    it("confirms the job when it is the earlier version that gets mined", async () => {
      const before = await sentByRelayer();
      const { handlers, handler } = countingHandlers();
      const job = await enqueue(t.db, await validJob("older-version-mines"));
      await withoutAutomine(async () => {
        // The first version reaches the mempool, then the call errors.
        await drain(depsWith({ clients: broadcastThenFail() }));
        const first = await jobRow(job.id);
        let calls = 0;
        // The node then calls it underpriced, and the re-signed version never leaves.
        const flaky = proxied({
          sendRawTransaction: async () => {
            calls += 1;
            if (calls === 1) {
              throw new BaseError("replacement transaction underpriced");
            }
            throw new Error("socket hang up");
          },
        });
        nowMs += HOUR_MS;
        await drain(depsWith({ clients: flaky, handlers }));
        const resigned = await jobRow(job.id);
        expect(resigned.txHash).not.toBe(first.txHash);
        expect(resigned.supersededTxHashes).toEqual([first.txHash]);

        await rpc("evm_mine");
        nowMs += HOUR_MS;
        expect(await drain(depsWith({ handlers }))).toMatchObject({
          confirmed: 1,
        });
        const row = await jobRow(job.id);
        expect(row.status).toBe("confirmed");
        expect(row.txHash).toBe(first.txHash);
      });
      expect(handler).toHaveBeenCalledTimes(1);
      expect(await sentByRelayer()).toBe(before + 1);
    });

    it("is not signed again by a requeue when the chain shows one of its transactions", async () => {
      const before = await sentByRelayer();
      const { handlers, handler } = countingHandlers();
      const job = await enqueue(t.db, await validJob("stale-mark"));
      await drain(depsWith({ clients: broadcastThenFail() }));
      const mined = await jobRow(job.id);
      // An earlier drain marked it taken, from a node that had not caught up.
      await t.db
        .update(relayerJobs)
        .set({ status: "needs_reconcile", lastError: "NonceConsumed" })
        .where(eq(relayerJobs.id, job.id));

      const requeued = await requeueJob(t.db, job.id, {
        resign: true,
        client: clients.public,
      });

      expect(requeued).toMatchObject({
        status: "queued",
        txHash: mined.txHash,
        rawTx: mined.rawTx,
        nonce: mined.nonce,
      });
      expect(await drain(depsWith({ handlers }))).toMatchObject({
        confirmed: 1,
      });
      expect((await jobRow(job.id)).txHash).toBe(mined.txHash);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(await sentByRelayer()).toBe(before + 1);
    });
  });

  describe("shutdown", () => {
    it("stops between jobs when told to", async () => {
      const stop = new AbortController();
      const handlers = createHandlerRegistry();
      registerHandler(handlers, "record", async () => {
        stop.abort();
      });
      const jobs: JobRow[] = [];
      for (const key of ["s1", "s2", "s3"]) {
        jobs.push(await enqueue(t.db, await validJob(`stop-${key}`)));
      }

      const first = await drain(depsWith({ handlers, signal: stop.signal }));

      expect(first.confirmed).toBe(1);
      const statuses = await Promise.all(jobs.map((j) => jobRow(j.id)));
      expect(statuses.map((r) => r.status)).toEqual([
        "confirmed",
        "queued",
        "queued",
      ]);
      // Already told to stop: nothing starts.
      expect(await drain(depsWith({ signal: stop.signal }))).toMatchObject({
        confirmed: 0,
      });
      expect(await drain(depsWith())).toMatchObject({ confirmed: 2 });
    });
  });
});
