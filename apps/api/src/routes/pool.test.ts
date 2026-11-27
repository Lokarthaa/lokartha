import {
  fromUnits,
  JobQueuedWhenSigned,
  koperasiPoolAbi,
  PoolRead,
  poolGovernanceAbi,
  toUnits,
} from "@lokartha/shared";
import {
  type Address,
  createWalletClient,
  defineChain,
  type Hex,
  http,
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
} from "vitest";
import { ADMIN_DID, seedKoperasi } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  createLoanFlow,
  json,
  type LoanFlow,
  type PoolSetup,
  type PreparedBody,
} from "../test/loan-flow";
import { poolPauser } from "../test/pool-pause";
import { signRaw } from "../test/withdrawal-signing";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

const CASH = 100_000_000;
const WITHDRAWAL = 4_000_000;

describe.skipIf(skip)("GET /koperasi/:id/pool", { timeout: 120_000 }, () => {
  let chain: TestChain;
  let flow: LoanFlow;
  let counter = 0;

  beforeAll(async () => {
    chain = await testChain();
    flow = await createLoanFlow(chain);
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), flow.t.close()]);
  });
  // Pauses and proposals live on the chain: each test gets it as it was.
  let snapshot: unknown;
  const chainRpc = (method: string, params: unknown[]): Promise<unknown> =>
    (
      flow.clients.public.request as unknown as (args: {
        method: string;
        params: unknown[];
      }) => Promise<unknown>
    )({ method, params });
  beforeEach(async () => {
    snapshot = await chainRpc("evm_snapshot", []);
    await flow.t.reset();
  });
  afterEach(async () => {
    await chainRpc("evm_revert", [snapshot]);
  });

  const path = (s: { koperasiId: string }): string =>
    `/koperasi/${s.koperasiId}/pool`;
  const read = (did: string | null, s: { koperasiId: string }) =>
    flow.t.call(did, "GET", path(s));

  async function funded(): Promise<PoolSetup> {
    const setup = await flow.provision(`pr-${++counter}`);
    await flow.deposit(setup, CASH, `pr-cash-${counter}`);
    return setup;
  }

  const sendAsAdmin = async (to: Address, data: Hex): Promise<Hex> => {
    const wallet = createWalletClient({
      account: privateKeyToAccount(chain.keys.admin),
      chain: defineChain({
        id: chain.deployments.chainId,
        name: "test",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [chain.rpcUrl] } },
      }),
      transport: http(chain.rpcUrl),
    });
    const hash = await wallet.sendTransaction({ to, data });
    await flow.clients.public.waitForTransactionReceipt({ hash });
    return hash;
  };

  /** The manager and the supervisor request a withdrawal and the relayer sends it: it waits in the pool. */
  async function pendingWithdrawal(s: PoolSetup, amount: number) {
    const created = await flow.t.call(
      s.managerDid,
      "POST",
      `/koperasi/${s.koperasiId}/withdrawals`,
      { amount },
    );
    expect(created.status).toBe(201);
    const { id } = await json<{ id: string }>(created);
    for (const [did, key] of [
      [s.managerDid, s.managerKey],
      [s.supervisorDid, s.supervisorKey],
    ] as const) {
      const base = `/koperasi/${s.koperasiId}/withdrawals/${id}`;
      const prepared = await flow.t.call(did, "POST", `${base}/prepare`);
      expect(prepared.status).toBe(200);
      const body = await json<PreparedBody>(prepared);
      const signed = await flow.t.call(did, "POST", `${base}/sign`, {
        nonce: body.nonce,
        signature: await signRaw(key, body),
      });
      expect(signed.status).toBe(202);
      JobQueuedWhenSigned.parse(await signed.json());
    }
    await flow.drainAll();
  }

  it("reads the pool as the chain holds it, in Rupiah", async () => {
    const s = await funded();
    const response = await read(s.officerDid, s);
    expect(response.status).toBe(200);
    const pool = PoolRead.parse(await response.json());

    const params = await flow.clients.public.readContract({
      address: s.governance,
      abi: poolGovernanceAbi,
      functionName: "getParams",
    });
    const offRamp = await flow.clients.public.readContract({
      address: s.governance,
      abi: poolGovernanceAbi,
      functionName: "offRamp",
    });
    expect(pool).toEqual({
      poolAddress: s.pool,
      paused: false,
      globalPaused: false,
      params: {
        aprBps: [...params.aprBps],
        maxLoanBps: params.maxLoanBps,
        singleApprovalLimit: fromUnits(params.singleApprovalLimit),
        maxOverrideBps: params.maxOverrideBps,
        withdrawDelaySeconds: params.withdrawDelay,
        serviceFeeBps: params.serviceFeeBps,
      },
      offRamp,
      idleCash: CASH,
      idleCashUnits: toUnits(CASH).toString(),
      pendingWithdrawals: 0,
      outstandingPrincipal: 0,
      outstandingPrincipalUnits: "0",
      recoveredAt: null,
      pendingRecovery: null,
    });
    // The manager and the supervisor read it too.
    for (const did of [s.managerDid, s.supervisorDid]) {
      expect((await read(did, s)).status).toBe(200);
    }
  });

  it("shows what a loan and a withdrawal hold, from the chain", async () => {
    const { applied, principal } = await flow.activeLoan("pr-loan");
    await pendingWithdrawal(applied, WITHDRAWAL);
    const pool = PoolRead.parse(
      await (await read(applied.officerDid, applied)).json(),
    );
    const onChain = async (
      functionName: "idleCash" | "outstandingPrincipal" | "pendingWithdrawals",
    ): Promise<bigint> =>
      flow.clients.public.readContract({
        address: applied.pool,
        abi: koperasiPoolAbi,
        functionName,
      });
    expect(pool.outstandingPrincipal).toBe(principal);
    expect(pool.outstandingPrincipalUnits).toBe(
      (await onChain("outstandingPrincipal")).toString(),
    );
    expect(pool.pendingWithdrawals).toBe(WITHDRAWAL);
    expect(pool.idleCashUnits).toBe((await onChain("idleCash")).toString());
    expect(pool.idleCash).toBe(Number((await onChain("idleCash")) / 100n));
    expect(await onChain("pendingWithdrawals")).toBe(toUnits(WITHDRAWAL));
  });

  it("tells a pool's own pause from the global one", async () => {
    const s = await funded();
    const pauser = poolPauser(chain, flow.clients.public);
    await pauser.pause(s.pool);
    expect(
      PoolRead.parse(await (await read(s.officerDid, s)).json()),
    ).toMatchObject({ paused: true, globalPaused: false });
    await pauser.unpause(s.pool);
    expect(
      PoolRead.parse(await (await read(s.officerDid, s)).json()),
    ).toMatchObject({ paused: false, globalPaused: false });
    // The global pause shows apart from the pool's own: paused is the effective flag.
    const prepared = await flow.t.call(
      ADMIN_DID,
      "POST",
      "/admin/pause-all/transaction",
      {},
    );
    expect(prepared.status).toBe(200);
    const tx = await json<{ to: Address; data: Hex }>(prepared);
    await sendAsAdmin(tx.to, tx.data);
    expect(
      PoolRead.parse(await (await read(s.officerDid, s)).json()),
    ).toMatchObject({ paused: true, globalPaused: true });
  });

  it("shows a recovery the governance holds, and the time of one that ran", async () => {
    const s = await funded();
    const ids = await Promise.all(
      [s.officerDid, s.managerDid, s.supervisorDid].map((did) =>
        flow.t.userId(did),
      ),
    );
    const prepared = await flow.t.call(
      ADMIN_DID,
      "POST",
      `/admin/koperasi/${s.koperasiId}/recovery/transaction`,
      { officers: [ids[0]], managers: [ids[1]], supervisors: [ids[2]] },
    );
    expect(prepared.status).toBe(200);
    const tx = await json<{ to: Address; data: Hex }>(prepared);
    const hash = await sendAsAdmin(tx.to, tx.data);
    const confirmed = await flow.t.call(
      ADMIN_DID,
      "POST",
      `/admin/koperasi/${s.koperasiId}/recovery`,
      { txHash: hash },
    );
    expect(confirmed.status).toBe(200);
    const { recovery } = await json<{
      recovery: { id: string; executableAt: string };
    }>(confirmed);
    const pool = PoolRead.parse(await (await read(s.officerDid, s)).json());
    expect(pool.pendingRecovery).toEqual({
      recoveryId: expect.stringMatching(/^0x[0-9a-f]{64}$/),
      executableAt: recovery.executableAt,
    });
    expect(pool.recoveredAt).toBeNull();
  });

  it("answers 409 POOL_NOT_READY for a koperasi without a pool", async () => {
    const k = await seedKoperasi(flow.t, "pr-nopool");
    const response = await read(k.officerDid, k);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "POOL_NOT_READY" });
  });

  it("answers 404 to anyone who is not staff of the koperasi, and 401 to no one", async () => {
    const s = await funded();
    const other = await flow.provision(`pr-other-${++counter}`);
    for (const did of [other.officerDid, other.managerDid, ADMIN_DID]) {
      const response = await read(did, s);
      expect(response.status, did).toBe(404);
      expect(await response.json()).toEqual({ error: "NOT_FOUND" });
    }
    expect((await read(null, s)).status).toBe(401);
    expect(
      (await flow.t.call(s.officerDid, "GET", "/koperasi/nope/pool")).status,
    ).toBe(404);
  });
});
