import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { type Address, type Hex, verifyTypedData } from "viem";
import type { Db } from "../db/client";
import { isUniqueViolation } from "../db/errors";
import { walletTransfers } from "../db/schema";
import { ApiError } from "../errors";
import type { RateSource } from "../integrations/rates";
import { authorizationTypedData, type UsdcGateway } from "../integrations/usdc";
import { MIN_TOPUP, SWAP_SOURCE, settleWalletTopup } from "./wallet";

/** The most one swap may be worth, in Rupiah. */
const MAX_SWAP = 25_000_000;
/** How long a quoted rate holds, and the signature stays usable. */
const QUOTE_TTL_S = 600;
/** A transfer still unseen after this can no longer be accepted by the chain. */
const GIVE_UP_MS = 3_600_000;

export interface SwapDeps {
  db: Db;
  gateway: UsdcGateway | null;
  /** Secret that ties a quote to one account. */
  quoteKey: Uint8Array;
  nowMs: number;
}

interface QuoteTerms {
  userId: string;
  from: Address;
  units: number;
  idr: number;
  validBefore: number;
}

export function requireGateway(gateway: UsdcGateway | null): UsdcGateway {
  if (!gateway) throw new ApiError(409, "USDC_UNAVAILABLE");
  return gateway;
}

/**
 * The transfer's nonce commits to every term of the quote and to the account, so
 * nothing needs to be stored: a changed amount, rate or user changes the nonce
 * and the signature no longer matches.
 */
function quoteNonce(key: Uint8Array, terms: QuoteTerms): Hex {
  const message = [
    "usdc-quote:v1",
    terms.userId,
    terms.from.toLowerCase(),
    terms.units,
    terms.idr,
    terms.validBefore,
  ].join("|");
  return `0x${createHmac("sha256", key).update(message).digest("hex")}`;
}

/** Whole Rupiah for USDC base units, working in hundredths of a Rupiah. */
const rupiahFor = (units: number, idrPerUsdc: number): number =>
  Math.floor((units * Math.round(idrPerUsdc * 100)) / 100_000_000);

/** The fewest USDC base units that buy at least `idr` Rupiah at this rate. */
export const unitsFor = (idr: number, idrPerUsdc: number): number =>
  Math.ceil((idr * 100_000_000) / Math.round(idrPerUsdc * 100));

export async function quoteSwap(
  deps: SwapDeps & { rate: RateSource },
  input: { userId: string; from: Address; units: number },
) {
  const { idrPerUsdc } = await deps.rate();
  return priceSwap(deps, { ...input, idrPerUsdc });
}

/**
 * A quote for the USDC that buys `idr` Rupiah: the lender thinks in Rupiah and
 * never picks a USDC amount. Small amounts are raised to the top-up minimum;
 * what is left over stays in the saldo.
 */
export async function quoteSwapForRupiah(
  deps: SwapDeps & { rate: RateSource },
  input: { userId: string; from: Address; idr: number },
) {
  const { idrPerUsdc } = await deps.rate();
  const units = unitsFor(Math.max(input.idr, MIN_TOPUP), idrPerUsdc);
  return {
    units,
    ...(await priceSwap(deps, {
      userId: input.userId,
      from: input.from,
      units,
      idrPerUsdc,
    })),
  };
}

async function priceSwap(
  deps: SwapDeps,
  input: { userId: string; from: Address; units: number; idrPerUsdc: number },
) {
  const gateway = requireGateway(deps.gateway);
  const { idrPerUsdc } = input;
  const idr = rupiahFor(input.units, idrPerUsdc);
  if (idr < MIN_TOPUP || idr > MAX_SWAP) {
    throw new ApiError(422, "TRANSFER_LIMIT");
  }
  const validBefore = Math.floor(deps.nowMs / 1000) + QUOTE_TTL_S;
  const nonce = quoteNonce(deps.quoteKey, {
    userId: input.userId,
    from: input.from,
    units: input.units,
    idr,
    validBefore,
  });
  const data = authorizationTypedData(gateway, {
    from: input.from,
    value: BigInt(input.units),
    validBefore,
    nonce,
  });
  return {
    idr,
    idrPerUsdc,
    validBefore,
    // The shape `eth_signTypedData_v4` takes, with numbers as text.
    typedData: {
      ...data,
      types: {
        EIP712Domain: [
          { name: "name", type: "string" },
          { name: "version", type: "string" },
          { name: "chainId", type: "uint256" },
          { name: "verifyingContract", type: "address" },
        ],
        ...data.types,
      },
      message: {
        ...data.message,
        value: String(data.message.value),
        validAfter: "0",
        validBefore: String(validBefore),
      },
    },
  };
}

