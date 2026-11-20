// Synthetic, clearly fictional names for the testnet MVP. No real brands.

export const MOCK_LENDERS: readonly string[] = [
  "PINJAM KILAT TIRUAN",
  "PINJAM CEPAT NUSANTARA",
  "KREDIT SIGAP TIRUAN",
  "UANG CAIR TIRUAN",
  "TALANGAN INSTAN",
  "MODAL KILAT SEJAHTERA",
  "PAYLATER FIKTIF",
];

export const MOCK_SUPPLIERS: readonly string[] = [
  "TOKO GROSIR MAKMUR",
  "CV SUMBER PANGAN JAYA",
  "UD BERKAH GROSIR",
  "PT DISTRIBUTOR NUSA TIRUAN",
  "AGEN SEMBAKO SEJAHTERA",
  "TOKO BAHAN KUE MANIS",
  "PASAR INDUK TIRUAN",
];

export const QRIS_AGGREGATORS: readonly string[] = [
  "QRIS SETTLEMENT",
  "AGREGATOR QR TIRUAN",
  "PENYELESAIAN QR FIKTIF",
];

// Debits: installment-style words are enough to mark a loan payment.
export const PINJAMAN_DEBIT_KEYWORDS: readonly string[] = [
  "angsuran",
  "cicilan",
  "kredit",
  "pinjaman",
  "paylater",
];

// Credits: plain "kredit", "cicilan" and "pencairan" are too ambiguous (customer payments).
export const PINJAMAN_CREDIT_KEYWORDS: readonly string[] = [
  "pencairan pinjaman",
  "pinjaman",
  "paylater",
];

export const GAJI_KEYWORDS: readonly string[] = ["gaji", "payroll"];

export const TARIK_TUNAI_KEYWORDS: readonly string[] = [
  "tarik tunai",
  "atm",
  "cash withdrawal",
];

export const EWALLET_TOPUP_KEYWORDS: readonly string[] = [
  "top up",
  "topup",
  "top-up",
];

export const QRIS_KEYWORDS: readonly string[] = ["qris"];

export const SETOR_TUNAI_KEYWORDS: readonly string[] = [
  "setor tunai",
  "setoran tunai",
];

export const BELANJA_KEYWORDS: readonly string[] = [
  "grosir",
  "toko",
  "supplier",
  "pasar",
  "distributor",
];
