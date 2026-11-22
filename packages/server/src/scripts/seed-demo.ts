/**
 * Seeds one demo koperasi on a local anvil chain: the signer accounts, a
 * `createPool` transaction, and an active borrower membership for one Privy
 * DID. Idempotent enough to re-run for the same slug and DID.
 *
 * Usage:
 *   bun run demo:seed -- --did did:privy:abc123 [--name "Koperasi Demo"] [--slug demo]
 *
 * Prerequisites: `bun run contracts:deploy:local` has written
 * contracts/deployments/31337.json, and DATABASE_URL / COLUMN_ENCRYPTION_KEY
 * are set in .env.local.
 */

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  getAddress,
  type Hex,
  http,
  type PublicClient,
} from "viem";
import { mnemonicToAccount } from "viem/accounts";
import { readDeployments } from "../chain/deployments";
import { ANVIL_MNEMONIC, LOCAL_CHAIN_ID } from "../chain/dev-keys";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { borrowers, koperasi, koperasiMembers, users } from "../db/schema";
import { newRef } from "../refs";
import {
  confirmPoolTransaction,
  preparePoolTransaction,
} from "../services/pool-provisioning";

function flag(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const did = flag("did") ?? process.env.DEMO_BORROWER_DID;
const name = flag("name") ?? "Koperasi Demo";
const slug = flag("slug") ?? "demo";

if (!did) {
  console.error("Missing --did did:privy:... (the borrower's Privy DID).");
  process.exit(1);
}
const borrowerDid: string = did;
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error("Missing DATABASE_URL (put it in .env.local).");
  process.exit(1);
}
const columnKey = decodeKey(process.env.COLUMN_ENCRYPTION_KEY);
if (!columnKey) {
  console.error(
    "Missing or invalid COLUMN_ENCRYPTION_KEY (64 hex or 44 base64).",
  );
  process.exit(1);
}

const rpcUrl = process.env.CHAIN_RPC_URL ?? "http://127.0.0.1:8545";
const deploymentsFile =
  process.env.DEPLOYMENTS_FILE ?? "contracts/deployments/31337.json";
const deployments = readDeployments(deploymentsFile);
if (deployments.chainId !== LOCAL_CHAIN_ID) {
  console.error(
    `Expected a local deployment (chain ${LOCAL_CHAIN_ID}), got ${deployments.chainId}.`,
  );
  process.exit(1);
}

const key = (index: number): Hex => {
  const raw = mnemonicToAccount(ANVIL_MNEMONIC, {
    addressIndex: index,
  }).getHdKey().privateKey;
  if (!raw) throw new Error(`no key at index ${index}`);
  return `0x${Buffer.from(raw).toString("hex")}`;
};

const chain = defineChain({
  id: LOCAL_CHAIN_ID,
  name: "anvil",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [rpcUrl] } },
});
const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
const wallet = createWalletClient({
  account: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 0 }),
  chain,
  transport: http(rpcUrl),
});

const config = {
  columnKey,
  chain: {
    rpcUrl,
    chainId: LOCAL_CHAIN_ID,
    keys: { bridge: key(4) },
    feeRecipient: mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: 11 })
      .address,
    deployments,
  },
} as unknown as ApiConfig;

function decodeKey(value: string | undefined): Uint8Array | undefined {
  if (!value) return undefined;
  if (/^[0-9a-fA-F]{64}$/.test(value))
    return new Uint8Array(Buffer.from(value, "hex"));
  if (/^[A-Za-z0-9+/]{43}=$/.test(value)) {
    const bytes = new Uint8Array(Buffer.from(value, "base64"));
    return bytes.length === 32 ? bytes : undefined;
  }
  return undefined;
}

const sql = postgres(databaseUrl);
const db = drizzle(sql) as unknown as Db;

const STAFF = [
  { role: "koperasi_officer", index: 6 },
  { role: "koperasi_manager", index: 7 },
  { role: "koperasi_supervisor", index: 8 },
] as const;

async function ensureUser(
  privyDid: string,
  walletIndex?: number,
): Promise<string> {
  const address =
    walletIndex === undefined
      ? undefined
      : mnemonicToAccount(ANVIL_MNEMONIC, { addressIndex: walletIndex })
          .address;
  const [row] = await db
    .insert(users)
    .values({
      privyDid,
      ...(address
        ? { walletAddress: getAddress(address), walletBoundAt: new Date() }
        : {}),
    })
    .onConflictDoUpdate({
      target: users.privyDid,
      set: address
        ? { walletAddress: getAddress(address), walletBoundAt: new Date() }
        : { privyDid },
    })
    .returning({ id: users.id });
  if (!row) throw new Error(`user upsert failed for ${privyDid}`);
  return row.id;
}

async function main(): Promise<void> {
  const [existing] = await db
    .select()
    .from(koperasi)
    .where(eq(koperasi.slug, slug));
  const target =
    existing ??
    (await db.insert(koperasi).values({ name, slug }).returning())[0];
  if (!target) throw new Error("koperasi insert failed");
  console.log(`koperasi ${target.id} (${slug})`);

  let managerUserId: string | undefined;
  for (const staff of STAFF) {
    const userId = await ensureUser(
      `did:privy:seed-${slug}-${staff.role}`,
      staff.index,
    );
    if (staff.role === "koperasi_manager") managerUserId = userId;
    await db
      .insert(koperasiMembers)
      .values({
        userId,
        koperasiId: target.id,
        role: staff.role,
        status: "active",
      })
      .onConflictDoUpdate({
        target: [
          koperasiMembers.userId,
          koperasiMembers.koperasiId,
          koperasiMembers.role,
        ],
        set: { status: "active" },
      });
  }

  const borrowerUserId = await ensureUser(borrowerDid);
  const [borrower] = await db
    .insert(borrowers)
    .values({
      userId: borrowerUserId,
      koperasiId: target.id,
      applicantRef: newRef(),
      businessName: "Warung Demo",
      businessType: "Warung / kios makanan",
      address: "Jl. Demo No. 1, Bandung",
    })
    .onConflictDoUpdate({
      target: [borrowers.userId, borrowers.koperasiId],
      set: { businessName: "Warung Demo" },
    })
    .returning({ applicantRef: borrowers.applicantRef });
  await db
    .insert(koperasiMembers)
    .values({
      userId: borrowerUserId,
      koperasiId: target.id,
      role: "borrower",
      status: "active",
    })
    .onConflictDoUpdate({
      target: [
        koperasiMembers.userId,
        koperasiMembers.koperasiId,
        koperasiMembers.role,
      ],
      set: { status: "active" },
    });

  if (!target.poolAddress) {
    const prepared = await preparePoolTransaction(db, config, target);
    const hash = await wallet.sendTransaction({
      to: prepared.to,
      data: prepared.data,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    if (receipt.status !== "success")
      throw new Error(`createPool reverted: ${hash}`);
    const pool = await confirmPoolTransaction(
      { db, config, client: publicClient as PublicClient },
      target,
      hash,
      managerUserId ?? borrowerUserId,
    );
    console.log(
      `pool ${pool.poolAddress} governance ${pool.governanceAddress}`,
    );
  } else {
    console.log(`pool ${target.poolAddress} (existing)`);
  }

  console.log(
    JSON.stringify(
      {
        koperasiId: target.id,
        koperasiSlug: target.slug,
        borrowerDid: did,
        applicantRef: borrower?.applicantRef,
      },
      null,
      2,
    ),
  );
}

main()
  .then(async () => {
    await sql.end();
  })
  .catch(async (error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    await sql.end();
    process.exit(1);
  });
