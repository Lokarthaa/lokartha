import { poolGovernanceAbi } from "@lokartha/shared";
import { eq, sql } from "drizzle-orm";
import {
  encodeAbiParameters,
  type Hex,
  hashTypedData,
  keccak256,
  toHex,
  zeroHash,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chainClients } from "../chain/clients";
import type { ApiConfig } from "../config";
import { rowsOf } from "../db/rows";
import {
  koperasiMembers,
  poolPreparedApprovals,
  poolSignedApprovals,
} from "../db/schema";
import { enqueue } from "../relayer/jobs";
import {
  bindTestWallet,
  seedKoperasi,
  seedPool,
  type TestApp,
  testApp,
} from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { errorChain } from "../test/db";
import {
  consumeSignatures,
  type PoolApprovalAction,
  type PoolApprovalContext,
  type PoolSubjectKind,
  preparePoolApproval,
  type RequiredRole,
  signaturesFor,
  signPoolApproval,
} from "./pool-approvals";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

type Who = "officer" | "manager" | "supervisor";

interface Prepared {
  typedData: {
    domain: {
      name: string;
      version: string;
      chainId: number;
      verifyingContract: `0x${string}`;
    };
    types: Record<string, { name: string; type: string }[]>;
    primaryType: string;
    message: {
      pool: `0x${string}`;
      action: number;
      subject: Hex;
      paramsHash: Hex;
      nonce: string;
      deadline: string;
    };
  };
  summary: string;
  nonce: string;
  deadline: string;
}

interface Case {
  action: PoolApprovalAction;
  code: number;
  kind: PoolSubjectKind;
  role: RequiredRole;
  who: Who;
}

const CASES: Case[] = [
  {
    action: "Withdraw",
    code: 8,
    kind: "withdrawal",
    role: "manager",
    who: "manager",
  },
  {
    action: "CancelWithdrawal",
    code: 9,
    kind: "withdrawal",
    role: "any_signer",
    who: "officer",
  },
  {
    action: "ProposeChange",
    code: 10,
    kind: "change",
    role: "manager",
    who: "manager",
  },
  {
    action: "CancelChange",
    code: 11,
    kind: "change",
    role: "any_signer",
    who: "officer",
  },
  {
    action: "CancelRecovery",
    code: 12,
    kind: "recovery",
    role: "manager_or_supervisor",
    who: "supervisor",
  },
];

const mismatch = { status: 422, code: "APPROVAL_SIGNER_MISMATCH" };

