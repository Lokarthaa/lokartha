import {
  type Address,
  encodeFunctionData,
  type Hex,
  keccak256,
  parseAbi,
  parseSignature,
  TransactionReceiptNotFoundError,
} from "viem";
import { chainClients } from "../chain/clients";
import type { ChainConfig } from "../chain/config";

/**
 * Circle's USDC per chain. Base Sepolia is from Circle's "USDC on test
 * networks" page; its EIP-712 domain (name "USDC", version "2") was checked
 * against the contract's DOMAIN_SEPARATOR.
 */
const USDC_BY_CHAIN: Record<number, Address> = {
  84532: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
};

const ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, uint8 v, bytes32 r, bytes32 s)",
]);

export interface Authorization {
  from: Address;
  /** USDC base units (6 decimals). */
  value: bigint;
  /** Unix seconds after which the chain refuses it. */
  validBefore: number;
  nonce: Hex;
}

export type SignedAuthorization = Authorization & { signature: Hex };

/** The EIP-3009 message a holder signs, so that someone else can pay the gas. */
export function authorizationTypedData(
  gateway: Pick<UsdcGateway, "chainId" | "token" | "treasury">,
  authorization: Authorization,
) {
  return {
    domain: {
      name: "USDC",
      version: "2",
      chainId: gateway.chainId,
      verifyingContract: gateway.token,
    },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization" as const,
    message: {
      from: authorization.from,
      to: gateway.treasury,
      value: authorization.value,
      validAfter: 0n,
      validBefore: BigInt(authorization.validBefore),
      nonce: authorization.nonce,
    },
  };
}

/** What the swap needs from the chain. */
export interface UsdcGateway {
  chainId: number;
  token: Address;
  /** Where swapped USDC goes. */
  treasury: Address;
  balanceOf(owner: Address): Promise<bigint>;
  /**
   * Submits a signed transfer to the treasury. `record` gets the transaction
   * hash before anything is broadcast, so a send that times out is still known.
   * A transfer the chain would refuse throws before `record` runs.
   */
  submit(
    authorization: SignedAuthorization,
    record: (hash: Hex) => Promise<void>,
  ): Promise<void>;
  /** How a submitted transfer ended; null while unknown. */
  receipt(
    hash: Hex,
    /** Wait briefly for it, instead of answering with what is known now. */
    options?: { wait: boolean },
  ): Promise<"success" | "reverted" | null>;
}

const RECEIPT_WAIT_MS = 15_000;

/**
 * USDC on the configured chain, with the relayer paying the gas and the bridge
 * account (whose key the server holds) as treasury. Null on a chain without it.
 */
export function chainUsdc(chain: ChainConfig): UsdcGateway | null {
  const token = USDC_BY_CHAIN[chain.chainId];
  if (!token) return null;
  const clients = chainClients(chain);
  const relayer = clients.wallets.relayer;
  const treasury = clients.wallets.bridge.account.address;
  // One transaction is prepared and sent at a time, so nonces do not collide.
  let queue: Promise<unknown> = Promise.resolve();

  async function send(
    authorization: SignedAuthorization,
    record: (hash: Hex) => Promise<void>,
  ): Promise<void> {
    const { r, s, yParity } = parseSignature(authorization.signature);
    const data = encodeFunctionData({
      abi: ABI,
      functionName: "transferWithAuthorization",
      args: [
        authorization.from,
        treasury,
        authorization.value,
        0n,
        BigInt(authorization.validBefore),
        authorization.nonce,
        yParity + 27,
        r,
        s,
      ],
    });
    const to = token as Address;
    // A refusal shows up here, before any gas is spent.
    await clients.public.call({ account: relayer.account, to, data });
    const nonce = await clients.public.getTransactionCount({
      address: relayer.account.address,
      blockTag: "pending",
    });
    const request = await relayer.prepareTransactionRequest({
      to,
      data,
      nonce,
    });
    const raw = await relayer.signTransaction(request);
    await record(keccak256(raw));
    await clients.public.sendRawTransaction({ serializedTransaction: raw });
  }

  return {
    chainId: chain.chainId,
    token,
    treasury,
    balanceOf: (owner) =>
      clients.public.readContract({
        address: token,
        abi: ABI,
        functionName: "balanceOf",
        args: [owner],
      }),
    submit(authorization, record) {
      const next = queue.then(() => send(authorization, record));
      queue = next.catch(() => {});
      return next;
    },
    async receipt(hash, options) {
      try {
        const receipt = options?.wait
          ? await clients.public.waitForTransactionReceipt({
              hash,
              timeout: RECEIPT_WAIT_MS,
            })
          : await clients.public.getTransactionReceipt({ hash });
        return receipt.status;
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        if ((error as Error).name === "WaitForTransactionReceiptTimeoutError") {
          return null;
        }
        throw error;
      }
    },
  };
}
