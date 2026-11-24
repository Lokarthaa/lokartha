import {
  ChangeCreated,
  ChangeDetail,
  ChangeList,
  fromUnits,
  JobQueued,
  JobQueuedWhenSigned,
  PreparedApproval,
  poolGovernanceAbi,
  toUnits,
} from "@lokartha/shared";
import { and, eq, inArray } from "drizzle-orm";
import {
  type Address,
  createWalletClient,
  defineChain,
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
  fiatAccounts,
  koperasiCommitments,
  koperasiMembers,
  notificationsOutbox,
  poolChanges,
  poolSignedApprovals,
  relayerJobs,
  withdrawals,
} from "../db/schema";
import { assertLedgerConsistent } from "../fiat/ledger";
import { drain } from "../relayer/drain";
import { createHandlerRegistry } from "../relayer/handlers";
import { enqueue, type JobKind } from "../relayer/jobs";
import { registerJobHandlers } from "../relayer/register";
import { changeApproval } from "../services/change-payloads";
import { settleStuckChange } from "../services/change-sweep";
import { sweepDeadlines } from "../services/deadline-sweeper";
import { type ChangeContext, signChangeCancel } from "../services/pool-changes";
import { ADMIN_DID, bindTestWallet } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import {
  type Applied,
  createLoanFlow,
  FLOW_NOW_MS,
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

interface Created {
  id: string;
  kind: string;
  status: string;
}

interface Member {
  did: string;
  key: Hex;
  userId: string;
  address: Address;
}

const PARAMS = {
  aprBps: [0, 1, 3600],
  maxLoanBps: 10_000,
  singleApprovalLimit: 7_500_000,
  maxOverrideBps: 10_000,
  withdrawDelay: 300,
  serviceFeeBps: 0,
};

describe.skipIf(skip)("pool changes", () => {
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

  async function funded(): Promise<PoolSetup> {
    const setup = await flow.provision(`ch-${++counter}`);
    await flow.deposit(setup, CASH, `ch-cash-${counter}`);
    return setup;
  }

  const base = (s: PoolSetup): string => `/koperasi/${s.koperasiId}/changes`;
  const create = (s: PoolSetup, body: unknown, did = s.managerDid) =>
    flow.t.call(did, "POST", base(s), body);
  const created = async (s: PoolSetup, body: unknown): Promise<Created> => {
    const response = await create(s, body);
    expect(response.status, JSON.stringify(body)).toBe(201);
    ChangeCreated.parse(await response.clone().json());
    return json<Created>(response);
  };

  /** `did` prepares the action at `path` and signs it with `key`; returns the response of the signature. */
  async function approve(
    did: string,
    key: Hex,
    path: string,
  ): Promise<Response> {
    const prepared = await flow.t.call(did, "POST", `${path}/prepare`);
    expect(prepared.status).toBe(200);
    PreparedApproval.parse(await prepared.clone().json());
    const body = await json<PreparedBody>(prepared);
    const signed = await flow.t.call(did, "POST", `${path}/sign`, {
      nonce: body.nonce,
      signature: await signRaw(key, body),
    });
    if (signed.status === 202) {
      (path.endsWith("/cancel") ? JobQueued : JobQueuedWhenSigned).parse(
        await signed.clone().json(),
      );
    }
    return signed;
  }
  const signProposal = (
    s: PoolSetup,
    id: string,
    who: "manager" | "supervisor",
  ) =>
    approve(
      who === "manager" ? s.managerDid : s.supervisorDid,
      who === "manager" ? s.managerKey : s.supervisorKey,
      `${base(s)}/${id}`,
    );
  const cancel = (
    s: PoolSetup,
    id: string,
    who: "officer" | "manager" | "supervisor" = "officer",
  ) => approve(s[`${who}Did`], s[`${who}Key`], `${base(s)}/${id}/cancel`);

  async function row(id: string) {
    const [found] = await flow.t.db
      .select()
      .from(poolChanges)
      .where(eq(poolChanges.id, id));
    if (!found) throw new Error("no change");
    return found;
  }
  const statusOf = async (id: string): Promise<string> =>
    (await row(id)).status;

  /** Proposes a change and signs it, and drains: it waits in the governance. */
  async function proposed(s: PoolSetup, body: unknown): Promise<Created> {
    const change = await created(s, body);
    expect((await signProposal(s, change.id, "manager")).status).toBe(202);
    expect((await signProposal(s, change.id, "supervisor")).status).toBe(202);
    await flow.drainAll();
    expect(await statusOf(change.id)).toBe("pending");
    return change;
  }
  const sweep = () =>
    sweepDeadlines({
      db: flow.t.db,
      client: flow.clients.public,
      clock: flow.t.clock,
    });
  /** The delay passes, the sweeper queues the execution and the relayer sends it. */
  async function executed(id: string): Promise<void> {
    await flow.advanceDays(3);
    expect(await sweep()).toMatchObject({ change_executions: 1 });
    await flow.drainAll();
    expect(await statusOf(id)).toBe("executed");
  }

  const roleOf = (s: PoolSetup, account: Address) =>
    flow.clients.public.readContract({
      address: s.governance,
      abi: poolGovernanceAbi,
      functionName: "roleOf",
      args: [account],
    });
  const onChainParams = (s: PoolSetup) =>
    flow.clients.public.readContract({
      address: s.governance,
      abi: poolGovernanceAbi,
      functionName: "getParams",
    });
  const onChainOffRamp = (s: PoolSetup) =>
    flow.clients.public.readContract({
      address: s.governance,
      abi: poolGovernanceAbi,
      functionName: "offRamp",
    });
  const onChainAccount = (s: PoolSetup) =>
    flow.clients.public.readContract({
      address: s.governance,
      abi: poolGovernanceAbi,
      functionName: "withdrawalAccountRef",
    });
  const pendingOnChain = (s: PoolSetup, changeId: string) =>
    flow.clients.public.readContract({
      address: s.governance,
      abi: poolGovernanceAbi,
      functionName: "pendingChange",
      args: [changeId as Hex],
    });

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
  async function escrowOf(s: PoolSetup) {
    const [account] = await flow.t.db
      .select()
      .from(fiatAccounts)
      .where(
        and(
          eq(fiatAccounts.ownerKind, "koperasi_escrow"),
          eq(fiatAccounts.koperasiId, s.koperasiId),
        ),
      );
    return account?.balance;
  }

  /** An active member of the koperasi with `role` in the database, with a wallet, who is no signer on chain. */
  async function newMember(
    s: PoolSetup,
    role: Role,
    withWallet = true,
  ): Promise<Member> {
    const did = `did:privy:ch-${role}-${++counter}`;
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
  /** A signer added through the whole flow. */
  async function addedSigner(s: PoolSetup, role: Role): Promise<Member> {
    const member = await newMember(s, role);
    const change = await proposed(s, {
      kind: "AddSigner",
      userId: member.userId,
      role,
    });
    await executed(change.id);
    return member;
  }

  /** A call of the koperasi's governance that is `reverted` with `error`, as the relayer would leave it. */
  async function revertedJob(
    s: PoolSetup,
    functionName: "executeChange" | "proposeChange" | "cancelChange",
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
        functionName === "executeChange"
          ? [keccak256(stringToBytes("x"))]
          : functionName === "cancelChange"
            ? [
                keccak256(stringToBytes("x")),
                { signer: s.pool, nonce: 1n, deadline: 1n, signature: "0x00" },
              ]
            : [0, "0x", []],
      koperasiId: s.koperasiId,
    });
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "reverted", lastError: error })
      .where(eq(relayerJobs.id, job.id));
    return job;
  }
  /** A change in `signing` made to look like one that is `status`, waiting on `job` for its call. */
  async function stubbed(
    s: PoolSetup,
    status: "proposing" | "pending" | "executing" | "cancelling",
    column?: "proposeJobId" | "executeJobId" | "cancelJobId",
    jobId?: string,
    body: unknown = { kind: "SetWithdrawalAccount" },
  ): Promise<Created> {
    const change = await created(s, body);
    await flow.t.admin
      .update(poolChanges)
      .set({
        status,
        changeId: keccak256(stringToBytes(`stub:${change.id}`)),
        // Due, except for one that waits: the sweeper must leave that one alone.
        executableAt: new Date(
          status === "pending"
            ? FLOW_NOW_MS + 30 * 86_400_000
            : FLOW_NOW_MS - 60_000,
        ),
        ...(column && jobId ? { [column]: jobId } : {}),
      })
      .where(eq(poolChanges.id, change.id));
    return change;
  }
  /** A withdrawal asked for and signed through the routes, waiting in the pool. */
  async function requestedWithdrawal(s: PoolSetup): Promise<string> {
    const asked = await flow.t.call(
      s.managerDid,
      "POST",
      `/koperasi/${s.koperasiId}/withdrawals`,
      { amount: AMOUNT },
    );
    expect(asked.status).toBe(201);
    const { id } = await json<{ id: string }>(asked);
    const path = `/koperasi/${s.koperasiId}/withdrawals/${id}`;
    expect((await approve(s.managerDid, s.managerKey, path)).status).toBe(202);
    expect((await approve(s.supervisorDid, s.supervisorKey, path)).status).toBe(
      202,
    );
    await flow.drainAll();
    return id;
  }
  const withdrawalStatus = async (id: string): Promise<string | undefined> =>
    (
      await flow.t.db
        .select({ status: withdrawals.status })
        .from(withdrawals)
        .where(eq(withdrawals.id, id))
    )[0]?.status;
  async function stubWithdrawal(
    s: PoolSetup,
    status: "executing" | "paying_out" | "paid",
  ): Promise<string> {
    const [made] = await flow.t.admin
      .insert(withdrawals)
      .values({
        koperasiId: s.koperasiId,
        amount: 1000,
        payoutRef: keccak256(stringToBytes(`stub:${crypto.randomUUID()}`)),
        accountRef: zeroHash,
        status,
        requestedBy: await flow.t.userId(s.managerDid),
      })
      .returning({ id: withdrawals.id });
    if (!made) throw new Error("no stub withdrawal");
    return made.id;
  }
  const setWithdrawal = (id: string, status: "paid") =>
    flow.t.admin
      .update(withdrawals)
      .set({ status })
      .where(eq(withdrawals.id, id));

  it("adds a signer after 72 hours, and the new signer then signs a withdrawal", async () => {
    const s = await funded();
    const member = await newMember(s, "manager");
    const change = await created(s, {
      kind: "AddSigner",
      userId: member.userId,
      role: "manager",
    });
    expect(change).toMatchObject({ kind: "AddSigner", status: "signing" });
    const stored = await row(change.id);
    expect(stored.params).toEqual({ userId: member.userId, role: "manager" });
    expect(stored.payload).toMatch(/^0x[0-9a-f]+$/);

    // The manager signs; with one signature the governance call is not queued.
    const first = await signProposal(s, change.id, "manager");
    expect(first.status).toBe(202);
    expect(await json<{ jobId: string | null }>(first)).toEqual({
      jobId: null,
    });
    expect(await statusOf(change.id)).toBe("signing");
    const detail = await flow.t.call(
      s.officerDid,
      "GET",
      `${base(s)}/${change.id}`,
    );
    expect((await json<{ signing: unknown }>(detail)).signing).toEqual({
      manager: "signed",
      supervisor: "pending",
      cancel: "pending",
    });

    const second = await signProposal(s, change.id, "supervisor");
    expect(second.status).toBe(202);
    const { jobId } = await json<{ jobId: string }>(second);
    const [job] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    expect(job).toMatchObject({
      kind: "proposeChange",
      sender: "relayer",
      functionName: "proposeChange",
      idempotencyKey: `change-propose:${change.id}`,
      koperasiId: s.koperasiId,
    });
    expect(job?.toAddress.toLowerCase()).toBe(s.governance.toLowerCase());
    const signatures = await flow.t.db
      .select()
      .from(poolSignedApprovals)
      .where(eq(poolSignedApprovals.subjectId, change.id));
    expect(signatures.map((x) => x.consumedByJobId)).toEqual([jobId, jobId]);
    expect(await row(change.id)).toMatchObject({
      status: "proposing",
      proposeJobId: jobId,
    });
    // Nothing moved before the chain confirmed.
    expect(await roleOf(s, member.address)).toBe(0);

    await flow.drainAll();
    const waiting = await row(change.id);
    expect(waiting.status).toBe("pending");
    const onChain = await pendingOnChain(s, waiting.changeId ?? "");
    expect(onChain[0]).toBe(0);
    expect(onChain[1]).toBe(waiting.payload);
    expect(waiting.executableAt?.getTime()).toBe(Number(onChain[2]) * 1000);
    // The officer, the manager, the supervisor and the member who is to be added are told.
    const proposedNotices = await noticesOf(s, "change_proposed");
    expect(proposedNotices).toHaveLength(4);
    expect(proposedNotices[0]?.payload).toEqual({
      koperasiId: s.koperasiId,
      subjectId: change.id,
      kind: "change_proposed",
      executableAt: waiting.executableAt?.toISOString(),
      message: expect.any(String),
    });

    // Before 72 hours the sweeper leaves it alone.
    expect(await sweep()).toMatchObject({ change_executions: 0 });
    await flow.advanceDays(2);
    expect(await sweep()).toMatchObject({ change_executions: 0 });
    expect(await statusOf(change.id)).toBe("pending");
    expect(await roleOf(s, member.address)).toBe(0);

    await flow.advanceDays(1);
    const day = await sweep();
    expect(day).toMatchObject({ change_executions: 1 });
    const executing = await row(change.id);
    expect(executing.status).toBe("executing");
    const [executeJob] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, executing.executeJobId ?? ""));
    expect(executeJob).toMatchObject({
      kind: "executeChange",
      idempotencyKey: `change-exec:${change.id}`,
    });
    // Sweeping again queues nothing twice.
    expect(await sweep()).toMatchObject({ change_executions: 0 });

    await flow.drainAll();
    expect(await statusOf(change.id)).toBe("executed");
    expect(await roleOf(s, member.address)).toBe(2);
    expect(await noticesOf(s, "change_executed")).toHaveLength(4);
    // The delayed change moved no cash: the escrow follows the pool's idle cash.
    expect(await escrowOf(s)).toBe(fromUnits(await flow.idleCash(s.pool)));
    expect(await escrowOf(s)).toBe(CASH);

    // Staff read it, without the wallet that was added.
    for (const did of [s.officerDid, s.managerDid, s.supervisorDid]) {
      const read = await flow.t.call(did, "GET", `${base(s)}/${change.id}`);
      expect(read.status).toBe(200);
      const text = await read.text();
      expect(text.toLowerCase()).not.toContain(member.address.toLowerCase());
      expect(ChangeDetail.parse(JSON.parse(text))).toMatchObject({
        id: change.id,
        kind: "AddSigner",
        params: { userId: member.userId, role: "manager" },
        status: "executed",
        lastError: null,
        signing: { manager: "signed", supervisor: "signed", cancel: "pending" },
      });
    }

    // The new manager signs a withdrawal's request with the supervisor.
    const asked = await flow.t.call(
      member.did,
      "POST",
      `/koperasi/${s.koperasiId}/withdrawals`,
      { amount: AMOUNT },
    );
    expect(asked.status).toBe(201);
    const { id: withdrawalId } = await json<{ id: string }>(asked);
    const path = `/koperasi/${s.koperasiId}/withdrawals/${withdrawalId}`;
    expect((await approve(member.did, member.key, path)).status).toBe(202);
    expect((await approve(s.supervisorDid, s.supervisorKey, path)).status).toBe(
      202,
    );
    await flow.drainAll();
    const [withdrawal] = await flow.t.db
      .select()
      .from(withdrawals)
      .where(eq(withdrawals.id, withdrawalId));
    expect(withdrawal?.status).toBe("pending");
  });

  it("refuses the signer a removal is about to cancel it, before the chain, and removes it later", async () => {
    const s = await funded();
    const officer = await addedSigner(s, "officer");
    const removal = await proposed(s, {
      kind: "RemoveSigner",
      userId: officer.userId,
    });
    const stored = await row(removal.id);
    expect(stored.params).toEqual({ userId: officer.userId });

    const path = `${base(s)}/${removal.id}/cancel`;
    const prepared = await flow.t.call(officer.did, "POST", `${path}/prepare`);
    expect(prepared.status).toBe(422);
    expect(await json(prepared)).toEqual({ error: "APPROVAL_SIGNER_MISMATCH" });
    const signed = await flow.t.call(officer.did, "POST", `${path}/sign`, {
      nonce: "1",
      signature: "0x00",
    });
    expect(signed.status).toBe(422);
    // Nothing went on chain.
    expect(await statusOf(removal.id)).toBe("pending");
    expect(await row(removal.id)).toMatchObject({ cancelJobId: null });
    expect(
      await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.kind, "cancelChange")),
    ).toHaveLength(0);

    // Any other signer may cancel it, and the removal does not happen.
    const done = await cancel(s, removal.id, "manager");
    expect(done.status).toBe(202);
    expect(await statusOf(removal.id)).toBe("cancelling");
    await flow.drainAll();
    expect(await statusOf(removal.id)).toBe("cancelled");
    const gone = await pendingOnChain(s, stored.changeId ?? "");
    expect(gone[2]).toBe(0n);
    expect(await roleOf(s, officer.address)).toBe(1);
    expect(await noticesOf(s, "change_cancelled")).toHaveLength(4);
    // A cancelled change is no longer there to execute.
    await flow.advanceDays(3);
    expect(await sweep()).toMatchObject({ change_executions: 0 });

    const again = await proposed(s, {
      kind: "RemoveSigner",
      userId: officer.userId,
    });
    await executed(again.id);
    expect(await roleOf(s, officer.address)).toBe(0);
  });

  it("queues the changes due together in the order the governance made them due, a removal before an addition", async () => {
    const s = await funded();
    const leaving = await addedSigner(s, "manager");
    const joining = await newMember(s, "officer");
    // The addition is proposed first, and both fall due at the same instant.
    const addition = await proposed(s, {
      kind: "AddSigner",
      userId: joining.userId,
      role: "officer",
    });
    const removal = await proposed(s, {
      kind: "RemoveSigner",
      userId: leaving.userId,
    });
    await flow.advanceDays(3);
    const due = new Date(FLOW_NOW_MS - 60_000);
    await flow.t.admin
      .update(poolChanges)
      .set({ executableAt: due })
      .where(inArray(poolChanges.id, [addition.id, removal.id]));
    expect(await sweep()).toMatchObject({ change_executions: 2 });
    const jobTime = async (id: string): Promise<number> => {
      const { executeJobId } = await row(id);
      const [job] = await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.id, executeJobId ?? ""));
      return job?.createdAt.getTime() ?? Number.NaN;
    };
    expect(await jobTime(removal.id)).toBeLessThan(await jobTime(addition.id));
  });

  it("refuses to remove the last signer of a role with 400, and keeps one that can go", async () => {
    const s = await funded();
    const manager = await flow.t.userId(s.managerDid);
    const sole = await create(s, { kind: "RemoveSigner", userId: manager });
    expect(sole.status).toBe(400);
    expect(await json(sole)).toEqual({ error: "INVALID_REQUEST" });
    const supervisor = await flow.t.userId(s.supervisorDid);
    expect(
      (await create(s, { kind: "RemoveSigner", userId: supervisor })).status,
    ).toBe(400);
    // With a second manager on chain either may go.
    const second = await addedSigner(s, "manager");
    expect(
      (await create(s, { kind: "RemoveSigner", userId: second.userId })).status,
    ).toBe(201);
    // A proposal that was fine when asked for is refused again when it is signed after the other went.
    const removeFirst = await created(s, {
      kind: "RemoveSigner",
      userId: manager,
    });
    const removeSecond = await proposed(s, {
      kind: "RemoveSigner",
      userId: second.userId,
    });
    await executed(removeSecond.id);
    const prepared = await flow.t.call(
      s.managerDid,
      "POST",
      `${base(s)}/${removeFirst.id}/prepare`,
    );
    expect(prepared.status).toBe(409);
    expect(await json(prepared)).toEqual({ error: "STALE_DATA" });
  });

  it("rejects at once a change the governance refuses for a reason that waiting does not cure", async () => {
    const s = await funded();
    const member = await newMember(s, "officer");
    // Two changes add the same member: the second cannot run once the first has.
    const body = { kind: "AddSigner", userId: member.userId, role: "officer" };
    const first = await proposed(s, body);
    const second = await proposed(s, body);
    await flow.advanceDays(3);
    expect(await sweep()).toMatchObject({ change_executions: 2 });
    expect(await flow.drainRaw()).toMatchObject({ reverted: 1 });
    expect(await roleOf(s, member.address)).toBe(1);
    expect(await sweep()).toMatchObject({
      change_reverts: 1,
      change_executions: 0,
    });
    const settled = await Promise.all([row(first.id), row(second.id)]);
    expect(settled.map((x) => x.status).sort()).toEqual([
      "executed",
      "rejected",
    ]);
    expect(settled.find((x) => x.status === "rejected")).toMatchObject({
      lastError: "SignerAlreadyRegistered",
      executeReverts: 0,
    });
  });

  it("rejects a change on the third execution that reverts for no reason the governance names", async () => {
    const s = await funded();
    for (const [reverts, status] of [
      [1, "pending"],
      [2, "rejected"],
    ] as const) {
      const job = await revertedJob(s, "executeChange", "TransactionReverted");
      const change = await stubbed(s, "executing", "executeJobId", job.id);
      await flow.t.admin
        .update(poolChanges)
        .set({ executeReverts: reverts })
        .where(eq(poolChanges.id, change.id));
      await flow.t.admin
        .update(poolChanges)
        .set({ executableAt: new Date(FLOW_NOW_MS + 30 * 86_400_000) })
        .where(eq(poolChanges.id, change.id));
      expect(await sweep()).toMatchObject({ change_reverts: 1 });
      expect(await row(change.id)).toMatchObject({
        status,
        executeReverts: reverts + 1,
        lastError: "TransactionReverted",
      });
    }
  });

  it("keeps a due withdrawal waiting while a payout destination change executes, and sends it after", async () => {
    const s = await funded();
    const asked = await requestedWithdrawal(s);
    const change = await stubbed(s, "executing", undefined, undefined, {
      kind: "SetOffRamp",
      address: privateKeyToAccount(generatePrivateKey()).address,
    });
    await flow.advanceDays(3);
    expect(await sweep()).toMatchObject({ withdrawal_executions: 0 });
    expect(await withdrawalStatus(asked)).toBe("pending");
    await flow.t.admin
      .update(poolChanges)
      .set({ status: "executed" })
      .where(eq(poolChanges.id, change.id));
    expect(await sweep()).toMatchObject({ withdrawal_executions: 1 });
    expect(await withdrawalStatus(asked)).toBe("executing");
    // Once the relayer sends it, the cash moves from the escrow to the koperasi's account.
    await flow.drainAll();
    expect(await withdrawalStatus(asked)).toBe("paid");
    expect(await escrowOf(s)).toBe(fromUnits(await flow.idleCash(s.pool)));
    expect(await escrowOf(s)).toBe(CASH - AMOUNT);
    await assertLedgerConsistent(flow.t.db);
  });

  it("voids what a removed signer signed and no job carries", async () => {
    const s = await funded();
    const second = await addedSigner(s, "manager");
    // The second manager signs a proposal; the supervisor has not.
    const open = await created(s, { kind: "SetParams", params: PARAMS });
    expect(
      (await approve(second.did, second.key, `${base(s)}/${open.id}`)).status,
    ).toBe(202);
    const removal = await proposed(s, {
      kind: "RemoveSigner",
      userId: second.userId,
    });
    await executed(removal.id);
    const [kept] = await flow.t.db
      .select()
      .from(poolSignedApprovals)
      .where(eq(poolSignedApprovals.subjectId, open.id));
    const removalRow = await row(removal.id);
    expect(kept?.consumedByJobId).toBe(removalRow.executeJobId);
    // The supervisor's signature no longer completes the proposal; the manager's slot is free again.
    const lone = await signProposal(s, open.id, "supervisor");
    expect(await json(lone)).toEqual({ jobId: null });
    const done = await signProposal(s, open.id, "manager");
    expect(done.status).toBe(202);
    expect(await statusOf(open.id)).toBe("proposing");
    await flow.drainAll();
    expect(await statusOf(open.id)).toBe("pending");
  });

  it("signs a proposal in the slot the wallet holds on chain for a user who is both manager and supervisor in the database", async () => {
    const s = await funded();
    await flow.t.admin.insert(koperasiMembers).values({
      userId: await flow.t.userId(s.supervisorDid),
      koperasiId: s.koperasiId,
      role: "koperasi_manager",
      status: "active",
    });
    const change = await created(s, { kind: "SetParams", params: PARAMS });
    // The user is first in the rows as a manager, but the wallet is the supervisor's on chain.
    expect((await signProposal(s, change.id, "supervisor")).status).toBe(202);
    const done = await signProposal(s, change.id, "manager");
    expect(done.status).toBe(202);
    expect(await json(done)).toMatchObject({ jobId: expect.any(String) });
    expect(await statusOf(change.id)).toBe("proposing");
  });

  it("sets the parameters at the contract's bounds, and refuses any outside them with 400", async () => {
    const s = await funded();
    const bad: Record<string, unknown>[] = [
      { aprBps: [3601, 0, 0] },
      { aprBps: [-1, 0, 0] },
      { aprBps: [1.5, 0, 0] },
      { aprBps: [0, 0] },
      { aprBps: [0, 0, 0, 0] },
      { maxLoanBps: 0 },
      { maxLoanBps: 10_001 },
      { singleApprovalLimit: 0 },
      { singleApprovalLimit: 1.5 },
      { maxOverrideBps: 9999 },
      { maxOverrideBps: 65_536 },
      { withdrawDelay: 299 },
      { withdrawDelay: 2 ** 32 },
      { serviceFeeBps: 1 },
      { serviceFeeBps: 2001 },
      { serviceFeeBps: "0" },
      { extra: 1 },
    ];
    for (const patch of bad) {
      const response = await create(s, {
        kind: "SetParams",
        params: { ...PARAMS, ...patch },
      });
      expect(response.status, JSON.stringify(patch)).toBe(400);
    }
    for (const body of [
      { kind: "SetParams" },
      { kind: "SetParams", params: { aprBps: [1, 1, 1] } },
      { kind: "Nope" },
      { kind: "SetParams", params: PARAMS, extra: 1 },
      { kind: "SetWithdrawalAccount", params: {} },
    ]) {
      expect((await create(s, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(await flow.t.db.select().from(poolChanges)).toHaveLength(0);

    const low = await proposed(s, { kind: "SetParams", params: PARAMS });
    const read = await flow.t.call(s.officerDid, "GET", `${base(s)}/${low.id}`);
    expect(await json(read)).toMatchObject({
      kind: "SetParams",
      params: PARAMS,
    });
    await executed(low.id);
    expect(await onChainParams(s)).toEqual({
      aprBps: [0, 1, 3600],
      maxLoanBps: 10_000,
      singleApprovalLimit: toUnits(7_500_000),
      maxOverrideBps: 10_000,
      withdrawDelay: 300,
      serviceFeeBps: 0,
    });

    const other = {
      aprBps: [3600, 3600, 3600],
      maxLoanBps: 1,
      singleApprovalLimit: 1,
      maxOverrideBps: 65_535,
      withdrawDelay: 4_294_967_295,
      serviceFeeBps: 0,
    };
    const high = await proposed(s, { kind: "SetParams", params: other });
    await executed(high.id);
    expect(await onChainParams(s)).toEqual({
      ...other,
      singleApprovalLimit: toUnits(1),
    });
  });

  it("changes the off-ramp, and refuses a pool, zero and a malformed address with 400", async () => {
    const s = await funded();
    const stranger = await flow.provision(`ch-other-${++counter}`);
    for (const address of [
      s.pool,
      stranger.pool,
      "0x0000000000000000000000000000000000000000",
      "0x1234",
      "nope",
      42,
    ]) {
      const response = await create(s, { kind: "SetOffRamp", address });
      expect(response.status, String(address)).toBe(400);
    }
    const before = await onChainOffRamp(s);
    const target = privateKeyToAccount(generatePrivateKey()).address;
    const change = await proposed(s, { kind: "SetOffRamp", address: target });
    expect(await onChainOffRamp(s)).toBe(before);
    await executed(change.id);
    expect(await onChainOffRamp(s)).toBe(getAddress(target));
  });

  it("holds an off-ramp change while a withdrawal is paying out, and a withdrawal account change while one executes", async () => {
    const s = await funded();
    const target = privateKeyToAccount(generatePrivateKey()).address;
    const offRamp = await proposed(s, { kind: "SetOffRamp", address: target });
    const account = await proposed(s, { kind: "SetWithdrawalAccount" });
    const paying = await stubWithdrawal(s, "paying_out");
    await flow.advanceDays(3);

    // Paying out strands the off-ramp, not the account: only that change waits.
    expect(await sweep()).toMatchObject({ change_executions: 1 });
    expect(await statusOf(offRamp.id)).toBe("pending");
    expect(await statusOf(account.id)).toBe("executing");
    await flow.drainAll();
    expect(await statusOf(account.id)).toBe("executed");

    expect(await sweep()).toMatchObject({ change_executions: 0 });
    await setWithdrawal(paying, "paid");
    const executing = await stubWithdrawal(s, "executing");
    // An execution in flight holds the off-ramp change too.
    expect(await sweep()).toMatchObject({ change_executions: 0 });
    expect(await statusOf(offRamp.id)).toBe("pending");
    await setWithdrawal(executing, "paid");
    expect(await sweep()).toMatchObject({ change_executions: 1 });
    await flow.drainAll();
    expect(await statusOf(offRamp.id)).toBe("executed");
    expect(await onChainOffRamp(s)).toBe(getAddress(target));
    // The stubbed withdrawals moved no cash: the escrow still mirrors the pool.
    expect(await escrowOf(s)).toBe(fromUnits(await flow.idleCash(s.pool)));
    await assertLedgerConsistent(flow.t.db);
  });

  /** The borrower agrees to the terms of the application, which queues the disbursement. */
  const agree = (applied: Applied) =>
    flow.t.call(applied.did, "POST", flow.appPath(applied, "/terms"), {
      agree: true,
      askedForOtherFees: false,
    });
  const jobStatuses = async (kind: string): Promise<string[]> =>
    (
      await flow.t.db
        .select({ status: relayerJobs.status })
        .from(relayerJobs)
        .where(eq(relayerJobs.kind, kind))
    ).map((job) => job.status);
  /** Drains until the handler of `stopAfter` has run: the jobs that follow it stay queued. */
  function drainUntil(stopAfter: JobKind): ReturnType<typeof drain> {
    const handlers = createHandlerRegistry();
    registerJobHandlers(handlers, chain.deployments, flow.t.clock);
    const stop = new AbortController();
    const inner = handlers.get(stopAfter);
    if (!inner) throw new Error(`no handler for ${stopAfter}`);
    handlers.set(stopAfter, async (tx, job, receipt) => {
      await inner(tx, job, receipt);
      stop.abort();
    });
    return drain({
      db: flow.t.db,
      clients: flow.clients,
      clock: flow.t.clock,
      handlers,
      signal: stop.signal,
      receiptPollMs: 50,
    });
  }

  it("holds an off-ramp change until the burn of a loan payout is confirmed", async () => {
    const { applied } = await flow.approvedLoan("ch-loan-payout", CASH);
    const target = privateKeyToAccount(generatePrivateKey()).address;
    const change = await proposed(applied, {
      kind: "SetOffRamp",
      address: target,
    });
    // Due as far as the database goes: only the loan's payout holds it now.
    await flow.t.admin
      .update(poolChanges)
      .set({ executableAt: new Date(FLOW_NOW_MS - 1) })
      .where(eq(poolChanges.id, change.id));

    // The disbursement is queued and the loan still approved.
    expect((await agree(applied)).status).toBe(202);
    await drainUntil("confirmTerms");
    expect(await jobStatuses("disburse")).toEqual(["queued"]);
    expect(await sweep()).toMatchObject({ change_executions: 0 });
    expect(await statusOf(change.id)).toBe("pending");

    // Disbursed, the burn not yet sent: the tokens sit at the old off-ramp.
    await drainUntil("disburse");
    expect(await jobStatuses("burnFrom")).toEqual(["queued"]);
    expect(await sweep()).toMatchObject({ change_executions: 0 });
    expect(await statusOf(change.id)).toBe("pending");

    // The burn confirms, and the change runs.
    await flow.drainAll();
    expect(await jobStatuses("burnFrom")).toEqual(["confirmed"]);
    await flow.advanceDays(3);
    expect(await sweep()).toMatchObject({ change_executions: 1 });
    await flow.drainAll();
    expect(await statusOf(change.id)).toBe("executed");
    expect(await onChainOffRamp(applied)).toBe(getAddress(target));
    // The loan was paid out and burned before the change: the books follow the pool.
    expect(await escrowOf(applied)).toBe(
      fromUnits(await flow.idleCash(applied.pool)),
    );
    await assertLedgerConsistent(flow.t.db);
  });

  it("answers a disbursement retry with 409 while an off-ramp change executes", async () => {
    const { applied } = await flow.approvedLoan("ch-loan-retry", CASH);
    expect((await agree(applied)).status).toBe(202);
    const pauser = poolPauser(chain, flow.clients.public);
    await pauser.pause(applied.pool);
    expect(await flow.drainRaw()).toMatchObject({ reverted: 1 });
    await pauser.unpause(applied.pool);

    const change = await stubbed(applied, "executing", undefined, undefined, {
      kind: "SetOffRamp",
      address: privateKeyToAccount(generatePrivateKey()).address,
    });
    const retry = () =>
      flow.t.call(
        ADMIN_DID,
        "POST",
        `/admin/applications/${applied.applicationId}/retry-disbursement`,
      );
    const held = await retry();
    expect(held.status).toBe(409);
    expect(await json(held)).toEqual({ error: "INVALID_STATUS" });
    expect(await jobStatuses("disburse")).toEqual(["reverted"]);

    await flow.t.admin
      .update(poolChanges)
      .set({ status: "executed" })
      .where(eq(poolChanges.id, change.id));
    expect((await retry()).status).toBe(202);
    expect(await jobStatuses("disburse")).toHaveLength(2);
  });

  it("holds a withdrawal account change while a withdrawal executes", async () => {
    const s = await funded();
    const account = await proposed(s, { kind: "SetWithdrawalAccount" });
    const executing = await stubWithdrawal(s, "executing");
    await flow.advanceDays(3);
    expect(await sweep()).toMatchObject({ change_executions: 0 });
    expect(await statusOf(account.id)).toBe("pending");
    await setWithdrawal(executing, "paid");
    expect(await sweep()).toMatchObject({ change_executions: 1 });
    expect(await escrowOf(s)).toBe(fromUnits(await flow.idleCash(s.pool)));
    await assertLedgerConsistent(flow.t.db);
  });

  it("makes a new withdrawal account version that turns active only when the change runs, and blocks a withdrawal asked for before it", async () => {
    const s = await funded();
    const commitments = () =>
      flow.t.db
        .select()
        .from(koperasiCommitments)
        .where(eq(koperasiCommitments.koperasiId, s.koperasiId));
    const first = await onChainAccount(s);
    expect(await commitments()).toMatchObject([
      { version: 1, active: true, commitment: first },
    ]);

    const change = await proposed(s, { kind: "SetWithdrawalAccount" });
    const [v1, v2] = (await commitments()).sort(
      (a, b) => a.version - b.version,
    );
    expect(v2).toMatchObject({ version: 2, active: false });
    expect(v1).toMatchObject({ version: 1, active: true });
    expect((await row(change.id)).payload).toBe(
      `0x${(v2?.commitment ?? "").slice(2)}`,
    );
    // Nothing is shown of the ref: it is for the chain.
    const read = await flow.t.call(
      s.officerDid,
      "GET",
      `${base(s)}/${change.id}`,
    );
    expect(await json(read)).toMatchObject({
      kind: "SetWithdrawalAccount",
      params: {},
    });

    // A withdrawal asked for two days in, which the pool lets run after the change does.
    await flow.advanceDays(2);
    const asked = await flow.t.call(
      s.managerDid,
      "POST",
      `/koperasi/${s.koperasiId}/withdrawals`,
      { amount: AMOUNT },
    );
    expect(asked.status).toBe(201);
    const { id: withdrawalId } = await json<{ id: string }>(asked);
    const path = `/koperasi/${s.koperasiId}/withdrawals/${withdrawalId}`;
    expect((await approve(s.managerDid, s.managerKey, path)).status).toBe(202);
    expect((await approve(s.supervisorDid, s.supervisorKey, path)).status).toBe(
      202,
    );
    await flow.drainAll();

    await flow.advanceDays(1);
    expect(await sweep()).toMatchObject({
      change_executions: 1,
      withdrawal_executions: 0,
    });
    await flow.drainAll();
    expect(await statusOf(change.id)).toBe("executed");
    expect(await onChainAccount(s)).toBe(v2?.commitment);
    const after = (await commitments()).sort((a, b) => a.version - b.version);
    expect(after.map((x) => [x.version, x.active])).toEqual([
      [1, false],
      [2, true],
    ]);

    // The withdrawal's execution now reverts: the account it was asked for is gone.
    await flow.advanceDays(2);
    expect(await sweep()).toMatchObject({ withdrawal_executions: 1 });
    expect(await flow.drainRaw()).toMatchObject({ reverted: 1 });
    expect(await sweep()).toMatchObject({ withdrawal_reverts: 1 });
    const [blocked] = await flow.t.db
      .select()
      .from(withdrawals)
      .where(eq(withdrawals.id, withdrawalId));
    expect(blocked).toMatchObject({
      status: "blocked",
      lastError: "WithdrawalAccountChanged",
    });
    // The blocked withdrawal still holds its cash in the pool until it is cancelled.
    expect(await escrowOf(s)).toBe(
      fromUnits(await flow.idleCash(s.pool)) + AMOUNT,
    );
    expect(
      (await approve(s.officerDid, s.officerKey, `${path}/cancel`)).status,
    ).toBe(202);
    await flow.drainAll();
    expect(await escrowOf(s)).toBe(fromUnits(await flow.idleCash(s.pool)));
    expect(await escrowOf(s)).toBe(CASH);
  });

  it("supersedes a change when a recovery runs, and holds the payout destination for the cooldown", async () => {
    const s = await funded();
    const target = privateKeyToAccount(generatePrivateKey()).address;
    const change = await proposed(s, { kind: "SetOffRamp", address: target });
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
    const sameSigners = {
      officers: [privateKeyToAccount(s.officerKey).address],
      managers: [privateKeyToAccount(s.managerKey).address],
      supervisors: [privateKeyToAccount(s.supervisorKey).address],
    };
    await flow.clients.public.waitForTransactionReceipt({
      hash: await wallet.writeContract({
        address: s.governance,
        abi: poolGovernanceAbi,
        functionName: "proposeRecovery",
        args: [sameSigners],
      }),
    });
    await flow.advanceDays(7);
    await flow.clients.public.waitForTransactionReceipt({
      hash: await flow.clients.wallets.relayer.writeContract({
        address: s.governance,
        abi: poolGovernanceAbi,
        functionName: "executeRecovery",
      }),
    });

    // The change was proposed by the signers the recovery replaced: the governance refuses it.
    expect(await sweep()).toMatchObject({ change_executions: 1 });
    expect(await flow.drainRaw()).toMatchObject({ reverted: 1 });
    expect(await sweep()).toMatchObject({ change_reverts: 1 });
    expect(await row(change.id)).toMatchObject({
      status: "superseded",
      lastError: "StaleChange",
    });
    expect(await noticesOf(s, "change_superseded")).toHaveLength(3);
    // It is not queued again.
    expect(await sweep()).toMatchObject({ change_executions: 0 });

    // The payout destination is frozen for a while; the rest is not.
    for (const body of [
      { kind: "SetOffRamp", address: target },
      { kind: "SetWithdrawalAccount" },
    ]) {
      const response = await create(s, body);
      expect(response.status).toBe(409);
      expect(await json(response)).toEqual({ error: "RECOVERY_COOLDOWN" });
    }
    expect(
      (await create(s, { kind: "SetParams", params: PARAMS })).status,
    ).toBe(201);
    await flow.advanceDays(7);
    expect(
      (await create(s, { kind: "SetOffRamp", address: target })).status,
    ).toBe(201);
    expect((await create(s, { kind: "SetWithdrawalAccount" })).status).toBe(
      201,
    );
  });

  it("checks what a change needs when it is asked for, and again when it is signed", async () => {
    const s = await funded();
    const member = await newMember(s, "officer");
    const noWallet = await newMember(s, "officer", false);
    const stranger = await flow.provision(`ch-other-${++counter}`);
    const otherKoperasi = await flow.t.userId(stranger.officerDid);
    const officerId = await flow.t.userId(s.officerDid);
    const cases: [unknown, number, string?][] = [
      // Not that role in this koperasi, a user of another koperasi, nobody.
      [{ kind: "AddSigner", userId: member.userId, role: "manager" }, 400],
      [{ kind: "AddSigner", userId: otherKoperasi, role: "officer" }, 400],
      [
        { kind: "AddSigner", userId: crypto.randomUUID(), role: "officer" },
        400,
      ],
      [{ kind: "AddSigner", userId: member.userId, role: "none" }, 400],
      // A member without a wallet cannot sign.
      [
        { kind: "AddSigner", userId: noWallet.userId, role: "officer" },
        422,
        "SIGNER_WALLET_MISSING",
      ],
      // Already a signer on chain.
      [{ kind: "AddSigner", userId: officerId, role: "officer" }, 400],
      // Not a signer on chain, no wallet, or nobody.
      [{ kind: "RemoveSigner", userId: member.userId }, 400],
      [{ kind: "RemoveSigner", userId: noWallet.userId }, 400],
      [{ kind: "RemoveSigner", userId: crypto.randomUUID() }, 400],
    ];
    for (const [body, status, code] of cases) {
      const response = await create(s, body);
      expect(response.status, JSON.stringify(body)).toBe(status);
      if (code) expect(await json(response)).toEqual({ error: code });
    }
    expect(await flow.t.db.select().from(poolChanges)).toHaveLength(0);

    // Two changes add the same member; the first is signed after the second ran.
    const stale = await created(s, {
      kind: "AddSigner",
      userId: member.userId,
      role: "officer",
    });
    const quick = await proposed(s, {
      kind: "AddSigner",
      userId: member.userId,
      role: "officer",
    });
    await executed(quick.id);
    expect(await roleOf(s, member.address)).toBe(1);
    const path = `${base(s)}/${stale.id}`;
    const prepared = await flow.t.call(s.managerDid, "POST", `${path}/prepare`);
    expect(prepared.status).toBe(409);
    expect(await json(prepared)).toEqual({ error: "STALE_DATA" });
    const signed = await flow.t.call(s.managerDid, "POST", `${path}/sign`, {
      nonce: "1",
      signature: "0x00",
    });
    expect(signed.status).toBe(409);
    expect(await statusOf(stale.id)).toBe("signing");
  });

  it("proposes and cancels while the pool is paused, and executes only once it runs again", async () => {
    const s = await funded();
    const pauser = poolPauser(chain, flow.clients.public);
    await pauser.pause(s.pool);
    // Proposing is not pause-gated.
    const first = await proposed(s, { kind: "SetParams", params: PARAMS });
    const second = await proposed(s, {
      kind: "SetOffRamp",
      address: privateKeyToAccount(generatePrivateKey()).address,
    });
    await flow.advanceDays(3);
    expect(await sweep()).toMatchObject({ change_executions: 0 });
    expect(await statusOf(first.id)).toBe("pending");

    // Neither is a cancellation.
    expect((await cancel(s, second.id, "supervisor")).status).toBe(202);
    await flow.drainAll();
    expect(await statusOf(second.id)).toBe("cancelled");

    await pauser.unpause(s.pool);
    expect(await sweep()).toMatchObject({ change_executions: 1 });
    await flow.drainAll();
    expect(await statusOf(first.id)).toBe("executed");
  });

  it("keeps no signature of a cancellation refused because the change moved on", async () => {
    const s = await funded();
    const change = await proposed(s, { kind: "SetWithdrawalAccount" });
    const path = `${base(s)}/${change.id}/cancel`;
    const prepared = await flow.t.call(s.officerDid, "POST", `${path}/prepare`);
    expect(prepared.status).toBe(200);
    const body = await json<PreparedBody>(prepared);
    const snapshot = await row(change.id);
    await flow.t.admin
      .update(poolChanges)
      .set({ status: "executing" })
      .where(eq(poolChanges.id, change.id));
    await expect(
      signChangeCancel(
        {
          db: flow.t.db,
          config: { chain: flow.chainConfig } as ChangeContext["config"],
          clock: flow.t.clock,
          client: flow.clients.public,
        },
        {
          change: snapshot,
          userId: await flow.t.userId(s.officerDid),
          nonce: body.nonce,
          signature: await signRaw(s.officerKey, body),
        },
      ),
    ).rejects.toMatchObject({ status: 409, code: "INVALID_STATUS" });
    expect(
      await flow.t.db
        .select()
        .from(poolSignedApprovals)
        .where(
          and(
            eq(poolSignedApprovals.subjectId, change.id),
            eq(poolSignedApprovals.action, "CancelChange"),
          ),
        ),
    ).toHaveLength(0);
  });

  it("cancels only a pending change", async () => {
    const s = await funded();
    const change = await created(s, { kind: "SetParams", params: PARAMS });
    // Still being signed: there is nothing on chain to cancel.
    for (const rest of ["prepare", "sign"]) {
      const response = await flow.t.call(
        s.officerDid,
        "POST",
        `${base(s)}/${change.id}/cancel/${rest}`,
        { nonce: "1", signature: "0x00" },
      );
      expect(response.status, rest).toBe(409);
    }
    expect((await signProposal(s, change.id, "manager")).status).toBe(202);
    expect((await signProposal(s, change.id, "supervisor")).status).toBe(202);
    // Proposing, not yet pending.
    const early = await flow.t.call(
      s.officerDid,
      "POST",
      `${base(s)}/${change.id}/cancel/prepare`,
    );
    expect(early.status).toBe(409);
    await flow.drainAll();
    expect((await cancel(s, change.id)).status).toBe(202);
    await flow.drainAll();
    expect(await statusOf(change.id)).toBe("cancelled");
    const late = await flow.t.call(
      s.officerDid,
      "POST",
      `${base(s)}/${change.id}/cancel/prepare`,
    );
    expect(late.status).toBe(409);
    // Cancelling is not asked of a second signer once one has signed.
    expect(await json(late)).toEqual({ error: "INVALID_STATUS" });
  });

  it("refuses a second manager's signature, and a stranger's", async () => {
    const s = await funded();
    const change = await created(s, { kind: "SetParams", params: PARAMS });
    expect((await signProposal(s, change.id, "manager")).status).toBe(202);
    const prepared = await flow.t.call(
      s.managerDid,
      "POST",
      `${base(s)}/${change.id}/prepare`,
    );
    expect(prepared.status).toBe(409);
    expect(await json(prepared)).toEqual({ error: "APPROVAL_USED" });
    // The officer is no manager or supervisor.
    const officer = await flow.t.call(
      s.officerDid,
      "POST",
      `${base(s)}/${change.id}/prepare`,
    );
    expect(officer.status).toBe(404);
  });

  it("changes nothing for a snapshot of a reverted job the change has moved on from", async () => {
    const s = await funded();
    const reverted = await revertedJob(
      s,
      "executeChange",
      "TransactionReverted",
    );
    const change = await stubbed(s, "executing", "executeJobId", reverted.id);
    const [stuck] = await flow.t.db
      .select({ change: poolChanges, job: relayerJobs })
      .from(poolChanges)
      .innerJoin(relayerJobs, eq(relayerJobs.id, poolChanges.executeJobId))
      .where(eq(poolChanges.id, change.id));
    if (!stuck) throw new Error("no snapshot");
    // Meanwhile the change went on: a new execution is live.
    const live = await enqueue(flow.t.db, {
      kind: "executeChange",
      idempotencyKey: `change-exec:${change.id}:${stuck.job.id}`,
      sender: "relayer",
      address: s.governance,
      abi: "governance",
      functionName: "executeChange",
      args: [keccak256(stringToBytes("x"))],
      koperasiId: s.koperasiId,
    });
    await flow.t.admin
      .update(poolChanges)
      .set({ executeJobId: live.id, executeReverts: 0 })
      .where(eq(poolChanges.id, change.id));

    const deps = { db: flow.t.db, clock: flow.t.clock };
    expect(await settleStuckChange(deps, stuck)).toBe(false);
    expect(await row(change.id)).toMatchObject({
      status: "executing",
      executeJobId: live.id,
      executeReverts: 0,
    });
    // And it also did not move when the row left `executing` altogether.
    await flow.t.admin
      .update(poolChanges)
      .set({ status: "pending" })
      .where(eq(poolChanges.id, change.id));
    expect(await settleStuckChange(deps, stuck)).toBe(false);
    expect(await statusOf(change.id)).toBe("pending");
  });

  it("rejects a change whose proposal the governance refused", async () => {
    const s = await funded();
    const reverted = await revertedJob(s, "proposeChange", "RecoveryCooldown");
    const change = await stubbed(s, "proposing", "proposeJobId", reverted.id);
    expect(await sweep()).toMatchObject({ change_reverts: 1 });
    expect(await row(change.id)).toMatchObject({
      status: "rejected",
      lastError: "RecoveryCooldown",
    });
    expect(await noticesOf(s, "change_superseded")).toHaveLength(0);
  });

  it("queues an execution again after a call that reverted for being early or paused", async () => {
    const s = await funded();
    for (const error of ["TimelockNotElapsed", "PoolPaused"]) {
      const reverted = await revertedJob(s, "executeChange", error);
      const change = await stubbed(s, "executing", "executeJobId", reverted.id);
      await flow.t.admin
        .update(poolChanges)
        .set({ executeReverts: 2 })
        .where(eq(poolChanges.id, change.id));
      const result = await sweep();
      expect(result).toMatchObject({ change_reverts: 1 });
      // The sweeper took it back to the chain at once: it is due.
      expect(result).toMatchObject({ change_executions: 1 });
      const next = await row(change.id);
      expect(next).toMatchObject({ status: "executing", executeReverts: 0 });
      expect(next.executeJobId).not.toBe(reverted.id);
      const [job] = await flow.t.db
        .select()
        .from(relayerJobs)
        .where(eq(relayerJobs.id, next.executeJobId ?? ""));
      expect(job?.idempotencyKey).toBe(
        `change-exec:${change.id}:${reverted.id}`,
      );
      // Out of the way for the next round.
      await flow.t.admin
        .update(poolChanges)
        .set({ status: "cancelled" })
        .where(eq(poolChanges.id, change.id));
    }
  });

  it("puts a change whose cancellation reverted back, and cancels again under a new key", async () => {
    const s = await funded();
    const change = await stubbed(s, "pending");
    expect((await cancel(s, change.id, "officer")).status).toBe(202);
    const cancelling = await row(change.id);
    expect(cancelling).toMatchObject({
      status: "cancelling",
      statusBeforeCancel: "pending",
    });
    const [first] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, cancelling.cancelJobId ?? ""));
    expect(first).toMatchObject({
      kind: "cancelChange",
      idempotencyKey: `change-cancel:${change.id}`,
    });
    await flow.t.admin
      .update(relayerJobs)
      .set({ status: "reverted", lastError: "DeadlineExpired" })
      .where(eq(relayerJobs.id, first?.id ?? ""));

    expect(await sweep()).toMatchObject({ change_reverts: 1 });
    expect(await row(change.id)).toMatchObject({
      status: "pending",
      statusBeforeCancel: null,
      lastError: "DeadlineExpired",
    });
    // The next cancellation goes under the key of the one it follows.
    expect((await cancel(s, change.id, "manager")).status).toBe(202);
    const retried = await row(change.id);
    expect(retried.status).toBe("cancelling");
    const [second] = await flow.t.db
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, retried.cancelJobId ?? ""));
    expect(second?.idempotencyKey).toBe(
      `change-cancel:${change.id}:${first?.id}`,
    );
  });

  it("builds the proposal's subject from the kind and the hash of the payload", async () => {
    const payload: Hex = `0x${"00".repeat(31)}01`;
    const subject = changeApproval({ kind: "SetOffRamp", payload });
    const other = changeApproval({ kind: "SetWithdrawalAccount", payload });
    expect(subject.paramsHash).toBe(zeroHash);
    expect(subject.subjectHex).toMatch(/^0x[0-9a-f]{64}$/);
    expect(subject.subjectHex).not.toBe(other.subjectHex);
  });

  it("answers 404 to a stranger on every route, and to a borrower", async () => {
    const s = await funded();
    const change = await proposed(s, { kind: "SetParams", params: PARAMS });
    const stranger = await flow.provision(`ch-other-${++counter}`);
    const borrowerDid = "did:privy:ch-stranger";
    await flow.t.call(borrowerDid, "GET", "/me");
    const path = `${base(s)}/${change.id}`;
    const probes: [string, string, unknown?][] = [
      ["POST", base(s), { kind: "SetParams", params: PARAMS }],
      ["GET", base(s)],
      ["GET", path],
      ["POST", `${path}/prepare`],
      ["POST", `${path}/sign`, { nonce: "1", signature: "0x00" }],
      ["POST", `${path}/cancel/prepare`],
      ["POST", `${path}/cancel/sign`, { nonce: "1", signature: "0x00" }],
    ];
    // Another koperasi's manager and officer, and someone with no part in any of them.
    for (const did of [stranger.managerDid, stranger.officerDid, borrowerDid]) {
      for (const [method, url, body] of probes) {
        const response = await flow.t.call(did, method, url, body);
        expect(response.status, `${did} ${method} ${url}`).toBe(404);
      }
    }
    // The officer reads, but neither proposes nor signs a proposal.
    for (const [method, url, body] of probes
      .slice(0, 1)
      .concat(probes.slice(3, 5))) {
      const response = await flow.t.call(s.officerDid, method, url, body);
      expect(response.status, `officer ${method} ${url}`).toBe(404);
    }
    // Another koperasi's id in the path is no way to its change either.
    const crossed = await flow.t.call(
      s.managerDid,
      "GET",
      `/koperasi/${stranger.koperasiId}/changes/${change.id}`,
    );
    expect(crossed.status).toBe(404);
    const missing = await flow.t.call(
      s.managerDid,
      "GET",
      `${base(s)}/${crypto.randomUUID()}`,
    );
    expect(missing.status).toBe(404);
    expect((await flow.t.call(null, "GET", base(s))).status).toBe(401);
  });

  it("lists the changes newest first", async () => {
    const s = await funded();
    const older = await created(s, { kind: "SetParams", params: PARAMS });
    const newer = await created(s, { kind: "SetWithdrawalAccount" });
    const response = await flow.t.call(s.officerDid, "GET", base(s));
    expect(response.status).toBe(200);
    ChangeList.parse(await response.clone().json());
    const { changes } = await json<{ changes: { id: string }[] }>(response);
    expect(changes.map((x) => x.id)).toEqual([newer.id, older.id]);
  });
});
