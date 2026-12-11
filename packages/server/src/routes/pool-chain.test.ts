import {
  type IcsResult,
  koperasiPoolAbi,
  koperasiPoolFactoryAbi,
  poolGovernanceAbi,
  toUnits,
} from "@lokartha/shared";
import { and, eq, like } from "drizzle-orm";
import {
  type Address,
  createWalletClient,
  defineChain,
  type Hex,
  http,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chainClients } from "../chain/clients";
import { loanIdOf } from "../chain/ids";
import { fixedClock } from "../clock";
import type { ApiConfig } from "../config";
import {
  applications,
  creditScores,
  loanInstallments,
  loanPayments,
  loans,
  relayerJobs,
} from "../db/schema";
import { drain } from "../relayer/drain";
import { createHandlerRegistry } from "../relayer/handlers";
import { enqueue } from "../relayer/jobs";
import { registerJobHandlers } from "../relayer/register";
import { commit } from "../services/commitments";
import { ensureLoan, fundLoan } from "../services/lending";
import { poolChainOf, syncPoolLoans } from "../services/pool-chain";
import {
  type SeededKoperasi,
  seedKoperasi,
  seedPool,
  type TestApp,
  testApp,
  testConfig,
} from "../test/app";
import { TEST_NOW_MS, TEST_NOW_S } from "../test/auth";
import { type TestChain, testChain } from "../test/chain";
import { type Enrolled, enroll, json, score } from "../test/lending";
import { DEV_WITNESSES } from "../test/proofs";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const INVESTOR = "did:privy:investor";
const BORROWER = "did:privy:warung";

/** `LoanStatus` of the contracts. */
const ON = { active: 6, restructured: 7, repaid: 8, writtenOff: 10 } as const;

interface TypedData {
  domain: Record<string, unknown>;
  types: Record<string, { name: string; type: string }[]>;
  primaryType: string;
  message: Record<string, unknown>;
}
interface Slot {
  key: string;
  role: string;
  signed: boolean;
  typedData: TypedData | null;
}
interface View {
  enabled: boolean;
  state: string;
  next: string | null;
  blocker: string | null;
  problem: string | null;
  canRetry: boolean;
  notes: { code: string; amount?: number }[];
  request: { id: string; kind: string; slots: Slot[] } | null;
}

interface Seeded {
  koperasi: SeededKoperasi;
  poolAddress: Address;
  governanceAddress: Address;
  keys: Record<string, Hex>;
  enrolled: Enrolled;
  loanId: string;
  chainLoanId: Hex;
}

describe("POOL_ONCHAIN off", () => {
  let t: TestApp;
  beforeAll(async () => {
    t = await testApp({ devWitnesses: DEV_WITNESSES });
  });
  afterAll(async () => {
    await t.close();
  });

  it("reports itself off, refuses every action and queues nothing", async () => {
    const koperasi = await seedKoperasi(t, "off");
    await t.call(
      koperasi.managerDid,
      "POST",
      `/koperasi/${koperasi.koperasiId}/capital/deposit`,
      { amount: 10_000_000 },
    );
    await t.call(INVESTOR, "POST", "/senior-pool/deposit", {
      amountUsdc: 5_000,
    });
    const enrolled = await enroll(t, koperasi, BORROWER, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorMonths: 3,
    });
    await score(t, enrolled);
    await t.call(
      enrolled.did,
      "GET",
      `/applications/${enrolled.applicationId}/financing`,
    );
    const [loan] = await t.db.select().from(loans);
    const base = `/loans/${loan?.id}/pool-chain`;

    const view = await t.call(koperasi.officerDid, "GET", base);
    expect(view.status).toBe(200);
    expect(await view.json()).toEqual({ enabled: false });
    const bodies = {
      prepare: {},
      signatures: { requestId: loan?.id, signatures: [] },
      retry: {},
    };
    for (const [action, body] of Object.entries(bodies)) {
      const response = await t.call(
        koperasi.officerDid,
        "POST",
        `${base}/${action}`,
        body,
      );
      expect(response.status).toBe(404);
    }
    expect(
      await t.db
        .select()
        .from(relayerJobs)
        .where(like(relayerJobs.idempotencyKey, "pool%")),
    ).toHaveLength(0);
  });
});

