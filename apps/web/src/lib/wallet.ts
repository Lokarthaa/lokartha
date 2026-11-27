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
  status: "pending" | "succeeded" | "failed";
  amount: number;
  qrString: string | null;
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

export const TOPUP = { min: 10_000, max: 25_000_000 };
export const BANKS = [
  "BCA",
  "BRI",
  "MANDIRI",
  "BNI",
  "PERMATA",
  "CIMB",
  "BSI",
] as const;
export type Bank = (typeof BANKS)[number];
