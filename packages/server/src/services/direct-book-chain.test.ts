/**
 * The level 1 mirror against the real DirectLoanBook (anvil): a request opened
 * with no rate, the first share naming it, later shares joining at it, and a
 * signed funding that cannot be sent at another rate. Pins what the server
 * sends, signs and reads to the contract.
 */
import {
  directLoanBookAbi,
  loanTotals,
  mockIdrxAbi,
  toUnits,
} from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { type Address, type Hex, keccak256, toHex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type ChainClients, chainClients } from "../chain/clients";
import { fixedClock } from "../clock";
import type { ApiConfig } from "../config";
import {
  directIdentities,
  directLoans,
  relayerJobs,
  users,
} from "../db/schema";
import { drain } from "../relayer/drain";
import { createHandlerRegistry } from "../relayer/handlers";
import { enqueue } from "../relayer/jobs";
import { registerJobHandlers } from "../relayer/register";
import { testConfig } from "../test/app";
import { type TestChain, testChain } from "../test/chain";
import { type TestDb, testDb } from "../test/db";
import {
  chainDaysPastDue,
  type DirectChain,
  directBookGateway,
  directChainOf,
  units,
} from "./direct-chain";
import {
  acceptDirectOffer,
  fundDirectLoan,
  fundDirectLoanFromWallet,
  reserveWalletFunding,
} from "./direct-loans";
import { fundingPermit, fundNonce, relayWalletFunding } from "./direct-relay";
import { credit } from "./wallet";

const skip = process.env.LOKARTHA_SKIP_CHAIN === "1";
const PRINCIPAL = 5_000_000;
const MONTHS = 4;
const DAY_S = 86_400;
/** Makes every mint reference of the run its own. */
let mints = 0;