describe.skipIf(skip)("the koperasi loan cycle on KoperasiPool", () => {
  let chain: TestChain;
  let config: ApiConfig["chain"];
  let clients: ReturnType<typeof chainClients>;
  let t: TestApp;

  beforeAll(async () => {
    chain = await testChain();
    config = {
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
    clients = chainClients(config);
    t = await testApp({
      devWitnesses: DEV_WITNESSES,
      chain: config,
      poolOnchain: true,
    });
    await rpc("anvil_setTime", [TEST_NOW_S + 60]);
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), t.close()]);
  });
  beforeEach(async () => {
    await t.reset();
  });

  async function rpc(method: string, params: unknown[]): Promise<void> {
    const response = await fetch(chain.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await response.json()) as { error?: unknown };
    if (body.error) throw new Error(`${method} failed`);
  }

  async function passDays(days: number): Promise<void> {
    await rpc("evm_increaseTime", [days * 86_400]);
    await rpc("evm_mine", []);
  }

  const poolChain = () => {
    const value = poolChainOf({
      ...testConfig,
      chain: config,
      poolOnchain: true,
    });
    if (!value) throw new Error("pool chain off");
    return value;
  };

  /** One relayer pass, as `relayOnce` does it. */
  async function relay() {
    await syncPoolLoans(t.db, poolChain());
    const handlers = createHandlerRegistry();
    registerJobHandlers(handlers, config.deployments);
    return drain({
      db: t.db,
      clients,
      clock: fixedClock(TEST_NOW_MS),
      handlers,
      receiptPollMs: 50,
    });
  }
  async function relayClean(): Promise<void> {
    expect(await relay()).toMatchObject({
      reverted: 0,
      failed: 0,
      retried: 0,
      needsReconcile: 0,
    });
  }

  /** A koperasi with a real pool and one funded grade A loan whose application is on chain. */
  async function seed(
    slug: string,
    options: { capital?: number; principal?: number } = {},
  ): Promise<Seeded> {
    const koperasi = await seedKoperasi(t, slug);
    const pool = await seedPool(t, koperasi.koperasiId, chain);
    const capital = await t.call(
      koperasi.managerDid,
      "POST",
      `/koperasi/${koperasi.koperasiId}/capital/deposit`,
      { amount: options.capital ?? 10_000_000 },
    );
    expect(capital.status).toBe(200);
    await t.call(INVESTOR, "POST", "/senior-pool/deposit", {
      amountUsdc: 5_000,
    });
    const enrolled = await enroll(t, koperasi, BORROWER, "warung_qris_lancar", {
      amount: 2_000_000,
      tenorMonths: 3,
    });
    // The application's `submit`, as POST /applications queues it.
    const chainLoanId = loanIdOf(enrolled.applicationRef);
    await t.db.transaction(async (tx) => {
      await enqueue(tx, {
        kind: "submit",
        idempotencyKey: `submit:${enrolled.applicationId}`,
        sender: "relayer",
        address: pool.poolAddress,
        abi: "koperasiPool",
        functionName: "submit",
        args: [
          chainLoanId,
          await commit(
            tx,
            testConfig,
            enrolled.applicationId,
            "application",
            1,
          ),
          await commit(tx, testConfig, enrolled.applicationId, "consent", 2),
        ],
        applicationId: enrolled.applicationId,
        koperasiId: koperasi.koperasiId,
      });
    });
    expect((await score(t, enrolled)).grade).toBe("A");
    const [application] = await t.db
      .select()
      .from(applications)
      .where(eq(applications.id, enrolled.applicationId));
    const [scored] = await t.db
      .select()
      .from(creditScores)
      .where(eq(creditScores.applicationId, enrolled.applicationId));
    if (!application || !scored) throw new Error("no application or score");
    const loan = await ensureLoan(
      t.db,
      application,
      scored.result as IcsResult,
      await t.userId(enrolled.did),
    );
    if (!loan) throw new Error("no loan");
    const principal = options.principal;
    if (principal) {
      // The personas' credit lines stay under the single-approval limit.
      await t.admin
        .update(loans)
        .set({
          principal,
          creditLine: principal,
          juniorAmount: principal / 5,
          seniorAmount: (principal / 5) * 4,
          seniorOwed: (principal / 5) * 4,
        })
        .where(eq(loans.id, loan.id));
    }
    expect(await fundLoan(t.db, loan.id, TEST_NOW_MS, null)).toEqual({
      funded: true,
    });
    await relayClean();
    return {
      koperasi,
      poolAddress: pool.poolAddress,
      governanceAddress: pool.governanceAddress,
      keys: pool.signerKeys ?? {},
      enrolled,
      loanId: loan.id,
      chainLoanId,
    };
  }

  const base = (s: Seeded) => `/loans/${s.loanId}/pool-chain`;

  async function viewAs(s: Seeded, did: string): Promise<View> {
    const response = await t.call(did, "GET", base(s));
    expect(response.status).toBe(200);
    return (await response.json()) as View;
  }
  const view = (s: Seeded) => viewAs(s, s.koperasi.officerDid);

  const prepare = (s: Seeded) =>
    t.call(s.koperasi.officerDid, "POST", `${base(s)}/prepare`, {});

  /** Signs every open slot of `did`'s seat with a wallet, as the page does. */
  async function sign(s: Seeded, did: string, key = s.keys[did]) {
    const current = await viewAs(s, did);
    const account = privateKeyToAccount(key as Hex);
    const signatures = [];
    for (const slot of current.request?.slots ?? []) {
      if (!slot.typedData) continue;
      const { EIP712Domain: _, ...types } = slot.typedData.types;
      signatures.push({
        slot: slot.key,
        signature: await account.signTypedData({
          domain: slot.typedData.domain,
          types,
          primaryType: slot.typedData.primaryType,
          message: slot.typedData.message,
        }),
      });
    }
    return t.call(did, "POST", `${base(s)}/signatures`, {
      requestId: current.request?.id,
      signatures,
    });
  }

  const onChain = (s: Seeded) =>
    clients.public.readContract({
      address: s.poolAddress,
      abi: koperasiPoolAbi,
      functionName: "getLoan",
      args: [s.chainLoanId],
    });

  async function approveAndDisburse(s: Seeded): Promise<void> {
    expect((await prepare(s)).status).toBe(201);
    expect((await sign(s, s.koperasi.officerDid)).status).toBe(200);
    await relayClean();
  }

  const pay = (s: Seeded, amount: number) =>
    t.call(s.enrolled.did, "POST", `/loans/${s.loanId}/payments`, { amount });

  const poolJobs = () =>
    t.db
      .select()
      .from(relayerJobs)
      .where(like(relayerJobs.idempotencyKey, "pool%"));

  const loanOf = async (s: Seeded) =>
    (await t.db.select().from(loans).where(eq(loans.id, s.loanId)))[0];

  it("creates koperasi pools with the application's own rates", async () => {
    const koperasi = await seedKoperasi(t, "rates");
    const pool = await seedPool(t, koperasi.koperasiId, chain);
    const params = await clients.public.readContract({
      address: pool.governanceAddress,
      abi: poolGovernanceAbi,
      functionName: "getParams",
    });
    expect(params.aprBps).toEqual([900, 1050, 1200]);
  });

  it("takes a loan from the officer's signature to disbursed, repaid and closed", async () => {
    const s = await seed("cycle");
    expect(await view(s)).toMatchObject({
      enabled: true,
      state: "needs_signature",
      next: "approve",
    });
    expect(await poolJobs()).toHaveLength(0);

    expect((await prepare(s)).status).toBe(201);
    const open = await view(s);
    expect(open.request?.slots.map((slot) => slot.key)).toEqual([
      "start_review",
      "approve_officer",
    ]);
    // Only the signer whose seat it is gets something to sign.
    expect(
      (await viewAs(s, s.koperasi.supervisorDid)).request?.slots.every(
        (slot) => slot.typedData === null,
      ),
    ).toBe(true);
    // Preparing again hands out the same request.
    expect((await prepare(s)).status).toBe(201);
    expect((await view(s)).request?.id).toBe(open.request?.id);

    expect((await sign(s, s.koperasi.officerDid)).status).toBe(200);
    expect((await view(s)).state).toBe("processing");
    await relayClean();

    const active = await onChain(s);
    expect(active.status).toBe(ON.active);
    expect(active.principal).toBe(toUnits(2_000_000));
    expect(active.aprBps).toBe(900);
    expect(active.termMonths).toBe(3);
    expect(await view(s)).toMatchObject({
      state: "active",
      next: null,
      problem: null,
    });

    expect((await pay(s, 500_000)).status).toBe(201);
    await relayClean();
    expect((await onChain(s)).paid).toBe(toUnits(500_000));
    const jobs = await poolJobs();
    await relayClean();
    expect(await poolJobs()).toHaveLength(jobs.length);

    await t.call(s.enrolled.did, "POST", "/neobank/topup", {
      amount: 100_000,
    });
    expect((await pay(s, 5_000_000)).status).toBe(201);
    await relayClean();
    expect((await loanOf(s))?.status).toBe("repaid");
    expect((await onChain(s)).status).toBe(ON.repaid);
    expect(await view(s)).toMatchObject({ state: "repaid", problem: null });
  });

  it("refuses a signature that is not the officer's wallet", async () => {
    const s = await seed("forged");
    expect((await prepare(s)).status).toBe(201);
    const forged = await sign(
      s,
      s.koperasi.officerDid,
      s.keys[s.koperasi.managerDid],
    );
    expect(forged.status).toBe(422);
    expect(await forged.json()).toEqual({ error: "APPROVAL_SIGNER_MISMATCH" });
    expect(await poolJobs()).toHaveLength(0);
    // A borrower cannot see anything here.
    expect((await t.call(s.enrolled.did, "GET", base(s))).status).toBe(404);
  });

  it("needs a manager too above the single-approval limit", async () => {
    const s = await seed("large", {
      capital: 60_000_000,
      principal: 12_000_000,
    });
    expect((await prepare(s)).status).toBe(201);
    expect((await view(s)).request?.slots.map((slot) => slot.key)).toEqual([
      "start_review",
      "approve_officer",
      "approve_manager",
    ]);
    expect((await sign(s, s.koperasi.officerDid)).status).toBe(200);
    expect(await poolJobs()).toHaveLength(0);
    expect((await view(s)).state).toBe("collecting");
    expect((await sign(s, s.koperasi.managerDid)).status).toBe(200);
    await relayClean();
    const loan = await onChain(s);
    expect(loan.status).toBe(ON.active);
    expect(loan.principal).toBe(toUnits(12_000_000));
  });

  it("will not ask for signatures the pool would reject for concentration", async () => {
    const s = await seed("thin", { capital: 400_000 });
    const refused = await prepare(s);
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "CHAIN_POOL_CONCENTRATION" });
    await t.call(
      s.koperasi.managerDid,
      "POST",
      `/koperasi/${s.koperasi.koperasiId}/capital/deposit`,
      { amount: 10_000_000 },
    );
    await approveAndDisburse(s);
    expect((await onChain(s)).status).toBe(ON.active);
  });

  it("leaves the books alone when the chain refuses, shows why and retries", async () => {
    const s = await seed("paused");
    expect((await prepare(s)).status).toBe(201);
    const wallet = createWalletClient({
      account: privateKeyToAccount(chain.keys.admin),
      chain: defineChain({
        id: config.chainId,
        name: "test",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [chain.rpcUrl] } },
      }),
      transport: http(chain.rpcUrl),
    });
    const toggle = async (functionName: "pauseAll" | "unpauseAll") => {
      const hash = await wallet.writeContract({
        address: config.deployments.factory,
        abi: koperasiPoolFactoryAbi,
        functionName,
      });
      await clients.public.waitForTransactionReceipt({
        hash,
        pollingInterval: 50,
      });
    };
    await toggle("pauseAll");
    expect((await sign(s, s.koperasi.officerDid)).status).toBe(200);
    const before = await loanOf(s);
    expect(await relay()).toMatchObject({ reverted: 1 });
    await toggle("unpauseAll");

    expect(await view(s)).toMatchObject({
      state: "error",
      problem: "Paused",
      canRetry: true,
    });
    expect(await loanOf(s)).toEqual(before);
    const retried = await t.call(
      s.koperasi.officerDid,
      "POST",
      `${base(s)}/retry`,
      {},
    );
    expect(retried.status).toBe(200);
    expect(await view(s)).toMatchObject({
      state: "needs_signature",
      next: "approve",
      problem: null,
    });
    await approveAndDisburse(s);
    expect((await onChain(s)).status).toBe(ON.active);
  });

  it("requeues a reverted repayment once, never booking it twice", async () => {
    const s = await seed("repay-retry");
    await approveAndDisburse(s);
    expect((await pay(s, 300_000)).status).toBe(201);
    const [payment] = await t.db
      .select()
      .from(loanPayments)
      .where(eq(loanPayments.loanId, s.loanId));
    await syncPoolLoans(t.db, poolChain());
    // As the drain leaves a call the contract refused.
    await t.db
      .update(relayerJobs)
      .set({ status: "reverted", lastError: "Refused" })
      .where(
        like(
          relayerJobs.idempotencyKey,
          `pool:${s.loanId}:pay:${payment?.id}%`,
        ),
      );
    await relayClean();
    expect((await onChain(s)).paid).toBe(0n);
    expect(await view(s)).toMatchObject({ state: "error", canRetry: true });

    await t.call(s.koperasi.officerDid, "POST", `${base(s)}/retry`, {});
    await relayClean();
    await relayClean();
    expect((await onChain(s)).paid).toBe(toUnits(300_000));
    expect((await view(s)).state).toBe("active");
  });

  // Moves the chain's clock months ahead: keep it last.
  it("mirrors a reschedule and then a default with the officer's signatures", async () => {
    const s = await seed("late");
    await approveAndDisburse(s);
    const shift = (days: number) =>
      t.call(s.koperasi.officerDid, "POST", `/demo/loans/${s.loanId}/shift`, {
        days,
      });
    // The first installment fell due on day 30: 40 days late on day 70.
    expect((await shift(70)).status).toBe(200);
    const rescheduled = await t.call(
      s.koperasi.officerDid,
      "POST",
      `/loans/${s.loanId}/actions`,
      { kind: "reschedule", note: "usaha sepi", termMonths: 6 },
    );
    expect(rescheduled.status).toBe(201);
    expect(await view(s)).toMatchObject({
      state: "needs_signature",
      next: "restructure",
    });
    // The chain counts its own days: it is not late yet.
    const early = await prepare(s);
    expect(early.status).toBe(409);
    expect(await early.json()).toEqual({ error: "CHAIN_NOT_LATE" });

    await passDays(40);
    expect((await prepare(s)).status).toBe(201);
    expect((await sign(s, s.koperasi.officerDid)).status).toBe(200);
    await relayClean();
    const restructured = await onChain(s);
    expect(restructured.status).toBe(ON.restructured);
    expect(restructured.scheduleMonths).toBe(6);
    expect(await view(s)).toMatchObject({ state: "active", next: null });

    // The new plan's first installment fell due 30 days after it began: 95 days late.
    expect((await shift(100)).status).toBe(200);
    expect((await shift(25)).status).toBe(200);
    const defaulted = await t.call(
      s.koperasi.managerDid,
      "POST",
      `/loans/${s.loanId}/actions`,
      { kind: "default", note: "tidak tertagih" },
    );
    expect(defaulted.status).toBe(201);
    await passDays(125);
    expect(await view(s)).toMatchObject({ next: "default" });
    expect(
      await t.db
        .select()
        .from(loanInstallments)
        .where(
          and(
            eq(loanInstallments.loanId, s.loanId),
            eq(loanInstallments.status, "due"),
          ),
        ),
    ).toHaveLength(0);
    expect((await prepare(s)).status).toBe(201);
    expect((await view(s)).request?.slots.map((slot) => slot.key)).toEqual([
      "mark_default",
      "write_down",
    ]);
    expect((await sign(s, s.koperasi.officerDid)).status).toBe(200);
    await relayClean();
    const written = await onChain(s);
    expect(written.status).toBe(ON.writtenOff);
    expect(written.writtenDown).toBe(toUnits(2_000_000));
    expect(await view(s)).toMatchObject({ state: "written_off", next: null });
  });
});
