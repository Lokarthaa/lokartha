import {
  JobQueued,
  JobQueuedWhenSigned,
  PreparedApproval,
  poolGovernanceAbi,
  RecoveryRead,
  RecoveryTransaction,
} from "@lokartha/shared";
import { and, eq } from "drizzle-orm";
import {
  type Address,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  getAddress,
  type Hex,
  http,
  keccak256,
  stringToBytes,
  zeroHash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import {
  auditLog,
  koperasiMembers,
  notificationsOutbox,
  poolChanges,
  poolRecoveries,
  poolSignedApprovals,
  relayerJobs,
  users,
  withdrawals,
} from "../db/schema";
import { enqueue } from "../relayer/jobs";
import { sweepDeadlines } from "../services/deadline-sweeper";
import { signRecoveryCancel } from "../services/pool-recovery";
import { settleStuckRecovery } from "../services/recovery-sweep";
import { ADMIN_DID, bindTestWallet } from "../test/app";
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
const AMOUNT = 5_000_000;

type Role = "officer" | "manager" | "supervisor";

interface Member {
  did: string;
  key: Hex;
  userId: string;
  address: Address;
}

interface Tx {
  to: Address;
  data: Hex;
  chainId: number;
  summary: string;
}

interface Group {
  officers: string[];
  managers: string[];
  supervisors: string[];
}

describe.skipIf(skip)("emergency pool recovery", () => {
  let chain: TestChain;
  let flow: LoanFlow;
  let counter = 0;

  beforeAll(async () => {
    chain = await testChain();
    flow = await createLoanFlow(chain, { allowSimClock: true });
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), flow.t.close()]);
  });
  // The days these tests advance move the chain's clock too: each test gets
  // the chain as it was.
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

  // The deployer holds ADMIN: it stands for the Lokartha admin's own wallet.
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

  const walletOf = async (did: string): Promise<Address> => {
    const [user] = await flow.t.db
      .select({ wallet: users.walletAddress })
      .from(users)
      .where(eq(users.privyDid, did));
    return getAddress(user?.wallet ?? "");
  };

  async function funded(): Promise<PoolSetup> {
    const setup = await flow.provision(`rc-${++counter}`);
    await flow.deposit(setup, CASH, `rc-cash-${counter}`);
    return setup;
  }

  const path = (s: PoolSetup, rest = ""): string =>
    `/koperasi/${s.koperasiId}/recovery${rest}`;
  const adminPath = (s: PoolSetup, rest = ""): string =>
    `/admin/koperasi/${s.koperasiId}/recovery${rest}`;

  /** An active member of the koperasi with `role` in the database and a bound wallet, who is no signer on chain. */
  async function newMember(
    s: PoolSetup,
    role: Role,
    withWallet = true,
  ): Promise<Member> {
    const did = `did:privy:rc-${role}-${++counter}`;
    const key = generatePrivateKey();
    if (withWallet) await bindTestWallet(flow.t, did, key);
    else await flow.t.call(did, "GET", "/me");
    const userId = await flow.t.userId(did);
    await flow.t.admin.insert(koperasiMembers).values({
      userId,
      koperasiId: s.koperasiId,
      role: `koperasi_${role}`,
      status: "active",
    });
    return { did, key, userId, address: privateKeyToAccount(key).address };
  }

  /** The signers the koperasi has now, by user. */
  async function current(s: PoolSetup): Promise<Group> {
    return {
      officers: [await flow.t.userId(s.officerDid)],
      managers: [await flow.t.userId(s.managerDid)],
      supervisors: [await flow.t.userId(s.supervisorDid)],
    };
  }
  /** The same signers, with `manager` in place of the manager. */
  async function withManager(s: PoolSetup, manager: Member): Promise<Group> {
    return { ...(await current(s)), managers: [manager.userId] };
  }

  const prepare = (s: PoolSetup, body: unknown, did: string = ADMIN_DID) =>
    flow.t.call(did, "POST", adminPath(s, "/transaction"), body);
  const confirm = (s: PoolSetup, txHash: string, did: string = ADMIN_DID) =>
    flow.t.call(did, "POST", adminPath(s), { txHash });
  async function prepared(s: PoolSetup, group: Group): Promise<Tx> {
    const response = await prepare(s, group);
    expect(response.status, JSON.stringify(group)).toBe(200);
    RecoveryTransaction.parse(await response.clone().json());
    return json<Tx>(response);
  }
  /** The admin's wallet sends what was prepared. */
  const sent = (tx: Tx): Promise<Hex> => sendAsAdmin(tx.to, tx.data);

  async function row(s: PoolSetup) {
    const [found] = await flow.t.db
      .select()
      .from(poolRecoveries)
      .where(eq(poolRecoveries.koperasiId, s.koperasiId));
    if (!found) throw new Error("no recovery");
    return found;
  }
  const statusOf = async (s: PoolSetup): Promise<string> =>
    (await row(s)).status;

  /** Prepared, sent by the admin and confirmed: waiting in the governance. */
  async function proposed(s: PoolSetup, group: Group): Promise<Hex> {
    const tx = await prepared(s, group);
    const hash = await sent(tx);
    const response = await confirm(s, hash);
    expect(response.status).toBe(200);
    expect(await statusOf(s)).toBe("pending");
    return hash;
  }

  const sweep = () =>
    sweepDeadlines({
      db: flow.t.db,
      client: flow.clients.public,
      clock: flow.t.clock,
    });
  /** The delay passes, the sweeper queues the execution and the relayer sends it. */
  async function executed(s: PoolSetup): Promise<void> {
    await flow.advanceDays(7);
    expect(await sweep()).toMatchObject({ recovery_executions: 1 });
    await flow.drainAll();
    expect(await statusOf(s)).toBe("executed");
  }

  async function approve(
    did: string,
    key: Hex,
    base: string,
  ): Promise<Response> {
    const response = await flow.t.call(did, "POST", `${base}/prepare`);
    if (response.status !== 200) return response;
    PreparedApproval.parse(await response.clone().json());
    const body = await json<PreparedBody>(response);
    const signed = await flow.t.call(did, "POST", `${base}/sign`, {
      nonce: body.nonce,
      signature: await signRaw(key, body),
    });
    if (signed.status === 202) {
      (base.endsWith("/cancel") ? JobQueued : JobQueuedWhenSigned).parse(
        await signed.clone().json(),
      );
    }
    return signed;
  }
  const cancel = (
    s: PoolSetup,
    who: "officer" | "manager" | "supervisor" = "manager",
  ) => approve(s[`${who}Did`], s[`${who}Key`], path(s, "/cancel"));

  const roleOf = (s: PoolSetup, account: Address) =>
    flow.clients.public
      .readContract({
        address: s.governance,
        abi: poolGovernanceAbi,
        functionName: "roleOf",
        args: [account],
      })
      .then(Number);
  const pendingOnChain = async (s: PoolSetup): Promise<Hex> =>
    (
      await flow.clients.public.readContract({
        address: s.governance,
        abi: poolGovernanceAbi,
        functionName: "pendingRecovery",
      })
    )[0];
  const addressOf = (key: Hex): Address => privateKeyToAccount(key).address;
  const walletFor = (key: Hex) =>
    createWalletClient({
      account: privateKeyToAccount(key),
      chain: defineChain({
        id: chain.deployments.chainId,
        name: "test",
        nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
        rpcUrls: { default: { http: [chain.rpcUrl] } },
      }),
      transport: http(chain.rpcUrl),
    });
  /** The relayer's wallet calls `executeRecovery` itself, outside the API. */
  async function relayerExecutes(s: PoolSetup): Promise<void> {
    const hash = await walletFor(chain.keys.relayer).writeContract({
      address: s.governance,
      abi: poolGovernanceAbi,
      functionName: "executeRecovery",
    });
    await flow.clients.public.waitForTransactionReceipt({ hash });
  }
  /** A manager signs the cancellation and anyone sends it to the governance directly, so the API never sees it. */
  async function cancelDirectly(s: PoolSetup): Promise<void> {
    const prepared = await flow.t.call(
      s.managerDid,
      "POST",
      path(s, "/cancel/prepare"),
    );
    expect(prepared.status).toBe(200);
    const body = await json<PreparedBody>(prepared);
    const hash = await walletFor(chain.keys.admin).writeContract({
      address: s.governance,
      abi: poolGovernanceAbi,
      functionName: "cancelRecovery",
      args: [
        {
          signer: addressOf(s.managerKey),
          nonce: BigInt(body.nonce),
          deadline: BigInt(body.typedData.message.deadline),
          signature: await signRaw(s.managerKey, body),
        },
      ],
    });
    await flow.clients.public.waitForTransactionReceipt({ hash });
  }

  async function noticesOf(s: PoolSetup, kind: string) {
    return flow.t.db
      .select()
      .from(notificationsOutbox)
      .where(
        and(
          eq(notificationsOutbox.koperasiId, s.koperasiId),
          eq(notificationsOutbox.kind, kind),
        ),
      );
  }
  const recipients = async (s: PoolSetup, kind: string): Promise<string[]> =>
    (await noticesOf(s, kind)).map((n) => n.recipientUserId).sort();

  const changeBase = (s: PoolSetup): string =>
    `/koperasi/${s.koperasiId}/changes`;
  async function createdChange(
    s: PoolSetup,
    body: unknown,
    did = s.managerDid,
  ): Promise<string> {
    const response = await flow.t.call(did, "POST", changeBase(s), body);
    expect(response.status, JSON.stringify(body)).toBe(201);
    return (await json<{ id: string }>(response)).id;
  }
  const changeStatus = async (id: string): Promise<string | undefined> =>
    (
      await flow.t.db
        .select({ status: poolChanges.status })
        .from(poolChanges)
        .where(eq(poolChanges.id, id))
    )[0]?.status;
  const OFF_RAMP = privateKeyToAccount(generatePrivateKey()).address;
  const PARAMS = {
    aprBps: [0, 1, 3600],
    maxLoanBps: 10_000,
    singleApprovalLimit: 7_500_000,
    maxOverrideBps: 10_000,
    withdrawDelay: 300,
    serviceFeeBps: 0,
  };
  /** A change signed by the manager and the supervisor and sent: it waits in the governance. */
  async function pendingChange(s: PoolSetup, body: unknown): Promise<string> {
    const id = await createdChange(s, body);
    for (const who of ["manager", "supervisor"] as const) {
      const done = await approve(
        s[`${who}Did`],
        s[`${who}Key`],
        `${changeBase(s)}/${id}`,
      );
      expect(done.status).toBe(202);
    }
    await flow.drainAll();
    expect(await changeStatus(id)).toBe("pending");
    return id;
  }
  async function newWithdrawal(s: PoolSetup): Promise<string> {
    const asked = await flow.t.call(
      s.managerDid,
      "POST",
      `/koperasi/${s.koperasiId}/withdrawals`,
      { amount: AMOUNT },
    );
    expect(asked.status).toBe(201);
    return (await json<{ id: string }>(asked)).id;
  }
  const withdrawalStatus = async (id: string): Promise<string | undefined> =>
    (
      await flow.t.db
        .select({ status: withdrawals.status })
        .from(withdrawals)
        .where(eq(withdrawals.id, id))
    )[0]?.status;

  /** A recovery the governance really holds and the API recorded; made due (7 days on) unless `due` is false. */
  async function held(s: PoolSetup, due = true) {
    const manager = await newMember(s, "manager");
    await proposed(s, await withManager(s, manager));
    if (due) await flow.advanceDays(7);
    return row(s);
  }
  /** Puts the recovery in `status`, waiting on `job` for its call, as the sweeper or a signature would have. */
  async function waitingOn(
    stored: { id: string },
    status: "executing" | "cancelling",
    jobId: string,
  ) {
    await flow.t.admin
      .update(poolRecoveries)
      .set({
        status,
        statusBeforeCancel: status === "cancelling" ? "pending" : null,
        ...(status === "executing"
          ? { executeJobId: jobId }
          : { cancelJobId: jobId }),
      })
      .where(eq(poolRecoveries.id, stored.id));
  }
  const reload = async (id: string) => {
    const [found] = await flow.t.db
      .select()
      .from(poolRecoveries)
      .where(eq(poolRecoveries.id, id));
    if (!found) throw new Error("no recovery");
    return found;
  };

  describe("preparing the transaction", () => {
    it("builds the governance call from the users, stores it, and audits it", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      const group = await withManager(s, manager);
      const response = await prepare(s, group);
      expect(response.status).toBe(200);
      const tx = await json<Tx>(response);
      expect(tx.to).toBe(s.governance);
      expect(tx.chainId).toBe(chain.deployments.chainId);
      expect(tx.summary).toMatch(/pengurus/);
      expect(tx.data).toBe(
        encodeFunctionData({
          abi: poolGovernanceAbi,
          functionName: "proposeRecovery",
          args: [
            {
              officers: [await walletOf(s.officerDid)],
              managers: [manager.address],
              supervisors: [await walletOf(s.supervisorDid)],
            },
          ],
        }),
      );
      expect(await row(s)).toMatchObject({
        status: "proposed",
        newSigners: group,
        calldataHash: keccak256(tx.data),
        recoveryId: null,
        txHash: null,
        proposedBy: await flow.t.userId(ADMIN_DID),
      });
      const audited = await flow.t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "recovery.transaction_prepared"));
      expect(audited).toHaveLength(1);
    });

    it("answers a stranger and a non-admin with 404", async () => {
      const s = await funded();
      const group = await current(s);
      for (const did of [s.managerDid, s.supervisorDid, "did:privy:stranger"]) {
        expect((await prepare(s, group, did)).status, did).toBe(404);
        expect((await confirm(s, zeroHash, did)).status, did).toBe(404);
      }
      expect(
        (
          await flow.t.call(
            ADMIN_DID,
            "POST",
            `/admin/koperasi/${crypto.randomUUID()}/recovery/transaction`,
            group,
          )
        ).status,
      ).toBe(404);
      expect(await flow.t.db.select().from(poolRecoveries)).toHaveLength(0);
    });

    it("refuses a signer set the governance or the koperasi would not take", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      const noWallet = await newMember(s, "officer", false);
      const { officers, managers, supervisors } = await current(s);
      const outsider = (await flow.t.userId("did:privy:rc-outsider")) as string;
      const eleven = Array.from({ length: 11 }, () => crypto.randomUUID());
      const cases: [unknown, number, string | undefined][] = [
        [{ officers: [], managers, supervisors }, 400, undefined],
        [{ officers, managers: eleven, supervisors }, 400, undefined],
        // One user, two roles, or the same user twice.
        [{ officers, managers: officers, supervisors }, 400, undefined],
        [
          { officers, managers: [manager.userId, manager.userId], supervisors },
          400,
          undefined,
        ],
        // Not a member of the koperasi, or a member with another role.
        [{ officers, managers: [outsider], supervisors }, 400, undefined],
        [
          { officers, managers: supervisors, supervisors: managers },
          400,
          undefined,
        ],
        [
          { officers: [crypto.randomUUID()], managers, supervisors },
          400,
          undefined,
        ],
        // A member without a wallet.
        [
          { officers: [noWallet.userId], managers, supervisors },
          422,
          "SIGNER_WALLET_MISSING",
        ],
        // Extra fields and wallets from the body are not taken.
        [
          { officers, managers, supervisors, wallets: [OFF_RAMP] },
          400,
          undefined,
        ],
        [{ officers: [OFF_RAMP], managers, supervisors }, 400, undefined],
        [{ managers, supervisors }, 400, undefined],
      ];
      for (const [body, status, code] of cases) {
        const response = await prepare(s, body);
        expect(response.status, JSON.stringify(body)).toBe(status);
        if (code) expect(await json(response)).toEqual({ error: code });
      }
      expect(await flow.t.db.select().from(poolRecoveries)).toHaveLength(0);
    });

    it("refuses while a recorded recovery is open", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      const group = await withManager(s, manager);
      await proposed(s, group);
      const again = await prepare(s, group);
      expect(again.status).toBe(409);
      expect(await json(again)).toEqual({ error: "RECOVERY_PENDING" });
      expect(await flow.t.db.select().from(poolRecoveries)).toHaveLength(1);
    });

    it("replaces a call prepared and never sent, while the chain holds nothing", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      const first = await prepared(s, await withManager(s, manager));
      const second = await prepared(s, await current(s));
      expect(second.data).not.toBe(first.data);
      const rows = await flow.t.db
        .select()
        .from(poolRecoveries)
        .where(eq(poolRecoveries.koperasiId, s.koperasiId));
      expect(rows.map((r) => r.status).sort()).toEqual([
        "discarded",
        "proposed",
      ]);
      // A discarded recovery is not what the koperasi reads.
      const read = await flow.t.call(s.officerDid, "GET", path(s));
      expect(RecoveryRead.parse(await read.clone().json())).toMatchObject({
        recovery: { status: "proposed" },
      });
    });

    it("records a transaction of a call that was replaced and mined later, and discards the newer one", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      const old = await prepared(s, await withManager(s, manager));
      await prepared(s, await current(s));
      // The first call reaches the chain after all.
      const hash = await sent(old);
      const response = await confirm(s, hash);
      expect(response.status).toBe(200);
      const rows = await flow.t.db
        .select()
        .from(poolRecoveries)
        .where(eq(poolRecoveries.koperasiId, s.koperasiId));
      expect(rows.map((r) => r.status).sort()).toEqual([
        "discarded",
        "pending",
      ]);
      expect(rows.find((r) => r.status === "pending")?.txHash).toBe(hash);
      expect(
        rows.find((r) => r.status === "pending")?.newSigners.managers,
      ).toEqual([manager.userId]);
    });

    it("refuses when the chain holds a pending recovery the API did not record", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      // The admin's wallet proposed one by itself.
      await sendAsAdmin(
        s.governance,
        encodeFunctionData({
          abi: poolGovernanceAbi,
          functionName: "proposeRecovery",
          args: [
            {
              officers: [addressOf(s.officerKey)],
              managers: [manager.address],
              supervisors: [addressOf(s.supervisorKey)],
            },
          ],
        }),
      );
      expect(await pendingOnChain(s)).not.toBe(zeroHash);
      const response = await prepare(s, await withManager(s, manager));
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "RECOVERY_PENDING" });
      expect(await flow.t.db.select().from(poolRecoveries)).toHaveLength(0);
    });
  });

  describe("recording the proposal", () => {
    it("takes the admin's receipt, and tells every current signer", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      const group = await withManager(s, manager);
      const tx = await prepared(s, group);
      const hash = await sent(tx);
      const [recoveryId, executableAt] = await flow.clients.public.readContract(
        {
          address: s.governance,
          abi: poolGovernanceAbi,
          functionName: "pendingRecovery",
        },
      );

      const response = await confirm(s, hash);
      expect(response.status).toBe(200);
      const body = await json<{
        recovery: { status: string; executableAt: string; newSigners: Group };
      }>(response);
      expect(body.recovery).toMatchObject({
        status: "pending",
        executableAt: new Date(Number(executableAt) * 1000).toISOString(),
        newSigners: group,
      });
      const stored = await row(s);
      expect(stored).toMatchObject({
        status: "pending",
        recoveryId,
        txHash: hash,
        executableAt: new Date(Number(executableAt) * 1000),
      });
      // Everyone who signed for the koperasi then is on record, for the notices.
      expect([...(stored.oldSigners ?? [])].sort()).toEqual(
        [
          ...(await current(s)).officers,
          ...(await current(s)).managers,
          ...(await current(s)).supervisors,
          manager.userId,
        ].sort(),
      );
      const notices = await noticesOf(s, "recovery_proposed");
      expect(notices.map((n) => n.recipientUserId).sort()).toEqual(
        [...(stored.oldSigners ?? [])].sort(),
      );
      expect(notices[0]?.payload).toMatchObject({
        koperasiId: s.koperasiId,
        subjectId: stored.id,
        kind: "recovery_proposed",
        executableAt: new Date(Number(executableAt) * 1000).toISOString(),
      });
      expect(JSON.stringify(notices[0]?.payload)).not.toMatch(
        /0x[0-9a-f]{40}/i,
      );
    });

    it("answers the same hash again with the same recovery, writing and telling nothing twice", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      const hash = await proposed(s, await withManager(s, manager));
      const before = await row(s);
      const again = await confirm(s, hash);
      expect(again.status).toBe(200);
      expect(await row(s)).toEqual(before);
      expect(await noticesOf(s, "recovery_proposed")).toHaveLength(4);
      expect(await flow.t.db.select().from(poolRecoveries)).toHaveLength(1);
    });

    it("refuses a receipt from another koperasi's governance, or a hash another recovery used", async () => {
      const s = await funded();
      const other = await funded();
      const manager = await newMember(s, "manager");
      const otherManager = await newMember(other, "manager");
      const tx = await prepared(s, await withManager(s, manager));
      await prepared(other, await withManager(other, otherManager));
      const hash = await sent(tx);

      const wrong = await confirm(other, hash);
      expect(wrong.status).toBe(422);
      expect(await json(wrong)).toEqual({ error: "NO_MATCHING_ONCHAIN_EVENT" });
      expect(await statusOf(other)).toBe("proposed");

      expect((await confirm(s, hash)).status).toBe(200);
      // Recorded for the first koperasi: another recovery cannot take it.
      const used = await confirm(other, hash);
      expect(used.status).toBe(409);
      expect(await statusOf(other)).toBe("proposed");
    });

    it("refuses a transaction whose input is not what was prepared", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      const rogue = await newMember(s, "manager");
      await prepared(s, await withManager(s, manager));
      // The admin's wallet proposes other signers than the ones prepared.
      const hash = await sendAsAdmin(
        s.governance,
        encodeFunctionData({
          abi: poolGovernanceAbi,
          functionName: "proposeRecovery",
          args: [
            {
              officers: [addressOf(s.officerKey)],
              managers: [rogue.address],
              supervisors: [addressOf(s.supervisorKey)],
            },
          ],
        }),
      );
      const response = await confirm(s, hash);
      expect(response.status).toBe(422);
      expect(await json(response)).toEqual({
        error: "NO_MATCHING_ONCHAIN_EVENT",
      });
      expect(await row(s)).toMatchObject({ status: "proposed", txHash: null });
    });

    it("refuses a transaction whose proposal the governance no longer holds", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      const tx = await prepared(s, await withManager(s, manager));
      const hash = await sent(tx);
      // The delay passes and the operator's wallet executes it by itself.
      await flow.advanceDays(7);
      await relayerExecutes(s);
      const response = await confirm(s, hash);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "STALE_DATA" });
      expect(await row(s)).toMatchObject({ status: "proposed", txHash: null });
    });

    it("refuses a hash that is no transaction, and a call that proposed nothing", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await prepared(s, await withManager(s, manager));
      for (const txHash of [
        keccak256(stringToBytes("nothing")),
        "0x1234",
        "nope",
      ]) {
        const response = await confirm(s, txHash);
        expect([400, 422], txHash).toContain(response.status);
      }
      // A transaction of the admin's that did not call the governance at all.
      const elsewhere = await sendAsAdmin(OFF_RAMP, "0x");
      expect((await confirm(s, elsewhere)).status).toBe(422);
      expect(await statusOf(s)).toBe("proposed");
    });
  });

  describe("cancelling", () => {
    it("is for a manager or a supervisor of the old set, not an officer", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await proposed(s, await withManager(s, manager));
      const refused = await cancel(s, "officer");
      expect(refused.status).toBe(422);
      expect(await json(refused)).toEqual({
        error: "APPROVAL_SIGNER_MISMATCH",
      });
      expect(await statusOf(s)).toBe("pending");

      const queued = await cancel(s, "manager");
      expect(queued.status).toBe(202);
      const { jobId } = await json<{ jobId: string }>(queued);
      const stored = await row(s);
      expect(stored).toMatchObject({
        status: "cancelling",
        statusBeforeCancel: "pending",
        cancelJobId: jobId,
      });
      const [job] = await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.id, jobId));
      expect(job).toMatchObject({
        kind: "cancelRecovery",
        idempotencyKey: `recovery-cancel:${stored.id}`,
        functionName: "cancelRecovery",
      });
      await flow.drainAll();
      expect(await statusOf(s)).toBe("cancelled");
      expect(await pendingOnChain(s)).toBe(zeroHash);
      expect(await noticesOf(s, "recovery_cancelled")).toHaveLength(4);
      // The signature went into the call.
      const signatures = await flow.t.db
        .select()
        .from(poolSignedApprovals)
        .where(eq(poolSignedApprovals.subjectId, stored.id));
      expect(signatures).toHaveLength(1);
      expect(signatures[0]?.consumedByJobId).toBe(jobId);
      // The set stands, and a new recovery can be prepared.
      expect(await roleOf(s, addressOf(s.managerKey))).toBe(2);
      expect((await prepare(s, await withManager(s, manager))).status).toBe(
        200,
      );
    });

    it("is open to the supervisor too, and to nobody twice", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await proposed(s, await withManager(s, manager));
      const base = path(s, "/cancel");
      const prepared1 = await flow.t.call(
        s.supervisorDid,
        "POST",
        `${base}/prepare`,
      );
      expect(prepared1.status).toBe(200);
      const body = await json<PreparedBody>(prepared1);
      expect(body.typedData.primaryType).toBeDefined();
      expect(
        (
          await flow.t.call(s.supervisorDid, "POST", `${base}/sign`, {
            nonce: body.nonce,
            signature: await signRaw(s.supervisorKey, body),
          })
        ).status,
      ).toBe(202);
      // Cancelling now: nothing waits any more.
      const late = await flow.t.call(s.managerDid, "POST", `${base}/prepare`);
      expect(late.status).toBe(409);
      expect(await json(late)).toEqual({ error: "INVALID_STATUS" });
      await flow.drainAll();
      expect(await statusOf(s)).toBe("cancelled");
    });

    it("cancels only a pending recovery", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await prepared(s, await withManager(s, manager));
      // Prepared and not recorded: nothing on chain to cancel.
      for (const rest of ["prepare", "sign"]) {
        const response = await flow.t.call(
          s.managerDid,
          "POST",
          path(s, `/cancel/${rest}`),
          { nonce: "1", signature: "0x00" },
        );
        expect(response.status, rest).toBe(409);
      }
      // A stranger gets 404.
      for (const did of ["did:privy:stranger"]) {
        const response = await flow.t.call(
          did,
          "POST",
          path(s, "/cancel/prepare"),
        );
        expect(response.status).toBe(404);
      }
    });

    it("works while the pool is paused", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await proposed(s, await withManager(s, manager));
      const pauser = poolPauser(chain, flow.clients.public);
      await pauser.pause(s.pool);
      expect((await cancel(s)).status).toBe(202);
      await flow.drainAll();
      expect(await statusOf(s)).toBe("cancelled");
    });
  });

  describe("executing", () => {
    it("does nothing before seven days, and executes once they are over", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await proposed(s, await withManager(s, manager));
      await flow.advanceDays(6);
      expect(await sweep()).toMatchObject({ recovery_executions: 0 });
      expect(await statusOf(s)).toBe("pending");

      await flow.advanceDays(1);
      expect(await sweep()).toMatchObject({ recovery_executions: 1 });
      const stored = await row(s);
      expect(stored.status).toBe("executing");
      const [job] = await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.id, stored.executeJobId ?? ""));
      expect(job).toMatchObject({
        kind: "executeRecovery",
        idempotencyKey: `recovery-exec:${stored.id}`,
        functionName: "executeRecovery",
        koperasiId: s.koperasiId,
      });
      // Running again queues nothing twice.
      expect(await sweep()).toMatchObject({ recovery_executions: 0 });
      await flow.drainAll();
      expect(await statusOf(s)).toBe("executed");
      expect(await pendingOnChain(s)).toBe(zeroHash);
    });

    it("replaces the signers on chain and leaves the database memberships alone", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await proposed(s, await withManager(s, manager));
      const members = await flow.t.db.select().from(koperasiMembers);
      await executed(s);
      expect(await roleOf(s, manager.address)).toBe(2);
      expect(await roleOf(s, addressOf(s.managerKey))).toBe(0);
      expect(await roleOf(s, addressOf(s.officerKey))).toBe(1);
      expect(await roleOf(s, addressOf(s.supervisorKey))).toBe(3);
      expect(await flow.t.db.select().from(koperasiMembers)).toEqual(members);
    });

    it("supersedes what the old signers had going, and voids what they signed", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await proposed(s, await withManager(s, manager));
      // Six days on, what the old signers start now is still waiting when the
      // seventh day comes: a change in the governance (72 hours), one still
      // being signed, a withdrawal being signed and one waiting (48 hours).
      await flow.advanceDays(6);
      const waiting = await pendingChange(s, {
        kind: "SetParams",
        params: PARAMS,
      });
      const signing = await createdChange(s, {
        kind: "SetOffRamp",
        address: OFF_RAMP,
      });
      expect(
        (
          await approve(
            s.managerDid,
            s.managerKey,
            `${changeBase(s)}/${signing}`,
          )
        ).status,
      ).toBe(202);
      const done = await createdChange(s, {
        kind: "SetParams",
        params: { ...PARAMS, maxLoanBps: 5000 },
      });
      await flow.t.admin
        .update(poolChanges)
        .set({ status: "executed" })
        .where(eq(poolChanges.id, done));
      const cancelled = await createdChange(s, {
        kind: "SetParams",
        params: { ...PARAMS, maxLoanBps: 4000 },
      });
      await flow.t.admin
        .update(poolChanges)
        .set({ status: "cancelled" })
        .where(eq(poolChanges.id, cancelled));

      const drafting = await newWithdrawal(s);
      expect(
        (
          await approve(
            s.managerDid,
            s.managerKey,
            `/koperasi/${s.koperasiId}/withdrawals/${drafting}`,
          )
        ).status,
      ).toBe(202);
      const requested = await newWithdrawal(s);
      const requestedPath = `/koperasi/${s.koperasiId}/withdrawals/${requested}`;
      expect(
        (await approve(s.managerDid, s.managerKey, requestedPath)).status,
      ).toBe(202);
      expect(
        (await approve(s.supervisorDid, s.supervisorKey, requestedPath)).status,
      ).toBe(202);
      await flow.drainAll();
      expect(await withdrawalStatus(requested)).toBe("pending");

      await flow.advanceDays(1);
      expect(await sweep()).toMatchObject({
        recovery_executions: 1,
        change_executions: 0,
        withdrawal_executions: 0,
      });
      await flow.drainAll();
      expect(await statusOf(s)).toBe("executed");

      expect(await changeStatus(waiting)).toBe("superseded");
      expect(await changeStatus(signing)).toBe("superseded");
      expect(await changeStatus(done)).toBe("executed");
      expect(await changeStatus(cancelled)).toBe("cancelled");
      expect(
        (await noticesOf(s, "change_superseded"))
          .map((n) => n.subjectId)
          .sort(),
      ).toEqual(
        [...new Set([waiting, signing])]
          .sort()
          .flatMap((id) => [id, id, id, id]),
      );
      // The withdrawal still being signed is cancelled in the database; the one on chain is the pool's.
      expect(await withdrawalStatus(drafting)).toBe("cancelled");
      const told = await noticesOf(s, "withdrawal_cancelled");
      expect(told).toHaveLength(4);
      expect(told.every((n) => n.subjectId === drafting)).toBe(true);
      expect(told[0]?.payload).toMatchObject({ amount: AMOUNT });
      expect(await withdrawalStatus(requested)).toBe("pending");

      // Nothing the old signers signed can be carried any more.
      const open = await flow.t.db
        .select()
        .from(poolSignedApprovals)
        .where(eq(poolSignedApprovals.koperasiId, s.koperasiId));
      expect(open.length).toBeGreaterThan(0);
      const stored = await row(s);
      for (const signature of open) {
        expect(signature.consumedByJobId).not.toBeNull();
      }
      expect(
        open
          .filter((signature) => signature.subjectId === signing)
          .map((signature) => signature.consumedByJobId),
      ).toEqual([stored.executeJobId]);
    });

    it("tells the new signers and the old ones, even one no longer a member", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      const group = await withManager(s, manager);
      await proposed(s, group);
      const oldManager = await flow.t.userId(s.managerDid);
      // The old manager leaves the koperasi after the proposal is recorded.
      await flow.t.admin
        .update(koperasiMembers)
        .set({ status: "pending" })
        .where(
          and(
            eq(koperasiMembers.userId, oldManager),
            eq(koperasiMembers.koperasiId, s.koperasiId),
          ),
        );
      await executed(s);
      const stored = await row(s);
      expect(await recipients(s, "recovery_executed")).toEqual(
        [
          ...new Set([
            ...(stored.oldSigners ?? []),
            ...group.officers,
            ...group.managers,
            ...group.supervisors,
          ]),
        ].sort(),
      );
      expect(await recipients(s, "recovery_executed")).toContain(oldManager);
      expect(await recipients(s, "recovery_executed")).toContain(
        manager.userId,
      );
      const [notice] = await noticesOf(s, "recovery_executed");
      expect(notice?.payload).toMatchObject({
        koperasiId: s.koperasiId,
        subjectId: stored.id,
        kind: "recovery_executed",
      });
      expect(notice?.subjectId).toBe(stored.id);
    });

    it("lets the new signer sign, and not the old one", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await proposed(s, await withManager(s, manager));
      await executed(s);

      const id = await createdChange(
        s,
        { kind: "SetParams", params: PARAMS },
        manager.did,
      );
      const base = `${changeBase(s)}/${id}`;
      // The old manager still holds a manager's place in the database, and no longer on chain.
      const old = await approve(s.managerDid, s.managerKey, base);
      expect(old.status).toBe(422);
      expect(await json(old)).toEqual({ error: "APPROVAL_SIGNER_MISMATCH" });
      expect((await approve(manager.did, manager.key, base)).status).toBe(202);
      expect(
        (await approve(s.supervisorDid, s.supervisorKey, base)).status,
      ).toBe(202);
      await flow.drainAll();
      expect(await changeStatus(id)).toBe("pending");
    });

    it("holds the payout destination for seven more days", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await proposed(s, await withManager(s, manager));
      await executed(s);

      const asked = () =>
        flow.t.call(manager.did, "POST", changeBase(s), {
          kind: "SetOffRamp",
          address: OFF_RAMP,
        });
      const refused = await asked();
      expect(refused.status).toBe(409);
      expect(await json(refused)).toEqual({ error: "RECOVERY_COOLDOWN" });
      const account = await flow.t.call(manager.did, "POST", changeBase(s), {
        kind: "SetWithdrawalAccount",
      });
      expect(account.status).toBe(409);
      // Other changes are not held.
      expect(
        (
          await flow.t.call(manager.did, "POST", changeBase(s), {
            kind: "SetParams",
            params: PARAMS,
          })
        ).status,
      ).toBe(201);

      await flow.advanceDays(6);
      expect((await asked()).status).toBe(409);
      await flow.advanceDays(1);
      expect((await asked()).status).toBe(201);
    });

    it("waits for a paused pool, and executes once it runs again", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await proposed(s, await withManager(s, manager));
      const pauser = poolPauser(chain, flow.clients.public);
      await pauser.pause(s.pool);
      await flow.advanceDays(7);
      expect(await sweep()).toMatchObject({ recovery_executions: 0 });
      expect(await statusOf(s)).toBe("pending");
      await pauser.unpause(s.pool);
      expect(await sweep()).toMatchObject({ recovery_executions: 1 });
      await flow.drainAll();
      expect(await statusOf(s)).toBe("executed");
    });
  });

  describe("settling a call that reverted", () => {
    /** A call of the koperasi's governance that is `reverted` with `error`, as the relayer would leave it. */
    async function revertedJob(
      s: PoolSetup,
      functionName: "executeRecovery" | "cancelRecovery",
      error: string,
    ) {
      const job = await enqueue(flow.t.db, {
        kind: functionName,
        idempotencyKey: `stub:${crypto.randomUUID()}`,
        sender: "relayer",
        address: s.governance,
        abi: "governance",
        functionName,
        args:
          functionName === "executeRecovery"
            ? []
            : [{ signer: s.pool, nonce: 1n, deadline: 1n, signature: "0x00" }],
        koperasiId: s.koperasiId,
      });
      await flow.t.admin
        .update(relayerJobs)
        .set({ status: "reverted", lastError: error })
        .where(eq(relayerJobs.id, job.id));
      return job;
    }
    it("queues the execution again after a call that was early or found the pool paused", async () => {
      for (const error of ["TimelockNotElapsed", "PoolPaused"]) {
        const s = await funded();
        const stored = await held(s);
        const reverted = await revertedJob(s, "executeRecovery", error);
        await waitingOn(stored, "executing", reverted.id);
        await flow.t.admin
          .update(poolRecoveries)
          .set({ executeReverts: 2 })
          .where(eq(poolRecoveries.id, stored.id));
        const result = await sweep();
        expect(result).toMatchObject({ recovery_reverts: 1 });
        // Due, so the sweeper took it back to the chain at once.
        expect(result).toMatchObject({ recovery_executions: 1 });
        const next = await reload(stored.id);
        expect(next).toMatchObject({ status: "executing", executeReverts: 0 });
        expect(next.executeJobId).not.toBe(reverted.id);
        const [job] = await flow.t.db
          .select()
          .from(relayerJobs)
          .where(eq(relayerJobs.id, next.executeJobId ?? ""));
        expect(job?.idempotencyKey).toBe(
          `recovery-exec:${stored.id}:${reverted.id}`,
        );
      }
    });

    it("rejects a recovery the governance says it does not hold, with the error kept", async () => {
      const s = await funded();
      const stored = await held(s);
      const reverted = await revertedJob(
        s,
        "executeRecovery",
        "NoPendingRecovery",
      );
      await waitingOn(stored, "executing", reverted.id);
      expect(await sweep()).toMatchObject({ recovery_reverts: 1 });
      expect(await reload(stored.id)).toMatchObject({
        status: "rejected",
        lastError: "NoPendingRecovery",
      });
      // Nothing else of the koperasi moved, and nobody was told it was done.
      expect(await noticesOf(s, "recovery_executed")).toHaveLength(0);
      const view = await flow.t.call(s.managerDid, "GET", path(s));
      expect(await json(view)).toMatchObject({
        recovery: { status: "rejected", lastError: "NoPendingRecovery" },
      });
    });

    it("keeps a recovery the chain still holds after the third unexplained revert, and waits an hour", async () => {
      const s = await funded();
      const stored = await held(s);
      const strike = async (): Promise<void> => {
        const reverted = await revertedJob(s, "executeRecovery", "Panic(0x11)");
        await waitingOn(stored, "executing", reverted.id);
        expect(await sweep()).toMatchObject({ recovery_reverts: 1 });
      };
      for (const expected of [1, 2]) {
        await strike();
        expect(await reload(stored.id)).toMatchObject({
          executeReverts: expected,
        });
      }
      await strike();
      const after = await reload(stored.id);
      const block = await flow.clients.public.getBlock();
      // Not given up on, and not tried again until the hour is over; the governance's own time stands.
      expect(after).toMatchObject({
        status: "pending",
        executeReverts: 3,
        lastError: "Panic(0x11)",
      });
      expect(after.executableAt).toEqual(stored.executableAt);
      expect(after.retryAfter?.getTime()).toBeGreaterThan(
        Number(block.timestamp) * 1000,
      );
      expect(await sweep()).toMatchObject({ recovery_executions: 0 });
      expect(await statusOf(s)).toBe("pending");
      await flow.advanceDays(1);
      expect(await sweep()).toMatchObject({ recovery_executions: 1 });
      expect(await statusOf(s)).toBe("executing");
    });

    it("labels a recovery executed outside the API during the back-off as such", async () => {
      const s = await funded();
      const stored = await held(s);
      const reverted = await revertedJob(s, "executeRecovery", "Panic(0x11)");
      await waitingOn(stored, "executing", reverted.id);
      await flow.t.admin
        .update(poolRecoveries)
        .set({ executeReverts: 2 })
        .where(eq(poolRecoveries.id, stored.id));
      await sweep();
      expect((await reload(stored.id)).retryAfter).not.toBeNull();
      await relayerExecutes(s);
      expect(await sweep()).toMatchObject({ recovery_executions: 0 });
      expect(await reload(stored.id)).toMatchObject({
        status: "rejected",
        lastError: "ExecutedOutOfBand",
      });
    });

    it("rejects a recovery after the third unexplained revert when the chain holds none", async () => {
      const s = await funded();
      const stored = await held(s);
      // Someone else's call ran it: the governance holds nothing now.
      await relayerExecutes(s);
      const reverted = await revertedJob(s, "executeRecovery", "Panic(0x11)");
      await waitingOn(stored, "executing", reverted.id);
      await flow.t.admin
        .update(poolRecoveries)
        .set({ executeReverts: 2 })
        .where(eq(poolRecoveries.id, stored.id));
      expect(await sweep()).toMatchObject({ recovery_reverts: 1 });
      expect(await reload(stored.id)).toMatchObject({
        status: "rejected",
        executeReverts: 3,
        lastError: "Panic(0x11)",
      });
    });

    it("puts a cancellation that reverted back to pending, to be signed again under a key of its own", async () => {
      const s = await funded();
      const stored = await held(s, false);
      const first = await cancel(s);
      expect(first.status).toBe(202);
      const { jobId } = await json<{ jobId: string }>(first);
      const read = async () =>
        json<{ recovery: { cancel: string; status: string } }>(
          await flow.t.call(s.officerDid, "GET", path(s)),
        );
      expect((await read()).recovery).toMatchObject({
        status: "cancelling",
        cancel: "signed",
      });
      // The call reverted before it reached the chain.
      await flow.t.admin
        .update(relayerJobs)
        .set({ status: "reverted", lastError: "WrongSignerRole" })
        .where(eq(relayerJobs.id, jobId));
      expect(await sweep()).toMatchObject({ recovery_reverts: 1 });
      expect(await reload(stored.id)).toMatchObject({
        status: "pending",
        statusBeforeCancel: null,
        lastError: "WrongSignerRole",
      });
      // The signature went with the call that failed: it no longer counts.
      expect((await read()).recovery).toMatchObject({
        status: "pending",
        cancel: "pending",
      });

      const second = await cancel(s, "supervisor");
      expect(second.status).toBe(202);
      const next = await json<{ jobId: string }>(second);
      const [job] = await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.id, next.jobId));
      expect(job?.idempotencyKey).toBe(`recovery-cancel:${stored.id}:${jobId}`);
      await flow.drainAll();
      expect(await statusOf(s)).toBe("cancelled");
      expect((await read()).recovery).toMatchObject({
        status: "cancelled",
        cancel: "signed",
      });
    });

    it("moves a recovery only against the call it still waits on", async () => {
      const s = await funded();
      const stored = await held(s);
      const reverted = await revertedJob(
        s,
        "executeRecovery",
        "NoPendingRecovery",
      );
      await waitingOn(stored, "executing", reverted.id);
      // The snapshot the sweeper read, before a retry gave the recovery a live job.
      const snapshot = { recovery: await reload(stored.id), job: reverted };
      const live = await enqueue(flow.t.db, {
        kind: "executeRecovery",
        idempotencyKey: `stub:${crypto.randomUUID()}`,
        sender: "relayer",
        address: s.governance,
        abi: "governance",
        functionName: "executeRecovery",
        args: [],
        koperasiId: s.koperasiId,
      });
      await flow.t.admin
        .update(poolRecoveries)
        .set({ executeJobId: live.id, executeReverts: 0 })
        .where(eq(poolRecoveries.id, stored.id));
      const deps = { db: flow.t.db, client: flow.clients.public };
      expect(await settleStuckRecovery(deps, snapshot)).toBe(false);
      expect(await reload(stored.id)).toMatchObject({
        status: "executing",
        executeJobId: live.id,
      });
      // Nor when the row left `executing` altogether.
      await flow.t.admin
        .update(poolRecoveries)
        .set({ status: "pending" })
        .where(eq(poolRecoveries.id, stored.id));
      expect(await settleStuckRecovery(deps, snapshot)).toBe(false);
      expect(await reload(stored.id)).toMatchObject({ status: "pending" });
    });
  });

  describe("holding to the recovery the chain holds", () => {
    it("queues nothing for a recovery the governance replaced, and refuses to cancel it", async () => {
      const s = await funded();
      const stored = await held(s, false);
      // The first is cancelled and another proposed, both outside the API.
      await cancelDirectly(s);
      await sendAsAdmin(
        s.governance,
        encodeFunctionData({
          abi: poolGovernanceAbi,
          functionName: "proposeRecovery",
          args: [
            {
              officers: [addressOf(s.officerKey)],
              managers: [addressOf(s.managerKey)],
              supervisors: [addressOf(s.supervisorKey)],
            },
          ],
        }),
      );
      await flow.advanceDays(7);
      expect(await sweep()).toMatchObject({ recovery_executions: 0 });
      expect(await reload(stored.id)).toMatchObject({
        status: "pending",
        lastError: "RecoveryMismatch",
      });
      const view = await flow.t.call(s.officerDid, "GET", path(s));
      expect(await json(view)).toMatchObject({
        recovery: { status: "pending", lastError: "RecoveryMismatch" },
      });
      for (const rest of ["prepare", "sign"]) {
        const response = await flow.t.call(
          s.managerDid,
          "POST",
          path(s, `/cancel/${rest}`),
          { nonce: "1", signature: "0x00" },
        );
        expect(response.status, rest).toBe(409);
        expect(await json(response)).toEqual({ error: "STALE_DATA" });
      }
      // Still nothing queued, and nothing to say again.
      expect(await sweep()).toMatchObject({ recovery_executions: 0 });
      expect(await noticesOf(s, "recovery_executed")).toHaveLength(0);
    });

    it("rejects a recovery that was executed outside the API, and applies none of what execution does", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      await proposed(s, await withManager(s, manager));
      await flow.advanceDays(7);
      const stored = await row(s);
      await relayerExecutes(s);
      expect(await sweep()).toMatchObject({ recovery_executions: 0 });
      expect(await reload(stored.id)).toMatchObject({
        status: "rejected",
        lastError: "ExecutedOutOfBand",
      });
      expect(await noticesOf(s, "recovery_executed")).toHaveLength(0);
      // The chain has the new signers; what the API does about it is for an operator.
      expect(await roleOf(s, manager.address)).toBe(2);
    });

    /** The sweeper's client, counting its reads of the governance's pending recovery. */
    function countingClient(): {
      client: typeof flow.clients.public;
      pendingReads: () => number;
    } {
      let count = 0;
      const client = {
        ...flow.clients.public,
        readContract: (args: { functionName: string }) => {
          if (args.functionName === "pendingRecovery") count += 1;
          return flow.clients.public.readContract(
            args as Parameters<typeof flow.clients.public.readContract>[0],
          );
        },
      } as typeof flow.clients.public;
      return { client, pendingReads: () => count };
    }

    it("does not read the governance's recovery before the recovery is due", async () => {
      const s = await funded();
      await held(s, false);
      const { client, pendingReads } = countingClient();
      const deps = { db: flow.t.db, client, clock: flow.t.clock };
      await sweepDeadlines(deps);
      expect(pendingReads()).toBe(0);
      await flow.advanceDays(7);
      expect(await sweepDeadlines(deps)).toMatchObject({
        recovery_executions: 1,
      });
      expect(pendingReads()).toBe(1);
    });

    it("reads a recovery it noted as mismatching at most every ten minutes", async () => {
      const s = await funded();
      const stored = await held(s, false);
      await cancelDirectly(s);
      await sendAsAdmin(
        s.governance,
        encodeFunctionData({
          abi: poolGovernanceAbi,
          functionName: "proposeRecovery",
          args: [
            {
              officers: [addressOf(s.officerKey)],
              managers: [addressOf(s.managerKey)],
              supervisors: [addressOf(s.supervisorKey)],
            },
          ],
        }),
      );
      await flow.advanceDays(7);
      const { client, pendingReads } = countingClient();
      const deps = { db: flow.t.db, client, clock: flow.t.clock };
      await sweepDeadlines(deps);
      expect(pendingReads()).toBe(1);
      expect((await reload(stored.id)).lastError).toBe("RecoveryMismatch");
      // Read a moment ago: left alone.
      await sweepDeadlines(deps);
      await sweepDeadlines(deps);
      expect(pendingReads()).toBe(1);
      // Ten minutes on, it is read again (and noted again).
      await flow.t.admin
        .update(poolRecoveries)
        .set({ updatedAt: new Date(Date.now() - 11 * 60_000) })
        .where(eq(poolRecoveries.id, stored.id));
      await sweepDeadlines(deps);
      expect(pendingReads()).toBe(2);
      await sweepDeadlines(deps);
      expect(pendingReads()).toBe(2);
    });

    it("keeps no signature of a cancellation refused because the recovery moved on", async () => {
      const s = await funded();
      const stored = await held(s, false);
      const prepared = await flow.t.call(
        s.managerDid,
        "POST",
        path(s, "/cancel/prepare"),
      );
      expect(prepared.status).toBe(200);
      const body = await json<PreparedBody>(prepared);
      await flow.t.admin
        .update(poolRecoveries)
        .set({ status: "executing" })
        .where(eq(poolRecoveries.id, stored.id));
      await expect(
        signRecoveryCancel(
          {
            db: flow.t.db,
            config: { chain: flow.chainConfig },
            clock: flow.t.clock,
            client: flow.clients.public,
          },
          {
            recovery: { ...stored, status: "pending" },
            userId: await flow.t.userId(s.managerDid),
            nonce: body.nonce,
            signature: await signRaw(s.managerKey, body),
          },
        ),
      ).rejects.toMatchObject({ status: 409, code: "INVALID_STATUS" });
      expect(
        await flow.t.db
          .select()
          .from(poolSignedApprovals)
          .where(
            and(
              eq(poolSignedApprovals.subjectId, stored.id),
              eq(poolSignedApprovals.action, "CancelRecovery"),
            ),
          ),
      ).toHaveLength(0);
    });

    it("shows a cancellation only while the recovery waits or was cancelled", async () => {
      const s = await funded();
      const stored = await held(s, false);
      expect((await cancel(s)).status).toBe(202);
      await flow.t.admin
        .update(poolRecoveries)
        .set({ status: "rejected" })
        .where(eq(poolRecoveries.id, stored.id));
      const view = await flow.t.call(s.officerDid, "GET", path(s));
      expect(await json(view)).toMatchObject({
        recovery: { status: "rejected", cancel: "pending" },
      });
    });

    it("rejects a recovery that was cancelled outside the API", async () => {
      const s = await funded();
      const stored = await held(s, false);
      await cancelDirectly(s);
      await flow.advanceDays(7);
      expect(await sweep()).toMatchObject({ recovery_executions: 0 });
      expect(await reload(stored.id)).toMatchObject({
        status: "rejected",
        lastError: "NoPendingRecovery",
      });
      // A new one can be prepared.
      expect((await prepare(s, await current(s))).status).toBe(200);
    });
  });

  describe("reading", () => {
    it("gives the latest recovery to staff and the admin, with users and no wallets", async () => {
      const s = await funded();
      const manager = await newMember(s, "manager");
      const empty = await flow.t.call(s.officerDid, "GET", path(s));
      expect(empty.status).toBe(200);
      expect(await json(empty)).toEqual({ recovery: null });

      const group = await withManager(s, manager);
      await proposed(s, group);
      const stored = await row(s);
      for (const did of [
        s.officerDid,
        s.managerDid,
        s.supervisorDid,
        ADMIN_DID,
      ]) {
        const response = await flow.t.call(did, "GET", path(s));
        expect(response.status, did).toBe(200);
        const body = await json<{ recovery: Record<string, unknown> }>(
          response,
        );
        expect(body.recovery).toEqual({
          id: stored.id,
          status: "pending",
          executableAt: stored.executableAt?.toISOString(),
          newSigners: group,
          cancel: "pending",
          lastError: null,
          createdAt: stored.createdAt.toISOString(),
        });
        expect(JSON.stringify(body)).not.toMatch(/0x[0-9a-f]{40}/i);
      }
      expect((await cancel(s)).status).toBe(202);
      const after = await flow.t.call(s.officerDid, "GET", path(s));
      expect(await json(after)).toMatchObject({
        recovery: { status: "cancelling", cancel: "signed" },
      });
    });

    it("answers a stranger, another koperasi's staff and a malformed id with 404", async () => {
      const s = await funded();
      const other = await funded();
      for (const did of [other.managerDid, "did:privy:stranger"]) {
        expect((await flow.t.call(did, "GET", path(s))).status, did).toBe(404);
      }
      expect(
        (await flow.t.call(s.managerDid, "GET", "/koperasi/nope/recovery"))
          .status,
      ).toBe(404);
      expect(
        (
          await flow.t.call(
            ADMIN_DID,
            "GET",
            `/koperasi/${crypto.randomUUID()}/recovery`,
          )
        ).status,
      ).toBe(404);
    });
  });
});
