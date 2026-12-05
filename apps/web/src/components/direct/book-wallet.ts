"use client";

/**
 * Stage 2: a lender's own wallet talks to the public loan book directly. It
 * funds a request (approve, then fund), takes returns out (claim) and takes a
 * cancelled request's share back (refund). After each transaction is mined
 * the server checks its receipt and records it. Nothing here touches the saldo.
 */
import type { ConnectedWallet } from "@privy-io/react-auth";
import {
  type Address,
  decodeFunctionResult,
  encodeFunctionData,
  type Hex,
  isAddressEqual,
  type Log,
  parseAbi,
  parseEventLogs,
} from "viem";
import type { ApiCall } from "@/lib/use-api";

const IDRX = parseAbi([
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
]);
const BOOK = parseAbi([
  "function fund(bytes32 id, uint256 amount)",
  "function claim(bytes32 id)",
  "function refund(bytes32 id)",
]);
/**
 * InvoiceBook (stage 3): `fund` has the same selector and returns the share
 * token; returns and refunds go by token, to whoever holds it.
 */
const INVOICE_BOOK = parseAbi([
  "function claim(uint256 tokenId)",
  "function refund(uint256 tokenId)",
  "event Funded(bytes32 indexed id, address indexed lender, uint256 tokenId, uint256 amount, uint256 funded)",
]);

/** MockIDRX has 2 decimals: 100 units are one Rupiah. */
const UNITS = 100n;
/** How long to wait for a transaction to be mined: 2 s × 60. */
const POLL_MS = 2_000;
const POLLS = 60;

type Provider = Awaited<ReturnType<ConnectedWallet["getEthereumProvider"]>>;

/** What the page shows while the wallet works, in plain words. */
export type LangkahWallet = "setujui" | "danai" | "ambil" | "mencatat";