describe.skipIf(skip)("pool approvals", () => {
  let chain: TestChain;
  let t: TestApp;
  let ctx: PoolApprovalContext;
  let counter = 0;

  beforeAll(async () => {
    chain = await testChain();
    const chainConfig: ApiConfig["chain"] = {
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
    t = await testApp({ chain: chainConfig });
    ctx = {
      db: t.db,
      config: { chain: chainConfig },
      clock: t.clock,
      client: chainClients(chainConfig).public,
    };
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), t.close()]);
  });
  beforeEach(async () => {
    await t.reset();
  });

  /** A koperasi with its pool on chain and one wallet per signer role. */
  async function setup() {
    const slug = `pool-appr-${++counter}`;
    const seeded = await seedKoperasi(t, slug);
    const keys: Record<Who, Hex> = {
      officer: generatePrivateKey(),
      manager: generatePrivateKey(),
      supervisor: generatePrivateKey(),
    };
    await bindTestWallet(t, seeded.officerDid, keys.officer);
    await bindTestWallet(t, seeded.managerDid, keys.manager);
    await bindTestWallet(t, seeded.supervisorDid, keys.supervisor);
    const { poolAddress, governanceAddress } = await seedPool(
      t,
      seeded.koperasiId,
      chain,
    );
    return {
      koperasiId: seeded.koperasiId,
      keys,
      users: {
        officer: await t.userId(seeded.officerDid),
        manager: await t.userId(seeded.managerDid),
        supervisor: await t.userId(seeded.supervisorDid),
      } satisfies Record<Who, string>,
      pool: poolAddress,
      governance: governanceAddress,
    };
  }
  type Setup = Awaited<ReturnType<typeof setup>>;

  const subjectOf = (action: string): Hex =>
    keccak256(toHex(`subject:${action}`));
  const paramsOf = (action: string): Hex =>
    action === "Withdraw"
      ? keccak256(
          encodeAbiParameters(
            [{ type: "uint256" }, { type: "bytes32" }],
            [1_000n, zeroHash],
          ),
        )
      : zeroHash;

  function input(
    s: Setup,
    c: Pick<Case, "action" | "kind" | "role">,
    subjectId: string,
    userId: string,
  ) {
    return {
      koperasiId: s.koperasiId,
      userId,
      subjectKind: c.kind,
      subjectId,
      action: c.action,
      subjectHex: subjectOf(c.action),
      paramsHash: paramsOf(c.action),
      requiredRole: c.role,
    } as const;
  }

  const prepare = async (
    s: Setup,
    c: Pick<Case, "action" | "kind" | "role">,
    subjectId: string,
    userId: string,
  ): Promise<Prepared> =>
    (await preparePoolApproval(ctx, {
      ...input(s, c, subjectId, userId),
      summary: "Setujui sesuatu",
    })) as unknown as Prepared;

  function signWith(key: Hex, prepared: Prepared): Promise<Hex> {
    const { domain, types, primaryType, message } = prepared.typedData;
    return privateKeyToAccount(key).signTypedData({
      domain,
      types,
      primaryType,
      message: {
        ...message,
        nonce: BigInt(message.nonce),
        deadline: BigInt(message.deadline),
      },
    });
  }

  const sign = async (
    s: Setup,
    c: Pick<Case, "action" | "kind" | "role">,
    subjectId: string,
    userId: string,
    prepared: Prepared,
    key: Hex,
  ) =>
    signPoolApproval(ctx, {
      ...input(s, c, subjectId, userId),
      nonce: prepared.nonce,
      signature: await signWith(key, prepared),
    });

  const withdraw = CASES[0] as Case;

  it.each(CASES)(
    "builds the typed data the governance hashes for $action ($code)",
    async (c) => {
      const s = await setup();
      const subjectId = crypto.randomUUID();
      const prepared = await prepare(s, c, subjectId, s.users[c.who]);
      const { domain, types, primaryType, message } = prepared.typedData;
      expect(message.action).toBe(c.code);
      expect(message.pool).toBe(s.pool);
      expect(domain.verifyingContract).toBe(s.governance);
      expect(message.subject).toBe(subjectOf(c.action));
      expect(message.paramsHash).toBe(paramsOf(c.action));
      const onChain = await ctx.client.readContract({
        address: s.governance,
        abi: poolGovernanceAbi,
        functionName: "approvalDigest",
        args: [
          c.code,
          message.subject,
          message.paramsHash,
          BigInt(message.nonce),
          BigInt(message.deadline),
        ],
      });
      expect(
        hashTypedData({
          domain,
          types,
          primaryType,
          message: {
            ...message,
            nonce: BigInt(message.nonce),
            deadline: BigInt(message.deadline),
          },
        }),
      ).toBe(onChain);
      expect(prepared.summary).toBe("Setujui sesuatu");

      const signed = await sign(
        s,
        c,
        subjectId,
        s.users[c.who],
        prepared,
        s.keys[c.who],
      );
      expect(signed.approval).toMatchObject({
        koperasiId: s.koperasiId,
        subjectKind: c.kind,
        subjectId,
        action: c.action,
        signerUserId: s.users[c.who],
        signerRole: c.who,
        subjectHex: message.subject,
        paramsHash: message.paramsHash,
        nonce: message.nonce,
        consumedByJobId: null,
      });
    },
  );

  it("hands the same preparation out again until it is used", async () => {
    const s = await setup();
    const subjectId = crypto.randomUUID();
    const first = await prepare(s, withdraw, subjectId, s.users.manager);
    const second = await prepare(s, withdraw, subjectId, s.users.manager);
    expect(second.nonce).toBe(first.nonce);
    const other = await prepare(
      s,
      withdraw,
      crypto.randomUUID(),
      s.users.manager,
    );
    expect(other.nonce).not.toBe(first.nonce);
  });

  it("refuses a signature that is not from the caller's bound wallet", async () => {
    const s = await setup();
    const subjectId = crypto.randomUUID();
    const prepared = await prepare(s, withdraw, subjectId, s.users.manager);
    await expect(
      sign(s, withdraw, subjectId, s.users.manager, prepared, s.keys.officer),
    ).rejects.toMatchObject(mismatch);
    await expect(
      signPoolApproval(ctx, {
        ...input(s, withdraw, subjectId, s.users.manager),
        nonce: prepared.nonce,
        signature: "0x1234",
      }),
    ).rejects.toMatchObject(mismatch);
    expect(await t.db.select().from(poolSignedApprovals)).toHaveLength(0);
  });

  it("refuses an officer for a withdrawal, a role it is not", async () => {
    const s = await setup();
    await expect(
      prepare(s, withdraw, crypto.randomUUID(), s.users.officer),
    ).rejects.toMatchObject(mismatch);
    // A supervisor is not a manager either.
    await expect(
      prepare(s, withdraw, crypto.randomUUID(), s.users.supervisor),
    ).rejects.toMatchObject(mismatch);
  });

  it("checks the role the wallet holds on chain, not only the membership", async () => {
    const s = await setup();
    // On paper the officer is a manager too, but the pool knows the wallet as an officer.
    await t.admin.insert(koperasiMembers).values({
      userId: s.users.officer,
      koperasiId: s.koperasiId,
      role: "koperasi_manager",
      status: "active",
    });
    const subjectId = crypto.randomUUID();
    const prepared = await prepare(s, withdraw, subjectId, s.users.officer);
    await expect(
      sign(s, withdraw, subjectId, s.users.officer, prepared, s.keys.officer),
    ).rejects.toMatchObject(mismatch);
    const [row] = await t.db.select().from(poolPreparedApprovals);
    expect(row?.usedAt).toBeNull();
  });

  it("uses a nonce once", async () => {
    const s = await setup();
    const subjectId = crypto.randomUUID();
    const prepared = await prepare(s, withdraw, subjectId, s.users.manager);
    await sign(
      s,
      withdraw,
      subjectId,
      s.users.manager,
      prepared,
      s.keys.manager,
    );
    await expect(
      sign(s, withdraw, subjectId, s.users.manager, prepared, s.keys.manager),
    ).rejects.toMatchObject({ status: 409, code: "APPROVAL_USED" });
    expect(await t.db.select().from(poolSignedApprovals)).toHaveLength(1);
  });

  it("finds nothing for a nonce that was never prepared for this user and subject", async () => {
    const s = await setup();
    const subjectId = crypto.randomUUID();
    const prepared = await prepare(s, withdraw, subjectId, s.users.manager);
    await expect(
      sign(
        s,
        withdraw,
        crypto.randomUUID(),
        s.users.manager,
        prepared,
        s.keys.manager,
      ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      sign(
        s,
        withdraw,
        subjectId,
        s.users.supervisor,
        prepared,
        s.keys.supervisor,
      ),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a preparation past its deadline, and one whose subject changed", async () => {
    const s = await setup();
    const subjectId = crypto.randomUUID();
    const prepared = await prepare(s, withdraw, subjectId, s.users.manager);
    const signature = await signWith(s.keys.manager, prepared);
    await expect(
      signPoolApproval(ctx, {
        ...input(s, withdraw, subjectId, s.users.manager),
        paramsHash: keccak256(toHex("another amount")),
        nonce: prepared.nonce,
        signature,
      }),
    ).rejects.toMatchObject({ status: 409, code: "STALE_DATA" });
    await t.admin
      .update(poolPreparedApprovals)
      .set({ deadline: new Date(t.clock.nowMs() + 60_000) });
    await expect(
      signPoolApproval(ctx, {
        ...input(s, withdraw, subjectId, s.users.manager),
        nonce: prepared.nonce,
        signature,
      }),
    ).rejects.toMatchObject({ status: 409, code: "APPROVAL_EXPIRED" });
  });

  it("needs a manager and a supervisor, two different users, in order", async () => {
    const s = await setup();
    const subjectId = crypto.randomUUID();
    const asManager = { ...withdraw, role: "manager" } as const;
    const asSupervisor = { ...withdraw, role: "supervisor" } as const;
    const m = await prepare(s, asManager, subjectId, s.users.manager);
    const p = await prepare(s, asSupervisor, subjectId, s.users.supervisor);
    // Signed the other way round, they still come out manager first.
    await sign(
      s,
      asSupervisor,
      subjectId,
      s.users.supervisor,
      p,
      s.keys.supervisor,
    );
    await sign(s, asManager, subjectId, s.users.manager, m, s.keys.manager);
    const rows = await signaturesFor(t.db, t.clock, subjectId, "Withdraw");
    expect(rows.map((row) => row.signerRole)).toEqual([
      "manager",
      "supervisor",
    ]);
    // A role that signed already is not asked again.
    await expect(
      prepare(s, asManager, subjectId, s.users.manager),
    ).rejects.toMatchObject({ status: 409, code: "APPROVAL_USED" });
  });

  it("refuses one user signing both roles of a withdrawal", async () => {
    const s = await setup();
    // The same person holds both memberships.
    await t.admin.insert(koperasiMembers).values({
      userId: s.users.manager,
      koperasiId: s.koperasiId,
      role: "koperasi_supervisor",
      status: "active",
    });
    const subjectId = crypto.randomUUID();
    const asManager = { ...withdraw, role: "manager" } as const;
    const asSupervisor = { ...withdraw, role: "supervisor" } as const;
    const m = await prepare(s, asManager, subjectId, s.users.manager);
    await sign(s, asManager, subjectId, s.users.manager, m, s.keys.manager);
    await expect(
      prepare(s, asSupervisor, subjectId, s.users.manager),
    ).rejects.toMatchObject(mismatch);
  });

  it("serves the live signatures of a subject and marks them consumed by a job", async () => {
    const s = await setup();
    const subjectId = crypto.randomUUID();
    const asManager = { ...withdraw, role: "manager" } as const;
    const asSupervisor = { ...withdraw, role: "supervisor" } as const;
    const m = await prepare(s, asManager, subjectId, s.users.manager);
    const first = await sign(
      s,
      asManager,
      subjectId,
      s.users.manager,
      m,
      s.keys.manager,
    );
    // One role is not enough for a call the pool would revert.
    await expect(
      signaturesFor(t.db, t.clock, subjectId, "Withdraw"),
    ).rejects.toThrow(/one live signature per role/);
    const p = await prepare(s, asSupervisor, subjectId, s.users.supervisor);
    const second = await sign(
      s,
      asSupervisor,
      subjectId,
      s.users.supervisor,
      p,
      s.keys.supervisor,
    );
    expect(
      await signaturesFor(t.db, t.clock, subjectId, "CancelWithdrawal"),
    ).toEqual([]);
    const served = await signaturesFor(t.db, t.clock, subjectId, "Withdraw");
    expect(served.map((row) => row.id)).toEqual([
      first.approval.id,
      second.approval.id,
    ]);
    const job = await enqueue(t.db, {
      kind: "approve",
      idempotencyKey: `pool-approval-test:${subjectId}`,
      sender: "relayer",
      address: s.pool,
      abi: "koperasiPool",
      functionName: "pause",
      args: [],
    });
    await t.db.transaction((tx) =>
      consumeSignatures(tx, [first.approval.id, second.approval.id], job.id),
    );
    await expect(
      signaturesFor(t.db, t.clock, subjectId, "Withdraw"),
    ).rejects.toThrow(/one live signature per role/);
    const rows = await t.db
      .select()
      .from(poolSignedApprovals)
      .where(eq(poolSignedApprovals.subjectId, subjectId));
    expect(rows.map((row) => row.consumedByJobId)).toEqual([job.id, job.id]);
    await expect(
      t.db.transaction((tx) =>
        consumeSignatures(tx, [first.approval.id], job.id),
      ),
    ).rejects.toMatchObject({ status: 409, code: "STALE_DATA" });
  });

  it("serves the new signature, not the one that ran out, when a signer signs again", async () => {
    const s = await setup();
    const subjectId = crypto.randomUUID();
    const asManager = { ...withdraw, role: "manager" } as const;
    const asSupervisor = { ...withdraw, role: "supervisor" } as const;
    const m = await prepare(s, asManager, subjectId, s.users.manager);
    const old = await sign(
      s,
      asManager,
      subjectId,
      s.users.manager,
      m,
      s.keys.manager,
    );
    const p = await prepare(s, asSupervisor, subjectId, s.users.supervisor);
    await sign(
      s,
      asSupervisor,
      subjectId,
      s.users.supervisor,
      p,
      s.keys.supervisor,
    );
    // The manager's signature is about to run out.
    await t.admin
      .update(poolSignedApprovals)
      .set({ deadline: new Date(t.clock.nowMs() + 60_000) })
      .where(eq(poolSignedApprovals.id, old.approval.id));
    await expect(
      signaturesFor(t.db, t.clock, subjectId, "Withdraw"),
    ).rejects.toThrow(/one live signature per role/);
    const again = await prepare(s, asManager, subjectId, s.users.manager);
    expect(again.nonce).not.toBe(m.nonce);
    const fresh = await sign(
      s,
      asManager,
      subjectId,
      s.users.manager,
      again,
      s.keys.manager,
    );
    const served = await signaturesFor(t.db, t.clock, subjectId, "Withdraw");
    expect(served.map((row) => [row.signerRole, row.id])).toEqual([
      ["manager", fresh.approval.id],
      ["supervisor", expect.any(String)],
    ]);
  });

  it("lets the app role change only the used and consumed markers", async () => {
    const s = await setup();
    const subjectId = crypto.randomUUID();
    const prepared = await prepare(s, withdraw, subjectId, s.users.manager);
    const { approval } = await sign(
      s,
      withdraw,
      subjectId,
      s.users.manager,
      prepared,
      s.keys.manager,
    );
    const denied = async (change: Promise<unknown>): Promise<void> => {
      await expect(change).rejects.toSatisfy((error: unknown) =>
        errorChain(error).includes("permission denied"),
      );
    };
    const { db } = t;
    await denied(db.update(poolPreparedApprovals).set({ nonce: "1" }));
    await denied(
      db.update(poolPreparedApprovals).set({ paramsHash: zeroHash }),
    );
    await denied(db.delete(poolPreparedApprovals));
    await denied(db.update(poolSignedApprovals).set({ signature: "0x00" }));
    await denied(db.update(poolSignedApprovals).set({ signerRole: "officer" }));
    await denied(db.delete(poolSignedApprovals));
    await db
      .update(poolPreparedApprovals)
      .set({ usedAt: new Date(t.clock.nowMs()) });
    const job = await enqueue(t.db, {
      kind: "approve",
      idempotencyKey: `pool-grant-test:${subjectId}`,
      sender: "relayer",
      address: s.pool,
      abi: "koperasiPool",
      functionName: "pause",
      args: [],
    });
    await db
      .update(poolSignedApprovals)
      .set({ consumedByJobId: job.id })
      .where(eq(poolSignedApprovals.id, approval.id));

    // The scoring role never sees them.
    for (const table of ["pool_prepared_approvals", "pool_signed_approvals"]) {
      for (const privilege of ["SELECT", "INSERT", "UPDATE", "DELETE"]) {
        const result = await t.admin.execute(hasPrivilege(table, privilege));
        expect(
          rowsOf<{ allowed: boolean }>(result)[0]?.allowed,
          `${table} ${privilege}`,
        ).toBe(false);
      }
    }
  });

  it("rejects a subject kind or action outside the pool-level set", async () => {
    const s = await setup();
    const bad = {
      ...input(s, withdraw, crypto.randomUUID(), s.users.manager),
      subjectKind: "loan",
    };
    await expect(
      preparePoolApproval(ctx, {
        ...bad,
        subjectKind: "loan" as unknown as PoolSubjectKind,
        summary: "x",
      }),
    ).rejects.toThrow();
    await expect(
      preparePoolApproval(ctx, {
        ...input(s, withdraw, crypto.randomUUID(), s.users.manager),
        requiredRole: "any_signer",
        summary: "x",
      }),
    ).rejects.toThrow();
  });

  it("needs bytes32 values for the subject and the params hash", async () => {
    const s = await setup();
    const base = input(s, withdraw, crypto.randomUUID(), s.users.manager);
    for (const bad of ["0x1234", `0x${"g".repeat(64)}`, `${"ab".repeat(32)}`]) {
      await expect(
        preparePoolApproval(ctx, {
          ...base,
          subjectHex: bad as Hex,
          summary: "x",
        }),
      ).rejects.toThrow(/bytes32/);
      await expect(
        preparePoolApproval(ctx, {
          ...base,
          paramsHash: bad as Hex,
          summary: "x",
        }),
      ).rejects.toThrow(/bytes32/);
    }
    await expect(
      signPoolApproval(ctx, {
        ...base,
        subjectHex: "0x12" as Hex,
        nonce: "1",
        signature: `0x${"11".repeat(65)}`,
      }),
    ).rejects.toThrow(/bytes32/);
  });
});

const hasPrivilege = (table: string, privilege: string) =>
  sql`select has_table_privilege('lokartha_ics', ${table}, ${privilege}) as allowed`;
