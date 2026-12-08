/**
 * Saldo proofs: each settled saldo transfer that moved no IDRX itself gets one
 * custody mint (money in) or burn (money out), queued once, oldest first; the
 * wallet and the on-chain list then show its hash.
 */
import { eq } from "drizzle-orm";
import { getAddress } from "viem";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { relayerJobs, users, walletTransfers } from "../db/schema";
import { type TestApp, testApp } from "../test/app";
import { TEST_NOW_MS } from "../test/auth";
import { onchainTransactions } from "./onchain-proof";
import { queueSaldoProofs, saldoProofKey, saldoRef } from "./saldo-chain";
import { walletView } from "./wallet";

const USER = "did:privy:saldo-proof";
const chain = {
  idrx: getAddress("0x7777777777777777777777777777777777777777"),
  custody: getAddress("0x8888888888888888888888888888888888888888"),
};
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

let t: TestApp;
let userId: string;
beforeAll(async () => {
  t = await testApp({}, TEST_NOW_MS);
});
afterAll(async () => {
  await t.close();
});

const transfer = (
  referenceId: string,
  values: Partial<typeof walletTransfers.$inferInsert>,
) =>
  t.admin
    .insert(walletTransfers)
    .values({
      userId,
      kind: "topup",
      amount: 100_000,
      status: "succeeded",
      referenceId,
      ...values,
    })
    .returning({ id: walletTransfers.id })
    .then(([row]) => row?.id ?? "");

beforeEach(async () => {
  await t.reset();
  await t.call(USER, "GET", "/me");
  const [row] = await t.db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.privyDid, USER));
  userId = row?.id ?? "";
});

describe("queueSaldoProofs", () => {
  it("mints for a top-up and burns for a pay-out, once each", async () => {
    const topup = await transfer("wt-in", {
      bank: "CHECKOUT",
      createdAt: new Date(TEST_NOW_MS - 2_000),
    });
    const payout = await transfer("wt-out", {
      kind: "withdraw",
      amount: 40_000,
      bank: "BCA",
      createdAt: new Date(TEST_NOW_MS - 1_000),
    });
    // Moved IDRX itself, still pending, or failed: nothing to add.
    await transfer("idrx-in", { bank: "IDRX", providerId: hash(9) });
    await transfer("wt-wait", { status: "pending" });
    await transfer("wt-fail", { kind: "withdraw", status: "failed" });

    expect(await queueSaldoProofs(t.db, chain)).toBe(2);
    expect(await queueSaldoProofs(t.db, chain)).toBe(0);

    const jobs = await t.db.select().from(relayerJobs);
    const byKey = new Map(jobs.map((job) => [job.idempotencyKey, job]));
    expect(byKey.get(saldoProofKey(topup))).toMatchObject({
      kind: "saldoProof",
      sender: "bridge",
      functionName: "mintToWallet",
      args: [chain.custody, "10000000", saldoRef(topup)],
    });
    expect(byKey.get(saldoProofKey(payout))).toMatchObject({
      functionName: "redeem",
      args: ["4000000"],
    });
    // The mint goes out before the burn it backs.
    const order = jobs
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map((job) => job.idempotencyKey);
    expect(order).toEqual([saldoProofKey(topup), saldoProofKey(payout)]);
  });

  it("shows the mined hash in the wallet and the on-chain list", async () => {
    const topup = await transfer("wt-in", { bank: "CHECKOUT" });
    await queueSaldoProofs(t.db, chain);
    await t.admin
      .update(relayerJobs)
      .set({ status: "confirmed", txHash: hash(1) })
      .where(eq(relayerJobs.idempotencyKey, saldoProofKey(topup)));

    const wallet = await walletView(
      t.db,
      { integrations: { xendit: null } } as never,
      userId,
    );
    expect(wallet.transfers[0]?.txHash).toBe(hash(1));
    const list = await onchainTransactions(t.db, userId);
    expect(list).toEqual([
      expect.objectContaining({
        kind: "topup",
        amount: 100_000,
        status: "confirmed",
        txHash: hash(1),
      }),
    ]);
  });
});
