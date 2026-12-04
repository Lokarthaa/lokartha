import {
  PAYOUT_DESTINATIONS,
  type PayoutDestination,
  payoutLimit,
  validPayoutNumber,
} from "@lokartha/shared";
import { ApiError } from "./api";
import { formatRupiah } from "./loan";

/** Saldo and money movements the API reports for one account. */
export interface WalletEntry {
  id: string;
  kind: string;
  amount: number;
  createdAt: string;
}

export interface WalletTransfer {
  id: string;
  kind: "topup" | "withdraw";
  /** A code that paid a loan. */
  forLoan?: boolean;
  status: "pending" | "succeeded" | "failed";
  amount: number;
  qrString: string | null;
  /** The unpaid payment page of a top-up made that way. */
  paymentUrl?: string | null;
  bank: string | null;
  accountHolder: string | null;
  accountLast4: string | null;
  failureCode: string | null;
  createdAt: string;
}

export interface WalletView {
  balance: number;
  topupAvailable: boolean;
  entries: WalletEntry[];
  transfers: WalletTransfer[];
}

export const TOPUP = {
  min: 10_000,
  /** One payment on the payment page. */
  max: 200_000_000,
  /** One USDC swap. */
  swapMax: 25_000_000,
};
/** What is wrong with a transfer, in words for the sender; null when it can go. */
export function transferProblem(input: {
  channel: PayoutDestination;
  amount: number;
  accountNumber: string;
  accountHolder: string;
  balance: number;
}): string | null {
  const { channel, amount } = input;
  if (input.accountHolder.trim() === "") return "Isi nama penerima.";
  if (!validPayoutNumber(channel, input.accountNumber)) {
    return PAYOUT_DESTINATIONS[channel].wallet
      ? "Isi nomor HP penerima, diawali 08."
      : "Isi nomor rekening penerima.";
  }
  if (amount <= 0) return "Isi nominal.";
  const limit = payoutLimit(channel, amount);
  if (limit) {
    const name = PAYOUT_DESTINATIONS[channel].name;
    return "min" in limit
      ? `Ke ${name} paling sedikit ${formatRupiah(limit.min)}.`
      : `Ke ${name} paling banyak ${formatRupiah(limit.max)}.`;
  }
  return amount > input.balance ? "Saldo kamu tidak cukup." : null;
}

/** One line of saldo history. */
export function transferTitle(
  row: Pick<
    WalletTransfer,
    "kind" | "forLoan" | "bank" | "accountHolder" | "accountLast4"
  >,
): string {
  if (row.forLoan) return "Bayar pinjaman lewat QRIS";
  if (row.bank === "IDRX") {
    return row.kind === "topup"
      ? "Setor dari wallet"
      : `Tarik ke wallet •••• ${row.accountLast4 ?? ""}`;
  }
  if (row.kind === "topup") {
    return row.bank === "USDC" ? "Isi saldo dari USDC" : "Isi saldo";
  }
  const name =
    PAYOUT_DESTINATIONS[row.bank as PayoutDestination]?.name ?? row.bank;
  // The API masks short numbers with stars; keep only the digits to show.
  const tail = row.accountLast4?.replace(/\D/g, "") ?? "";
  return `Kirim ke ${row.accountHolder} · ${name} •••• ${tail}`;
}

/** Whole Rupiah an amount of USDC would be worth at a rate; null when unreadable. */
export function usdcEstimate(raw: string, idrPerUsdc: number): number | null {
  const amount = Number(raw.trim().replace(",", "."));
  return raw.trim() !== "" && Number.isFinite(amount) && amount > 0
    ? Math.floor(amount * idrPerUsdc)
    : null;
}

/** What `GET /wallet/usdc` answers. */
export interface UsdcInfo {
  chainId: number;
  idrPerUsdc: number;
  updatedAt: string;
  /** Millionths of a USDC held by the chosen address; null when unreadable. */
  balance: string | null;
}

/** An amount of USDC in millionths, read digit by digit; null when unreadable. */
export function usdcUnits(raw: string): number | null {
  const found = /^(\d+)(?:[.,](\d{1,6}))?$/.exec(raw.trim());
  if (!found) return null;
  const units =
    Number(found[1]) * 1_000_000 + Number((found[2] ?? "").padEnd(6, "0"));
  return units > 0 && Number.isSafeInteger(units) ? units : null;
}

/** What stops a swap before asking the API; null when it can be quoted. */
export function swapProblem(input: {
  units: number | null;
  balance: string | null;
  idrPerUsdc: number;
}): string | null {
  if (input.units === null) return "Isi jumlah USDC.";
  const idr = Math.floor((input.units / 1_000_000) * input.idrPerUsdc);
  if (idr < TOPUP.min) {
    return `Paling sedikit senilai ${formatRupiah(TOPUP.min)}.`;
  }
  if (idr > TOPUP.swapMax) {
    return `Paling banyak senilai ${formatRupiah(TOPUP.swapMax)} sekali tukar.`;
  }
  return input.balance !== null && input.units > Number(input.balance)
    ? "USDC di dompet ini tidak cukup."
    : null;
}

const SWAP_MESSAGES: Record<string, string> = {
  QUOTE_EXPIRED: "Harga sudah kedaluwarsa. Minta harga lagi.",
  RATE_UNAVAILABLE: "Kurs belum bisa diambil. Coba lagi sebentar.",
  USDC_UNAVAILABLE: "Penukaran USDC belum tersedia.",
  INSUFFICIENT_USDC: "USDC di dompet ini tidak cukup.",
  INVALID_SIGNATURE: "Tanda tangan tidak cocok. Minta harga lagi.",
  USDC_TRANSFER_FAILED:
    "USDC belum bisa dipindahkan. Saldo dompetmu tidak berkurang.",
  TRANSFER_LIMIT: "Jumlahnya di luar batas sekali tukar.",
  RATE_LIMITED: "Terlalu sering mencoba. Tunggu sebentar.",
};

export function swapErrorMessage(error: unknown): string {
  // 4001: the wallet's own "rejected by user".
  if ((error as { code?: unknown } | null)?.code === 4001) {
    return "Tanda tangan dibatalkan.";
  }
  return (
    (error instanceof ApiError ? SWAP_MESSAGES[error.code] : undefined) ??
    "Penukaran gagal. Coba lagi sebentar."
  );
}