export const KATA_LANGKAH: Record<LangkahWallet, string> = {
  setujui: "Setujui di wallet",
  danai: "Danai di wallet",
  ambil: "Ambil di wallet",
  mencatat: "Mencatat",
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function send(
  provider: Provider,
  from: string,
  to: Address,
  data: Hex,
): Promise<Hex> {
  return (await provider.request({
    method: "eth_sendTransaction",
    params: [{ from, to, data }],
  })) as Hex;
}

/** Waits until the wallet's network has mined `hash`; throws if it reverted. */
async function mined(provider: Provider, hash: Hex): Promise<Log[]> {
  for (let i = 0; i < POLLS; i++) {
    const receipt = (await provider.request({
      method: "eth_getTransactionReceipt",
      params: [hash],
    })) as { status?: string; logs?: Log[] } | null;
    if (receipt?.status) {
      if (receipt.status !== "0x1") {
        throw new Error("Transaksi di wallet gagal. Uangmu tidak berpindah.");
      }
      return receipt.logs ?? [];
    }
    await sleep(POLL_MS);
  }
  throw new Error(
    "Transaksinya belum selesai di jaringan. Cek lagi sebentar lagi.",
  );
}

/**
 * Has the server record a mined transaction. A receipt the server's node does
 * not know yet is retried for a while.
 */
async function record(call: ApiCall, path: string, body: object) {
  for (let i = 0; i < 15; i++) {
    try {
      return await call(path, { body });
    } catch (cause) {
      if ((cause as { code?: string }).code !== "NO_MATCHING_ONCHAIN_EVENT") {
        throw cause;
      }
      await sleep(POLL_MS);
    }
  }
  throw new Error("Transaksinya belum terbaca. Coba catat lagi sebentar.");
}

/**
 * Funds `rupiah` of a request from the wallet: holds the room for 10 minutes,
 * switches network, approves the book only if its allowance is short, funds,
 * waits, then has it recorded. On InvoiceBook it returns the share token the
 * wallet got (from the Funded event); otherwise null.
 */
export async function danaiDariWallet(
  call: ApiCall,
  wallet: ConnectedWallet,
  input: {
    chainId: number;
    token: Address;
    book: Address;
    chainLoanId: Hex;
    loanId: string;
    rupiah: number;
    onLangkah: (langkah: LangkahWallet) => void;
  },
): Promise<{ tokenId: string | null }> {
  // Hold the room first, so a saldo share cannot take it while the wallet sends.
  await call(`/direct-loans/${input.loanId}/fund-wallet/reserve`, {
    body: { amount: input.rupiah },
  });
  await wallet.switchChain(input.chainId);
  const provider = await wallet.getEthereumProvider();
  const amount = BigInt(input.rupiah) * UNITS;
  const raw = (await provider.request({
    method: "eth_call",
    params: [
      {
        to: input.token,
        data: encodeFunctionData({
          abi: IDRX,
          functionName: "allowance",
          args: [wallet.address as Address, input.book],
        }),
      },
      "latest",
    ],
  })) as Hex;
  const allowance = decodeFunctionResult({
    abi: IDRX,
    functionName: "allowance",
    data: raw,
  });
  if (allowance < amount) {
    input.onLangkah("setujui");
    await mined(
      provider,
      await send(
        provider,
        wallet.address,
        input.token,
        encodeFunctionData({
          abi: IDRX,
          functionName: "approve",
          args: [input.book, amount],
        }),
      ),
    );
  }
  input.onLangkah("danai");
  const hash = await send(
    provider,
    wallet.address,
    input.book,
    encodeFunctionData({
      abi: BOOK,
      functionName: "fund",
      args: [input.chainLoanId, amount],
    }),
  );
  const logs = await mined(provider, hash);
  input.onLangkah("mencatat");
  await record(call, `/direct-loans/${input.loanId}/fund-wallet`, {
    txHash: hash,
    riskAccepted: true,
  });
  return { tokenId: fundedToken(logs, input.book, input.chainLoanId) };
}

/** The share token in an InvoiceBook Funded event of this loan, if any. */
export function fundedToken(
  logs: Log[],
  book: Address,
  chainLoanId: Hex,
): string | null {
  const event = parseEventLogs({
    abi: INVOICE_BOOK,
    eventName: "Funded",
    logs,
    strict: false,
  }).find(
    (log) =>
      isAddressEqual(log.address, book) &&
      log.args.id?.toLowerCase() === chainLoanId.toLowerCase(),
  );
  return event?.args.tokenId === undefined
    ? null
    : event.args.tokenId.toString();
}

/**
 * Takes returns (`claim`) or a cancelled request's share (`refund`) into the
 * wallet. An invoice goes by share token: pass `tokenId`.
 */
export async function ambilKeWallet(
  call: ApiCall,
  wallet: ConnectedWallet,
  input: {
    chainId: number;
    book: Address;
    chainLoanId: Hex;
    loanId: string;
    jenis: "claim" | "refund";
    tokenId?: string | undefined;
    onLangkah: (langkah: LangkahWallet) => void;
  },
): Promise<void> {
  await wallet.switchChain(input.chainId);
  const provider = await wallet.getEthereumProvider();
  input.onLangkah("ambil");
  const hash = await send(
    provider,
    wallet.address,
    input.book,
    input.tokenId === undefined
      ? encodeFunctionData({
          abi: BOOK,
          functionName: input.jenis,
          args: [input.chainLoanId],
        })
      : encodeFunctionData({
          abi: INVOICE_BOOK,
          functionName: input.jenis,
          args: [BigInt(input.tokenId)],
        }),
  );
  await mined(provider, hash);
  input.onLangkah("mencatat");
  await record(
    call,
    `/direct-loans/${input.loanId}/${input.jenis === "claim" ? "claim-wallet" : "refund-wallet"}`,
    { txHash: hash },
  );
}

/** What the server quotes for the Rupiah a lender is short of. */
interface UsdcFundingQuote {
  units: number;
  idr: number;
  validBefore: number;
  typedData: unknown;
}

/**
 * Funds a loan with the USDC in the lender's wallet, in one signature: the
 * server swaps what the saldo is short of and funds the loan from the saldo.
 * The wallet pays no gas.
 */
export async function danaiPakaiUsdc(
  call: ApiCall,
  wallet: ConnectedWallet,
  input: {
    chainId: number;
    loanId: string;
    rupiah: number;
    onLangkah: (langkah: LangkahWallet) => void;
  },
): Promise<void> {
  const quote = await call<UsdcFundingQuote>(
    `/direct-loans/${input.loanId}/fund-usdc/quote`,
    { body: { from: wallet.address, amount: input.rupiah } },
  );
  input.onLangkah("setujui");
  await wallet.switchChain(input.chainId);
  const provider = await wallet.getEthereumProvider();
  const signature = await provider.request({
    method: "eth_signTypedData_v4",
    params: [wallet.address, JSON.stringify(quote.typedData)],
  });
  input.onLangkah("mencatat");
  const result = await call<{ status: string }>(
    `/direct-loans/${input.loanId}/fund-usdc`,
    {
      body: {
        from: wallet.address,
        units: quote.units,
        idr: quote.idr,
        validBefore: quote.validBefore,
        signature,
        amount: input.rupiah,
        riskAccepted: true,
      },
    },
  );
  if (result.status === "pending") {
    throw new Error(
      "Penukaran USDC masih diproses. Rupiah-nya masuk saldo sebentar lagi; setelah itu tekan danai lagi.",
    );
  }
}
