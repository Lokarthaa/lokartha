import type { BankTransaction } from "../evidence";

export type Category =
  | "penjualan"
  | "transfer_pribadi"
  | "gaji"
  | "belanja_usaha"
  | "tarik_tunai"
  | "pinjaman"
  | "lainnya";

export interface CategorizedTx extends BankTransaction {
  category: Category;
  confidence: number;
  reason: string;
  index: number;
}
