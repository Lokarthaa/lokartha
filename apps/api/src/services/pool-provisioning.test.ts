import { koperasiPoolFactoryAbi, poolGovernanceAbi } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import {
  type Address,
  type Chain,
  createWalletClient,
  decodeFunctionData,
  defineChain,
  encodeFunctionData,
  getAddress,
  type Hex,
  http,
  keccak256,
  stringToBytes,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chainClients } from "../chain/clients";
import type { ApiConfig } from "../config";
import {
  auditLog,
  koperasi,
  koperasiCommitments,
  poolProvisioning,
} from "../db/schema";
import {
  ADMIN_DID,
  bindTestWallet,
  seedKoperasi,
  type TestApp,
  testApp,
} from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { DEFAULT_POOL_PARAMS } from "./pool-provisioning";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";

interface PoolTx {
  to: Address;
  data: Hex;
  chainId: number;
  koperasiRef: Hex;
  summary: string;
}

describe.skipIf(skip)("pool provisioning", () => {
  let chain: TestChain;
  let t: TestApp;
  let clients: ReturnType<typeof chainClients>;
  let chainConfig: ApiConfig["chain"];

  beforeAll(async () => {
    chain = await testChain();
    chainConfig = {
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
    clients = chainClients(chainConfig);
    t = await testApp({ chain: chainConfig });
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), t.close()]);
  });
  beforeEach(async () => {
    await t.reset();
  });

  const spare = (i: number): Hex => chain.keys.spare[i] as Hex;

  const chainDef = (): Chain =>
    defineChain({
      id: chain.deployments.chainId,
      name: "test",
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [chain.rpcUrl] } },
    });

  /** A transaction from `key`'s own wallet, as the admin's wallet app would send it. */
  async function send(
    key: Hex,
    to: Address,
    data: Hex,
    gas?: bigint,
  ): Promise<Hex> {
    const wallet = createWalletClient({
      account: privateKeyToAccount(key),
      chain: chainDef(),
      transport: http(chain.rpcUrl),
    });
    const hash = await wallet.sendTransaction({
      to,
      data,
      ...(gas ? { gas } : {}),
    });
    await clients.public.waitForTransactionReceipt({ hash });
    return hash;
  }

  async function seedWithWallets(
    slug: string,
  ): Promise<{ koperasiId: string; wallets: Address[] }> {
    const seeded = await seedKoperasi(t, slug);
    const dids = [seeded.officerDid, seeded.managerDid, seeded.supervisorDid];
    // A wallet binds to one user only, so every seeded koperasi gets its own.
    const keys = dids.map(() => generatePrivateKey());
    for (const [i, did] of dids.entries()) {
      await bindTestWallet(t, did, keys[i] as Hex);
    }
    return {
      koperasiId: seeded.koperasiId,
      wallets: keys.map((key) => privateKeyToAccount(key).address),
    };
  }

  const prepare = (
    koperasiId: string,
    did: string = ADMIN_DID,
  ): Promise<Response> =>
    t.call(did, "GET", `/koperasi/${koperasiId}/pool/transaction`);
  const confirm = (
    koperasiId: string,
    txHash: unknown,
    did: string = ADMIN_DID,
  ): Promise<Response> =>
    t.call(did, "POST", `/koperasi/${koperasiId}/pool`, { txHash });
  const prepared = async (koperasiId: string): Promise<PoolTx> => {
    const response = await prepare(koperasiId);
    expect(response.status).toBe(200);
    return (await response.json()) as PoolTx;
  };
  const jsonOf = async (response: Response): Promise<Record<string, unknown>> =>
    (await response.json()) as Record<string, unknown>;

  describe("GET /koperasi/:id/pool/transaction", () => {
    it("is 404 for a non-admin, an unknown koperasi and a malformed id", async () => {
      const { koperasiId, wallets } = await seedWithWallets("tx-404");
      expect(wallets).toHaveLength(3);
      const staff = "did:privy:tx-404-manager";
      expect((await prepare(koperasiId, staff)).status).toBe(404);
      expect(
        (await prepare("6b0d2c57-1d68-4b8e-9f0f-0f0e1c0a9a11")).status,
      ).toBe(404);
      expect((await prepare("not-a-uuid")).status).toBe(404);
    });

    it("is 422 SIGNER_WALLET_MISSING while a signer has no bound wallet", async () => {
      const seeded = await seedKoperasi(t, "tx-missing");
      await bindTestWallet(t, seeded.officerDid, generatePrivateKey());
      await bindTestWallet(t, seeded.managerDid, generatePrivateKey());
      const response = await prepare(seeded.koperasiId);
      expect(response.status).toBe(422);
      expect(await jsonOf(response)).toEqual({
        error: "SIGNER_WALLET_MISSING",
      });
      expect(await t.db.select().from(poolProvisioning)).toHaveLength(0);
    });

    it("prepares the createPool call with the default parameters and the bound wallets", async () => {
      const { koperasiId, wallets } = await seedWithWallets("tx-prepare");
      const tx = await prepared(koperasiId);
      expect(tx.to).toBe(chain.deployments.factory);
      expect(tx.chainId).toBe(chain.deployments.chainId);
      expect(tx.koperasiRef).toBe(
        keccak256(stringToBytes(`koperasi:${koperasiId}`)),
      );
      expect(tx.summary).toMatch(/Koperasi tx-prepare/);

      const decoded = decodeFunctionData({
        abi: koperasiPoolFactoryAbi,
        data: tx.data,
      });
      expect(decoded.functionName).toBe("createPool");
      const [ref, signers, params, offRamp, feeRecipient, accountRef] =
        decoded.args as readonly [
          Hex,
          { officers: Address[]; managers: Address[]; supervisors: Address[] },
          typeof DEFAULT_POOL_PARAMS,
          Address,
          Address,
          Hex,
        ];
      expect(ref).toBe(tx.koperasiRef);
      expect(signers).toEqual({
        officers: [wallets[0]],
        managers: [wallets[1]],
        supervisors: [wallets[2]],
      });
      expect(params).toEqual(DEFAULT_POOL_PARAMS);
      expect(offRamp).toBe(chain.deployments.roles.bridge);
      expect(feeRecipient).toBe(chainConfig.feeRecipient);

      // The account reference is a salted commitment whose salt is kept encrypted.
      const [commitment] = await t.db
        .select()
        .from(koperasiCommitments)
        .where(eq(koperasiCommitments.koperasiId, koperasiId));
      expect(commitment?.commitment).toBe(accountRef);
      expect(commitment?.kind).toBe("withdrawal_account");
      expect(commitment?.saltEnc).toMatch(/^v1:/);
    });

    it("returns the same call when asked again", async () => {
      const { koperasiId } = await seedWithWallets("tx-stable");
      const first = await prepared(koperasiId);
      const second = await prepared(koperasiId);
      expect(second).toEqual(first);
      expect(await t.db.select().from(koperasiCommitments)).toHaveLength(1);
      expect(await t.db.select().from(poolProvisioning)).toHaveLength(1);
    });
  });

  describe("POST /koperasi/:id/pool", () => {
    it("registers the pool of the admin's own transaction and the signers' roles are on chain", async () => {
      const { koperasiId, wallets } = await seedWithWallets("pool-ok");
      const tx = await prepared(koperasiId);
      const hash = await send(chain.keys.admin, tx.to, tx.data);

      const response = await confirm(koperasiId, hash);
      expect(response.status).toBe(200);
      const { poolAddress, governanceAddress } = (await jsonOf(response)) as {
        poolAddress: Address;
        governanceAddress: Address;
      };
      expect(getAddress(poolAddress)).toBe(poolAddress);
      expect(getAddress(governanceAddress)).toBe(governanceAddress);

      const [row] = await t.db
        .select()
        .from(koperasi)
        .where(eq(koperasi.id, koperasiId));
      expect(row?.poolAddress).toBe(poolAddress);
      expect(row?.governanceAddress).toBe(governanceAddress);

      const factory = chain.deployments.factory;
      expect(
        await clients.public.readContract({
          address: factory,
          abi: koperasiPoolFactoryAbi,
          functionName: "isPool",
          args: [poolAddress],
        }),
      ).toBe(true);
      expect(
        await clients.public.readContract({
          address: factory,
          abi: koperasiPoolFactoryAbi,
          functionName: "governanceOf",
          args: [poolAddress],
        }),
      ).toBe(governanceAddress);
      // SignerRole: 1 Officer, 2 Manager, 3 Supervisor.
      for (const [i, role] of [1, 2, 3].entries()) {
        expect(
          await clients.public.readContract({
            address: governanceAddress,
            abi: poolGovernanceAbi,
            functionName: "roleOf",
            args: [wallets[i] as Address],
          }),
        ).toBe(role);
      }

      const audits = await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "koperasi.pool_created"));
      expect(audits).toHaveLength(1);
      expect(audits[0]?.objectId).toBe(koperasiId);
    });

    it("answers the same transaction again with the stored addresses", async () => {
      const { koperasiId } = await seedWithWallets("pool-again");
      const tx = await prepared(koperasiId);
      const hash = await send(chain.keys.admin, tx.to, tx.data);
      const first = await jsonOf(await confirm(koperasiId, hash));
      const again = await confirm(koperasiId, hash);
      expect(again.status).toBe(200);
      expect(await jsonOf(again)).toEqual(first);
      const audits = await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "koperasi.pool_created"));
      expect(audits).toHaveLength(1);
    });

    it("is 409 POOL_EXISTS for another transaction once the koperasi has a pool, and a new call is refused too", async () => {
      const { koperasiId } = await seedWithWallets("pool-exists");
      const other = await seedWithWallets("pool-exists-b");
      const tx = await prepared(koperasiId);
      await confirm(koperasiId, await send(chain.keys.admin, tx.to, tx.data));
      const otherTx = await prepared(other.koperasiId);
      const otherHash = await send(chain.keys.admin, otherTx.to, otherTx.data);

      const response = await confirm(koperasiId, otherHash);
      expect(response.status).toBe(409);
      expect(await jsonOf(response)).toEqual({ error: "POOL_EXISTS" });
      expect((await prepare(koperasiId)).status).toBe(409);
    });

    it("is 422 for a transaction whose arguments differ from the prepared ones", async () => {
      const { koperasiId } = await seedWithWallets("pool-altered");
      const tx = await prepared(koperasiId);
      const decoded = decodeFunctionData({
        abi: koperasiPoolFactoryAbi,
        data: tx.data,
      });
      const [ref, signers, params, offRamp, feeRecipient, accountRef] =
        decoded.args as unknown as [
          Hex,
          { officers: Address[]; managers: Address[]; supervisors: Address[] },
          typeof DEFAULT_POOL_PARAMS,
          Address,
          Address,
          Hex,
        ];
      const altered = encodeFunctionData({
        abi: koperasiPoolFactoryAbi,
        functionName: "createPool",
        args: [
          ref,
          signers,
          { ...params, maxLoanBps: params.maxLoanBps + 1 },
          offRamp,
          feeRecipient,
          accountRef,
        ],
      });
      const hash = await send(chain.keys.admin, tx.to, altered);

      const response = await confirm(koperasiId, hash);
      expect(response.status).toBe(422);
      expect(await jsonOf(response)).toEqual({
        error: "NO_MATCHING_ONCHAIN_EVENT",
      });
      const [row] = await t.db
        .select()
        .from(koperasi)
        .where(eq(koperasi.id, koperasiId));
      expect(row?.poolAddress).toBeNull();
    });

    it("is 422 for a failed transaction, a transaction to another address and an unknown hash", async () => {
      const { koperasiId } = await seedWithWallets("pool-bad");
      const tx = await prepared(koperasiId);
      // A wallet without the ADMIN role: the call reverts and is mined as failed.
      const failed = await send(spare(4), tx.to, tx.data, 3_000_000n);
      const elsewhere = await send(
        chain.keys.admin,
        privateKeyToAccount(spare(3)).address,
        "0x",
      );
      for (const hash of [failed, elsewhere, keccak256("0x01")]) {
        const response = await confirm(koperasiId, hash);
        expect(response.status).toBe(422);
        expect(await jsonOf(response)).toEqual({
          error: "NO_MATCHING_ONCHAIN_EVENT",
        });
      }
    });

    it("is 422 when no transaction was prepared", async () => {
      const { koperasiId } = await seedWithWallets("pool-unprepared");
      const tx = await prepared(koperasiId);
      await t.admin
        .delete(poolProvisioning)
        .where(eq(poolProvisioning.koperasiId, koperasiId));
      const hash = await send(chain.keys.admin, tx.to, tx.data);
      expect((await confirm(koperasiId, hash)).status).toBe(422);
    });

    it("is 404 for a non-admin and 400 for a malformed hash", async () => {
      const { koperasiId } = await seedWithWallets("pool-guard");
      expect(
        (
          await confirm(
            koperasiId,
            keccak256("0x02"),
            "did:privy:pool-guard-manager",
          )
        ).status,
      ).toBe(404);
      expect((await confirm(koperasiId, "0x1234")).status).toBe(400);
      expect((await confirm(koperasiId, undefined)).status).toBe(400);
    });
  });
});