describe.skipIf(skip)("DirectLoanBook with the server's mirror", () => {
  let chain: TestChain;
  let t: TestDb;
  let clients: ChainClients;
  let config: ApiConfig;
  let direct: DirectChain;
  let book: Address;
  let nowMs: number;
  let borrower: string;
  let custodyLender: string;
  let walletLender: string;
  const walletKey = generatePrivateKey();
  const wallet = privateKeyToAccount(walletKey);

  beforeAll(async () => {
    [chain, t] = await Promise.all([testChain(), testDb()]);
    config = {
      ...testConfig,
      directOnchain: true,
      // The borrower is their own saldo wallet: custody may then fund as a lender.
      saldoOnchain: true,
      chain: {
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
      },
    };
    clients = chainClients(config.chain);
    direct = directChainOf(config) as DirectChain;
    book = chain.deployments.directLoanBook;
  });
  afterAll(async () => {
    await Promise.all([chain.stop(), t.close()]);
  });

  beforeEach(async () => {
    await t.reset();
    // The server's clock is the chain's: signatures and attestations dated by
    // it are in their window whatever the wall clock and the age of the saved chain.
    await rpc("evm_mine", []);
    nowMs = Number((await clients.public.getBlock()).timestamp) * 1000;
    const made = await t.admin
      .insert(users)
      .values([
        {
          privyDid: "did:privy:b",
          saldoAddress: privateKeyToAccount(generatePrivateKey()).address,
        },
        { privyDid: "did:privy:l" },
        { privyDid: "did:privy:w", walletAddress: wallet.address },
      ])
      .returning({ id: users.id });
    borrower = made[0]?.id ?? "";
    custodyLender = made[1]?.id ?? "";
    walletLender = made[2]?.id ?? "";
    await t.admin
      .insert(directIdentities)
      .values(made.map((row) => ({ userId: row.id, status: "verified" })));
  });

  /** One relayer pass: sends what is queued and runs the handlers. */
  async function relay() {
    const handlers = createHandlerRegistry();
    registerJobHandlers(handlers, chain.deployments, direct.custody);
    return drain({
      db: t.db,
      clients,
      clock: fixedClock(nowMs),
      handlers,
      receiptPollMs: 50,
    });
  }

  async function rpc(method: string, params: unknown[]): Promise<void> {
    const response = await fetch(chain.rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const body = (await response.json()) as { error?: unknown };
    if (body.error) throw new Error(`${method} failed`);
  }

  async function mint(to: Address, rupiah: number): Promise<void> {
    const hash = await clients.wallets.bridge.writeContract({
      address: chain.deployments.mockIdrx,
      abi: mockIdrxAbi,
      functionName: "mintToWallet",
      args: [to, units(rupiah), keccak256(toHex(`${to}:${rupiah}:${mints++}`))],
    });
    await clients.public.waitForTransactionReceipt({ hash });
  }

  /** A scored request that the borrower accepted, mirrored and confirmed on the book. */
  async function openRequest(): Promise<{ id: string; chainId: Hex }> {
    const [row] = await t.admin
      .insert(directLoans)
      .values({
        borrowerUserId: borrower,
        businessName: "Warung Bu Sari",
        purpose: "Tambah stok",
        requested: PRINCIPAL,
        principal: PRINCIPAL,
        aprBps: null,
        tenorDays: MONTHS * 30,
        installmentDays: 30,
        status: "verifying",
        incomeClaimId: `claim-${nowMs}-${Math.random()}`,
        score: 88,
        grade: "A",
        rulesVersion: "test",
        verifiedAt: new Date(nowMs),
      })
      .returning({ id: directLoans.id });
    if (!row) throw new Error("no loan");
    await acceptDirectOffer(t.db, {
      loanId: row.id,
      userId: borrower,
      nowMs,
      chain: direct,
    });
    const sent = await relay();
    // A job that did not go through says why in the failure.
    expect(
      (await t.admin.select().from(relayerJobs)).map((job) => [
        job.functionName,
        job.status,
        job.lastError,
      ]),
    ).toEqual([
      ["record", "confirmed", null],
      ["create", "confirmed", null],
    ]);
    expect(sent).toMatchObject({ reverted: 0, failed: 0, retried: 0 });
    const loan = await loanRow(row.id);
    expect(loan.chainStatus).toBe("open");
    return { id: row.id, chainId: loan.chainLoanId as Hex };
  }

  async function loanRow(id: string) {
    const [row] = await t.admin
      .select()
      .from(directLoans)
      .where(eq(directLoans.id, id));
    if (!row) throw new Error("no loan");
    return row;
  }

  const onChain = (chainId: Hex) =>
    clients.public.readContract({
      address: book,
      abi: directLoanBookAbi,
      functionName: "loanOf",
      args: [chainId],
    });

  /** The wallet signs the permit the server hands out, then the relayer sends it. */
  async function walletFunds(
    id: string,
    amount: number,
    aprBps: number | undefined,
  ): Promise<Hex> {
    await reserveWalletFunding(t.db, {
      loanId: id,
      userId: walletLender,
      amount,
      aprBps,
      nowMs,
    });
    const permit = await fundingPermit(t.db, direct, {
      loanId: id,
      userId: walletLender,
      amount,
      nowMs,
    });
    const { EIP712Domain: _domain, ...types } = permit.typedData.types;
    const signature = await wallet.signTypedData({
      domain: permit.typedData.domain,
      types,
      primaryType: permit.typedData.primaryType,
      message: {
        ...permit.typedData.message,
        value: BigInt(permit.typedData.message.value),
        validAfter: BigInt(permit.typedData.message.validAfter),
        validBefore: BigInt(permit.typedData.message.validBefore),
      },
    });
    const { jobId } = await relayWalletFunding(t.db, {
      loanId: id,
      userId: walletLender,
      amount,
      salt: permit.salt,
      validAfter: permit.validAfter,
      validBefore: permit.validBefore,
      signature,
      riskAccepted: true,
      nowMs,
    });
    await relay();
    const [job] = await t.admin
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    // A job that did not go through says why in the failure.
    expect([job?.status, job?.lastError]).toEqual(["confirmed", null]);
    return job?.txHash as Hex;
  }

  it("derives the funding nonce exactly as the contract does", async () => {
    const id = `0x${"ab".repeat(32)}` as Hex;
    for (const aprBps of [750, 900, 1_050, 1_200]) {
      for (const salt of [`0x${"00".repeat(32)}`, `0x${"5a".repeat(32)}`]) {
        const onBook = await clients.public.readContract({
          address: book,
          abi: directLoanBookAbi,
          functionName: "fundNonce",
          args: [id, aprBps, salt as Hex],
        });
        expect(fundNonce("cashflow", book, id, aprBps, salt as Hex)).toBe(
          onBook,
        );
      }
    }
  });

  it("opens with no rate, takes it from the first share and holds the rest to it", async () => {
    const { id, chainId } = await openRequest();
    expect(await onChain(chainId)).toMatchObject({
      status: 1,
      termMonths: MONTHS,
      aprBps: 0,
      totalDue: 0n,
      principal: units(PRINCIPAL),
    });
    // The gateway reads the same.
    const gateway = directBookGateway(clients.public);
    expect(await gateway.loanOf(book, chainId)).toMatchObject({
      termMonths: MONTHS,
      aprBps: 0,
      totalDue: 0n,
    });

    // Custody's share, funded at 9% from the saldo.
    await mint(direct.custody, 2_000_000);
    await credit(t.admin, {
      userId: custodyLender,
      kind: "topup",
      amount: 2_000_000,
    });
    await fundDirectLoan(t.db, {
      loanId: id,
      userId: custodyLender,
      amount: 2_000_000,
      aprBps: 900,
      riskAccepted: true,
      nowMs,
      chain: direct,
    });
    expect(await relay()).toMatchObject({ reverted: 0, failed: 0 });
    const totals = loanTotals(toUnits(PRINCIPAL), 900, MONTHS);
    expect(await onChain(chainId)).toMatchObject({
      aprBps: 900,
      totalDue: totals.totalDue,
      funded: units(2_000_000),
    });
    expect((await loanRow(id)).aprBps).toBe(900);

    // A wallet signs for the loan's rate and the relayer sends it.
    await mint(wallet.address, 3_000_000);
    const funded = await walletFunds(id, 3_000_000, 900);
    expect(await onChain(chainId)).toMatchObject({
      status: 2,
      funded: units(PRINCIPAL),
    });

    // The server records that transaction from the real receipt.
    const view = await fundDirectLoanFromWallet(t.db, gateway, {
      loanId: id,
      userId: walletLender,
      txHash: funded,
      riskAccepted: true,
      nowMs,
    });
    expect(view).toMatchObject({ status: "active", aprBps: 900 });
    const row = await loanRow(id);
    expect(row.chainError).toBeNull();
    // What the database owes is what the book owes.
    const owed = view.installments.reduce(
      (a, r) => a + r.principal + r.interest,
      0,
    );
    expect(BigInt(owed) * 100n).toBe(totals.totalDue);
    // And what its lenders are owed is the book's `lendersDue`, to the Rupiah.
    const lendersDue = await clients.public.readContract({
      address: book,
      abi: directLoanBookAbi,
      functionName: "lendersDue",
      args: [chainId],
    });
    expect(view.lenderDue).toBe(Number(lendersDue / 100n));
  });

  it("takes the rate of a first wallet share from the book's RateSet", async () => {
    const { id, chainId } = await openRequest();
    await mint(wallet.address, 2_000_000);
    const funded = await walletFunds(id, 2_000_000, 1_100);
    expect(await onChain(chainId)).toMatchObject({ aprBps: 1_100 });
    // Still the database knows no rate: the reservation never set one.
    expect((await loanRow(id)).aprBps).toBeNull();
    const view = await fundDirectLoanFromWallet(
      t.db,
      directBookGateway(clients.public),
      {
        loanId: id,
        userId: walletLender,
        txHash: funded,
        riskAccepted: true,
        nowMs,
      },
    );
    expect(view).toMatchObject({ aprBps: 1_100, rateBounds: null });
    expect((await loanRow(id)).chainError).toBeNull();
  });

  it("refuses a signed funding sent at another rate than it was signed for", async () => {
    const { id, chainId } = await openRequest();
    await mint(wallet.address, 2_000_000);
    await reserveWalletFunding(t.db, {
      loanId: id,
      userId: walletLender,
      amount: 2_000_000,
      aprBps: 900,
      nowMs,
    });
    const permit = await fundingPermit(t.db, direct, {
      loanId: id,
      userId: walletLender,
      amount: 2_000_000,
      nowMs,
    });
    const { EIP712Domain: _domain, ...types } = permit.typedData.types;
    const signature = await wallet.signTypedData({
      domain: permit.typedData.domain,
      types,
      primaryType: permit.typedData.primaryType,
      message: {
        ...permit.typedData.message,
        value: BigInt(permit.typedData.message.value),
        validAfter: BigInt(permit.typedData.message.validAfter),
        validBefore: BigInt(permit.typedData.message.validBefore),
      },
    });
    // A relayer that replays the signature with 12%.
    const { id: jobId } = await enqueue(t.db, {
      kind: "walletRelay",
      idempotencyKey: `replay:${permit.salt}`,
      sender: "relayer",
      address: book,
      abi: "directLoanBook",
      functionName: "fundWithAuthorization",
      args: [
        chainId,
        wallet.address,
        units(2_000_000),
        1_200,
        {
          validAfter: BigInt(permit.validAfter),
          validBefore: BigInt(permit.validBefore),
          salt: permit.salt,
          signature,
        },
      ],
    });
    expect(await relay()).toMatchObject({ reverted: 1, confirmed: 0 });
    const [job] = await t.admin
      .select()
      .from(relayerJobs)
      .where(eq(relayerJobs.id, jobId));
    expect(job?.status).toBe("reverted");
    expect(await onChain(chainId)).toMatchObject({ aprBps: 0, funded: 0n });
  });

  it("counts days late in 30-day months, as markDefault does", async () => {
    const { id, chainId } = await openRequest();
    await mint(direct.custody, PRINCIPAL);
    await credit(t.admin, {
      userId: custodyLender,
      kind: "topup",
      amount: PRINCIPAL,
    });
    await fundDirectLoan(t.db, {
      loanId: id,
      userId: custodyLender,
      amount: PRINCIPAL,
      aprBps: 750,
      riskAccepted: true,
      nowMs,
      chain: direct,
    });
    await relay();
    const started = await onChain(chainId);
    expect(started.status).toBe(2);
    const latest = async () =>
      Number((await clients.public.getBlock()).timestamp);
    const markDefault = () =>
      clients.public.simulateContract({
        account: wallet.address,
        address: book,
        abi: directLoanBookAbi,
        functionName: "markDefault",
        args: [chainId],
      });
    const chainLoan = async () => {
      const loan = await onChain(chainId);
      return {
        status: Number(loan.status),
        termMonths: Number(loan.termMonths),
        aprBps: Number(loan.aprBps),
        startedAt: BigInt(loan.startedAt),
        principal: BigInt(loan.principal),
        funded: BigInt(loan.funded),
        totalDue: BigInt(loan.totalDue),
        repaid: BigInt(loan.repaid),
      };
    };
    // 30 days to the first installment, then 90 days of grace: 119 days in is 89 late.
    const start = Number(started.startedAt);
    await rpc("evm_setNextBlockTimestamp", [start + 119 * DAY_S]);
    await rpc("evm_mine", []);
    expect(chainDaysPastDue(await chainLoan(), await latest())).toBe(89);
    await expect(markDefault()).rejects.toThrow();
    await rpc("evm_setNextBlockTimestamp", [start + 121 * DAY_S]);
    await rpc("evm_mine", []);
    expect(chainDaysPastDue(await chainLoan(), await latest())).toBe(91);
    await expect(markDefault()).resolves.toBeDefined();
  });
});