type TransferRow = typeof walletTransfers.$inferSelect;

/** Credits or closes one submitted swap, from what the chain says about it. */
export async function settleSwap(
  db: Db,
  gateway: UsdcGateway,
  row: Pick<TransferRow, "id" | "referenceId" | "providerId" | "createdAt">,
  nowMs: number,
  options: { wait: boolean } = { wait: false },
): Promise<"pending" | "succeeded" | "failed"> {
  const receipt = await gateway.receipt(row.providerId as Hex, options);
  if (receipt === "success") {
    // Amount 0 means: credit what the quote recorded.
    await settleWalletTopup(db, {
      referenceId: row.referenceId,
      amount: 0,
      nowMs,
    });
    return "succeeded";
  }
  const expired = nowMs - row.createdAt.getTime() > GIVE_UP_MS;
  if (receipt === null && !expired) return "pending";
  await db
    .update(walletTransfers)
    .set({
      status: "failed",
      failureCode: receipt === "reverted" ? "REVERTED" : "EXPIRED",
      updatedAt: new Date(nowMs),
    })
    // Another check may have credited it meanwhile.
    .where(
      and(
        eq(walletTransfers.id, row.id),
        eq(walletTransfers.status, "pending"),
      ),
    );
  return "failed";
}

export async function executeSwap(
  deps: SwapDeps,
  input: QuoteTerms & { signature: Hex },
): Promise<{
  id: string;
  status: string;
  txHash: string | null;
  repeated?: true;
}> {
  const gateway = requireGateway(deps.gateway);
  const nonce = quoteNonce(deps.quoteKey, input);
  const referenceId = `usdc-${nonce}`;
  const find = async () => {
    const [row] = await deps.db
      .select()
      .from(walletTransfers)
      .where(eq(walletTransfers.referenceId, referenceId));
    return row;
  };
  // Sending the same signed quote again reports what happened to the first.
  const earlier = await find();
  if (earlier)
    return {
      id: earlier.id,
      status: earlier.status,
      txHash: earlier.providerId,
      repeated: true,
    };

  if (input.validBefore <= Math.floor(deps.nowMs / 1000)) {
    throw new ApiError(409, "QUOTE_EXPIRED");
  }
  const authorization = {
    from: input.from,
    value: BigInt(input.units),
    validBefore: input.validBefore,
    nonce,
    // MockIDRX has 2 decimals: a swap that pays less than the quoted Rupiah is refused.
    minIdrxOut: BigInt(input.idr) * 100n,
  };
  const genuine = await verifyTypedData({
    ...authorizationTypedData(gateway, authorization),
    address: input.from,
    signature: input.signature,
  }).catch(() => false);
  if (!genuine) throw new ApiError(422, "INVALID_SIGNATURE");
  if ((await gateway.balanceOf(input.from)) < authorization.value) {
    throw new ApiError(409, "INSUFFICIENT_USDC");
  }

  let recorded: TransferRow | undefined;
  try {
    await gateway.submit(
      { ...authorization, signature: input.signature },
      async (hash) => {
        [recorded] = await deps.db
          .insert(walletTransfers)
          .values({
            userId: input.userId,
            kind: "topup",
            amount: input.idr,
            status: "pending",
            referenceId,
            providerId: hash,
            bank: SWAP_SOURCE,
            createdAt: new Date(deps.nowMs),
          })
          .returning();
      },
    );
  } catch (error) {
    // A twin request got there first.
    if (isUniqueViolation(error, ["wallet_transfers_reference_id_unique"])) {
      const twin = await find();
      if (twin)
        return {
          id: twin.id,
          status: twin.status,
          txHash: twin.providerId,
          repeated: true,
        };
    }
    console.error("usdc transfer could not be sent", error);
    // Recorded means it may have reached the chain: the next read decides.
    if (!recorded) throw new ApiError(502, "USDC_TRANSFER_FAILED");
    return { id: recorded.id, status: "pending", txHash: recorded.providerId };
  }
  if (!recorded) throw new Error("usdc transfer was sent but not recorded");
  const status = await settleSwap(deps.db, gateway, recorded, deps.nowMs, {
    wait: true,
  }).catch((error) => {
    console.error("usdc transfer could not be checked", error);
    return "pending" as const;
  });
  return { id: recorded.id, status, txHash: recorded.providerId };
}
