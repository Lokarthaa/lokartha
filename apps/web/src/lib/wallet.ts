import {
  PAYOUT_DESTINATIONS,
  type PayoutDestination,
  payoutLimit,
  validPayoutNumber,
} from "@lokartha/shared";
import { ApiError } from "./api";
import { type Bahasa, bahasaAktif, pilih } from "./bahasa";
import { formatRupiah } from "./loan";

/** Words in the language in use (these run outside React). */
const k = (id: string, en: string): string => pilih(bahasaAktif(), id, en);

/** Saldo and money movements the API reports for one account. */
export interface WalletEntry {
  id: string;
  kind: string;
  amount: number;
  /** The loan this movement belongs to, if any. */
  loanId?: string | null;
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
  /** The account number a bank-transfer top-up is paid to. */
  accountNumber?: string | null;
  bank: string | null;
  accountHolder: string | null;
  accountLast4: string | null;
  failureCode: string | null;
  /** The chain transaction of an IDRX or USDC transfer; null otherwise. */
  txHash?: string | null;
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
  if (input.accountHolder.trim() === "")
    return k("Isi nama penerima.", "Fill in the recipient's name.");
  if (!validPayoutNumber(channel, input.accountNumber)) {
    return PAYOUT_DESTINATIONS[channel].wallet
      ? k(
          "Isi nomor HP penerima, diawali 08.",
          "Fill in the recipient's phone number, starting with 08.",
        )
      : k(
          "Isi nomor rekening penerima.",
          "Fill in the recipient's account number.",
        );
  }
  if (amount <= 0) return k("Isi nominal.", "Fill in the amount.");
  const limit = payoutLimit(channel, amount);
  if (limit) {
    const name = PAYOUT_DESTINATIONS[channel].name;
    return "min" in limit
      ? k(
          `Ke ${name} paling sedikit ${formatRupiah(limit.min)}.`,
          `To ${name}, at least ${formatRupiah(limit.min)}.`,
        )
      : k(
          `Ke ${name} paling banyak ${formatRupiah(limit.max)}.`,
          `To ${name}, at most ${formatRupiah(limit.max)}.`,
        );
  }
  return amount > input.balance
    ? k("Saldo kamu tidak cukup.", "Your balance isn't enough.")
    : null;
}

/** One line of saldo history. */
export function transferTitle(
  row: Pick<
    WalletTransfer,
    "kind" | "forLoan" | "bank" | "accountHolder" | "accountLast4"
  >,
  bahasa: Bahasa = bahasaAktif(),
): string {
  const k = (id: string, en: string): string => pilih(bahasa, id, en);
  if (row.forLoan)
    return k("Bayar pinjaman lewat QRIS", "Loan payment by QRIS");
  if (row.bank === "IDRX") {
    return row.kind === "topup"
      ? k("Setor dari wallet", "Deposit from wallet")
      : k(
          `Tarik ke wallet •••• ${row.accountLast4 ?? ""}`,
          `Withdraw to wallet •••• ${row.accountLast4 ?? ""}`,
        );
  }
  if (row.bank === "QRIS_SIMULASI") {
    return k(
      `Bayar QRIS · ${row.accountHolder ?? ""} (simulasi)`,
      `QRIS payment · ${row.accountHolder ?? ""} (simulation)`,
    );
  }
  if (row.kind === "topup") {
    return row.bank === "USDC"
      ? k("Isi saldo dari USDC", "Top up from USDC")
      : k("Isi saldo", "Top up");
  }
  const name =
    PAYOUT_DESTINATIONS[row.bank as PayoutDestination]?.name ?? row.bank;
  // The API masks short numbers with stars; keep only the digits to show.
  const tail = row.accountLast4?.replace(/\D/g, "") ?? "";
  return k(
    `Kirim ke ${row.accountHolder} · ${name} •••• ${tail}`,
    `Sent to ${row.accountHolder} · ${name} •••• ${tail}`,
  );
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
  if (input.units === null)
    return k("Isi jumlah USDC.", "Fill in the USDC amount.");
  const idr = Math.floor((input.units / 1_000_000) * input.idrPerUsdc);
  if (idr < TOPUP.min) {
    return k(
      `Paling sedikit senilai ${formatRupiah(TOPUP.min)}.`,
      `At least ${formatRupiah(TOPUP.min)} worth.`,
    );
  }
  if (idr > TOPUP.swapMax) {
    return k(
      `Paling banyak senilai ${formatRupiah(TOPUP.swapMax)} sekali tukar.`,
      `At most ${formatRupiah(TOPUP.swapMax)} worth per swap.`,
    );
  }
  return input.balance !== null && input.units > Number(input.balance)
    ? k(
        "USDC di dompet ini tidak cukup.",
        "There isn't enough USDC in this wallet.",
      )
    : null;
}

const SWAP_MESSAGES_EN: Record<string, string> = {
  QUOTE_EXPIRED: "The price expired. Ask for a new one.",
  RATE_UNAVAILABLE: "Can't get the rate yet. Try again in a moment.",
  USDC_UNAVAILABLE: "USDC swaps aren't available yet.",
  INSUFFICIENT_USDC: "There isn't enough USDC in this wallet.",
  INVALID_SIGNATURE: "The signature doesn't match. Ask for a new price.",
  USDC_TRANSFER_FAILED:
    "The USDC couldn't be moved. Your wallet balance didn't change.",
  TRANSFER_LIMIT: "That amount is outside the per-swap limit.",
  RATE_LIMITED: "Too many tries. Wait a moment.",
};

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
    return k("Tanda tangan dibatalkan.", "Signature cancelled.");
  }
  const pesan = bahasaAktif() === "en" ? SWAP_MESSAGES_EN : SWAP_MESSAGES;
  return (
    (error instanceof ApiError ? pesan[error.code] : undefined) ??
    k(
      "Penukaran gagal. Coba lagi sebentar.",
      "The swap failed. Try again in a moment.",
    )
  );
}
