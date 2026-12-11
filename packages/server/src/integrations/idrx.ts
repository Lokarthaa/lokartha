import {
  type Address,
  type Hex,
  isAddressEqual,
  parseAbi,
  parseEventLogs,
  TransactionReceiptNotFoundError,
} from "viem";
import { chainClients } from "../chain/clients";
import type { ChainConfig } from "../chain/config";

const ABI = parseAbi([
  "function balanceOf(address account) view returns (uint256)",
  "function mintToWallet(address to, uint256 amount, bytes32 ref)",
  "function refUsed(bytes32 ref) view returns (bool)",
  "function nonces(address owner) view returns (uint256)",
  "event Transfer(address indexed from, address indexed to, uint256 value)",
]);

/** A pay-out that definitely sent nothing: refused before broadcast, or mined and reverted. */
export class IdrxRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdrxRefused";
  }
}

/** What the server needs from the MockIDRX token: balances, deposits into custody, and pay-outs. */
export interface IdrxGateway {
  chainId: number;
  token: Address;
  /** The bridge account: IDRX sent here is what backs the Rupiah saldo. */
  custody: Address;
  /** MockIDRX units (2 decimals). */
  balanceOf(owner: Address): Promise<bigint>;
  /**
   * The transfer into custody (or into `to`) that transaction `hash` made, or null while it is
   * unknown, still pending, reverted, or made no such transfer.
   */
  deposit(
    hash: Hex,
    to?: Address,
  ): Promise<{ from: Address; units: bigint } | null>;
  /**
   * Mints `units` to `to` with the bridge role and resolves with the hash once it is mined. Throws
   * `IdrxRefused` when nothing was sent; any other error means the outcome is unknown.
   */
  payOut(to: Address, units: bigint, ref: Hex): Promise<Hex>;
  /** Whether a pay-out reference was already used on the token, i.e. the mint happened. */
  minted(ref: Hex): Promise<boolean>;
  /** The owner's next ERC-2612 permit nonce. */
  nonces?(owner: Address): Promise<bigint>;
}

/** MockIDRX on the configured chain, with the bridge account (whose key the server holds) as custody. */
export function chainIdrx(chain: ChainConfig): IdrxGateway {
  const clients = chainClients(chain);
  const bridge = clients.wallets.bridge;
  const token = chain.deployments.mockIdrx;
  const custody = bridge.account.address;
  // One transaction is prepared and sent at a time, so nonces do not collide.
  let queue: Promise<unknown> = Promise.resolve();

  return {
    chainId: chain.chainId,
    token,
    custody,
    balanceOf: (owner) =>
      clients.public.readContract({
        address: token,
        abi: ABI,
        functionName: "balanceOf",
        args: [owner],
      }),
    async deposit(hash, to = custody) {
      let receipt: Awaited<
        ReturnType<typeof clients.public.getTransactionReceipt>
      >;
      try {
        receipt = await clients.public.getTransactionReceipt({ hash });
      } catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return null;
        throw error;
      }
      if (receipt.status !== "success") return null;
      const moves = parseEventLogs({
        abi: ABI,
        eventName: "Transfer",
        logs: receipt.logs.filter((log) => isAddressEqual(log.address, token)),
      }).filter((log) => isAddressEqual(log.args.to, to));
      const first = moves[0];
      if (!first) return null;
      // One sender per deposit: a transaction that moved tokens from several holders is not one.
      const from = first.args.from;
      const units = moves
        .filter((log) => isAddressEqual(log.args.from, from))
        .reduce((sum, log) => sum + log.args.value, 0n);
      return { from, units };
    },
    nonces: (owner) =>
      clients.public.readContract({
        address: token,
        abi: ABI,
        functionName: "nonces",
        args: [owner],
      }),
    minted: (ref) =>
      clients.public.readContract({
        address: token,
        abi: ABI,
        functionName: "refUsed",
        args: [ref],
      }),
    payOut(to, units, ref) {
      const run = queue.then(async () => {
        let hash: Hex;
        try {
          hash = await bridge.writeContract({
            address: token,
            abi: ABI,
            functionName: "mintToWallet",
            args: [to, units, ref],
          });
        } catch (error) {
          // Estimation or the node refused it: nothing was broadcast.
          throw new IdrxRefused(String(error));
        }
        // From here the transaction may be mined whatever happens to this call.
        const receipt = await clients.public.waitForTransactionReceipt({
          hash,
          timeout: 60_000,
        });
        if (receipt.status !== "success")
          throw new IdrxRefused("mint reverted");
        return hash;
      });
      queue = run.catch(() => undefined);
      return run;
    },
  };
}
