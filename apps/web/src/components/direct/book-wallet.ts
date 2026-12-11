"use client";

/**
 * Stage 2: a lender's own wallet acts on the public loan book. The wallet only
 * signs: funding is an EIP-3009 authorization the book pulls, bound to that
 * loan; returns (`claimFor`) and refunds (`refundFor`) pay only the wallet and
 * need no signature. Lokartha's relayer sends the transaction, so the wallet
 * needs no ETH. Once it is mined the server checks the receipt and records
 * it. Nothing here touches the saldo.
 */
import type { ConnectedWallet } from "@privy-io/react-auth";
import {
  type Address,
  type Hex,
  isAddressEqual,
  type Log,
  parseAbi,
  parseEventLogs,
} from "viem";
import type { ApiCall } from "@/lib/use-api";

/** InvoiceBook (stage 3): funding returns the share token in its event. */
const INVOICE_BOOK = parseAbi([
  "event Funded(bytes32 indexed id, address indexed lender, uint256 tokenId, uint256 amount, uint256 funded)",
]);

/** How long to wait for a transaction to be mined: 2 s × 60. */
const POLL_MS = 2_000;
const POLLS = 60;

type Provider = Awaited<ReturnType<ConnectedWallet["getEthereumProvider"]>>;

/** What the page shows while the wallet works, in plain words. */
export type LangkahWallet = "setujui" | "danai" | "ambil" | "mencatat";

export const KATA_LANGKAH: Record<LangkahWallet, string> = {
  setujui: "Tanda tangani di wallet",
  danai: "Mengirim dana",
  ambil: "Mengambil ke wallet",
  mencatat: "Mencatat",
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Where a relayed transaction stands, as the server says. */
interface RelayStatus {
  status: "pending" | "mined" | "failed";
  txHash: Hex | null;
}

/** Waits until the relayer's transaction is mined and returns its hash. */
export async function relayed(call: ApiCall, jobId: string): Promise<Hex> {
  for (let i = 0; i < POLLS; i++) {
    const job = await call<RelayStatus>(`/wallet-relay/${jobId}`);
    if (job.status === "mined" && job.txHash) return job.txHash;
    if (job.status === "failed") {
      throw new Error(
        "Transaksinya gagal di jaringan. Uangmu tidak berpindah.",
      );
    }
    await sleep(POLL_MS);
  }
  throw new Error(
    "Transaksinya belum selesai di jaringan. Cek lagi sebentar lagi.",
  );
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
export async function record(call: ApiCall, path: string, body: object) {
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

/** What the wallet signs to fund without gas (from `fund-wallet/permit`). */
interface FundingPermit {
  salt: Hex;
  validAfter: number;
  validBefore: number;
  typedData: unknown;
}

/**
 * Funds `rupiah` of a request from the wallet without gas: holds the room for
 * 10 minutes, has the wallet sign a transfer to the book bound to this loan,
 * lets the relayer send it, waits, then has it recorded. On InvoiceBook it
 * returns the share token the wallet got (from the Funded event); otherwise
 * null.
 */
export async function danaiDariWallet(
  call: ApiCall,
  wallet: ConnectedWallet,
  input: {
    chainId: number;
    token?: Address;
    book: Address;
    chainLoanId: Hex;
    loanId: string;
    rupiah: number;
    /** The yearly rate the share lends at; undefined for an invoice. */
    aprBps?: number | undefined;
    onLangkah: (langkah: LangkahWallet) => void;
  },
): Promise<{ tokenId: string | null; txHash: Hex }> {
  // Hold the room first, so a saldo share cannot take it while the wallet signs.
  await call(`/direct-loans/${input.loanId}/fund-wallet/reserve`, {
    body: {
      amount: input.rupiah,
      ...(input.aprBps === undefined ? {} : { aprBps: input.aprBps }),
    },
  });
  const permit = await call<FundingPermit>(
    `/direct-loans/${input.loanId}/fund-wallet/permit`,
    { body: { amount: input.rupiah } },
  );
  input.onLangkah("setujui");
  await wallet.switchChain(input.chainId);
  const provider = await wallet.getEthereumProvider();
  const signature = (await provider.request({
    method: "eth_signTypedData_v4",
    params: [wallet.address, JSON.stringify(permit.typedData)],
  })) as Hex;
  input.onLangkah("danai");
  const { jobId } = await call<{ jobId: string }>(
    `/direct-loans/${input.loanId}/fund-wallet/signed`,
    {
      body: {
        amount: input.rupiah,
        salt: permit.salt,
        validAfter: permit.validAfter,
        validBefore: permit.validBefore,
        signature,
        riskAccepted: true,
      },
    },
  );
  const hash = await relayed(call, jobId);
  const logs = await mined(provider, hash);
  input.onLangkah("mencatat");
  await record(call, `/direct-loans/${input.loanId}/fund-wallet`, {
    txHash: hash,
    riskAccepted: true,
  });
  return {
    tokenId: fundedToken(logs, input.book, input.chainLoanId),
    txHash: hash,
  };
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
 * wallet. The relayer sends it and the book pays only the wallet, so nothing
 * is signed and no gas is paid. An invoice goes by share token: pass
 * `tokenId`.
 */
export async function ambilKeWallet(
  call: ApiCall,
  _wallet: ConnectedWallet,
  input: {
    chainId: number;
    book: Address;
    chainLoanId: Hex;
    loanId: string;
    jenis: "claim" | "refund";
    tokenId?: string | undefined;
    onLangkah: (langkah: LangkahWallet) => void;
  },
): Promise<Hex> {
  input.onLangkah("ambil");
  const jalur = input.jenis === "claim" ? "claim-wallet" : "refund-wallet";
  const { jobId } = await call<{ jobId: string }>(
    `/direct-loans/${input.loanId}/${jalur}/relay`,
    { body: input.tokenId === undefined ? {} : { tokenId: input.tokenId } },
  );
  const hash = await relayed(call, jobId);
  input.onLangkah("mencatat");
  await record(call, `/direct-loans/${input.loanId}/${jalur}`, {
    txHash: hash,
  });
  return hash;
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
    /** The yearly rate the share lends at; undefined for an invoice. */
    aprBps?: number | undefined;
    onLangkah: (langkah: LangkahWallet) => void;
  },
): Promise<string | null> {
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
  const result = await call<{ status: string; txHash?: string | null }>(
    `/direct-loans/${input.loanId}/fund-usdc`,
    {
      body: {
        from: wallet.address,
        units: quote.units,
        idr: quote.idr,
        validBefore: quote.validBefore,
        signature,
        amount: input.rupiah,
        ...(input.aprBps === undefined ? {} : { aprBps: input.aprBps }),
        riskAccepted: true,
      },
    },
  );
  if (result.status === "pending") {
    throw new Error(
      "Penukaran USDC masih diproses. Rupiah-nya masuk saldo sebentar lagi; setelah itu tekan danai lagi.",
    );
  }
  return result.txHash ?? null;
}
