/**
 * Wording for the borrower pages: everyday Indonesian, no technical terms.
 * `components/borrower/screens.test.ts` checks what ends up on screen.
 */
import { ApiError } from "./api";

const FALLBACK = "Ada kendala. Coba lagi sebentar lagi.";

const BAD_PROOF = "Data tidak bisa diperiksa. Coba kirim ulang.";

const MESSAGES: Record<string, string> = {
  API_UNREACHABLE:
    "Tidak bisa tersambung. Periksa internet kamu lalu coba lagi.",
  API_NOT_CONFIGURED: "Layanan sedang belum siap. Coba lagi nanti.",
  UNAUTHENTICATED: "Sesi kamu habis. Keluar lalu masuk lagi.",
  INVALID_REQUEST: "Ada isian yang belum benar. Periksa lagi.",
  NOT_FOUND: "Data tidak ditemukan.",
  FORBIDDEN: "Kamu belum jadi anggota koperasi ini.",
  RATE_LIMITED: "Terlalu sering mencoba. Tunggu sebentar.",
  PAYLOAD_TOO_LARGE: "File terlalu besar.",
  UNSUPPORTED_MEDIA_TYPE: "Jenis file ini tidak bisa dipakai.",
  ALREADY_MEMBER: "Kamu sudah terdaftar di koperasi ini.",
  CONSENT_ACTIVE: "Izin ini sudah kamu berikan.",
  CONSENT_REQUIRED: "Izin pakai data belum lengkap.",
  EKYC_REQUIRED: "Identitas kamu belum selesai dicek.",
  EKYC_FAILED: "Identitas tidak cocok. Coba lagi.",
  FEATURES_REQUIRED: "Data pemasukan belum lengkap.",
  FEATURES_CHANGED: "Data kamu berubah. Kirim pengajuan sekali lagi.",
  SCORE_REQUIRED: "Pengajuan belum selesai dinilai.",
  SCORE_LOCKED: "Pengajuan ini sudah dinilai.",
  INCOMPLETE_BANK_EVIDENCE: "Data rekening bank belum lengkap.",
  INCOMPLETE_QRIS_EVIDENCE: "Data penjualan QRIS belum lengkap.",
  PROOF_REUSED: "Data ini sudah pernah dikirim.",
  STALE_DATA: "Data terlalu lama. Kirim data yang terbaru.",
  STALE: "Data terlalu lama. Kirim data yang terbaru.",
  WRONG_APPLICATION: "Data ini untuk pengajuan lain.",
  WRONG_APPLICANT: "Data ini milik orang lain.",
  INCOMPLETE: "Data belum lengkap. Coba kirim ulang.",
  MALFORMED: BAD_PROOF,
  MALFORMED_DATA: BAD_PROOF,
  UNKNOWN_PROVIDER: BAD_PROOF,
  IDENTIFIER_MISMATCH: BAD_PROOF,
  BAD_SIGNATURE: BAD_PROOF,
  UNTRUSTED_WITNESS: BAD_PROOF,
  FUTURE_TIMESTAMP: BAD_PROOF,
  INSUFFICIENT_BALANCE: "Saldo tidak cukup.",
  FUNDING_EXCEEDED: "Jumlahnya melebihi sisa yang masih dibutuhkan.",
  PAYOUT_FAILED: "Pengiriman gagal. Saldo kamu sudah dikembalikan.",
  TRANSFER_LIMIT:
    "Jumlahnya di luar batas tujuan ini. Cek minimal dan maksimalnya.",
  LOAN_NOT_ACTIVE: "Pinjaman ini sedang tidak berjalan.",
  LOAN_ALREADY_OPEN:
    "Pengajuanmu yang lain masih diproses. Selesaikan atau batalkan dulu.",
  LOAN_NOT_OPEN: "Pengajuan ini sudah didanai orang lain atau dibatalkan.",
  OWN_LOAN: "Kamu tidak bisa mendanai pengajuanmu sendiri.",
  INVOICE_REQUIRED: "Isi data tagihan dulu.",
  INVOICE_VERIFIED: "Tagihan sudah dicek dan tidak bisa diubah.",
  WRONG_SEGMENT: "Tagihan hanya untuk pinjaman usaha kecil.",
  KYC_PROVIDER_DISABLED: "Cek identitas otomatis sedang tidak tersedia.",
  PROOF_PROVIDER_DISABLED: "Sumber data ini sedang tidak tersedia.",
  PAYMENT_PROVIDER_DISABLED: "Cara bayar ini sedang tidak tersedia.",
  DEMO_NOT_CONFIGURED: "Data contoh sedang tidak tersedia.",
  DEMO_LOGIN_FAILED: "Data contoh sedang tidak tersedia.",
  DEMO_PROOF_FAILED: "Data contoh gagal diambil. Coba lagi.",
  BANK_CODE_EXPIRED:
    "Izin dari bank sudah kedaluwarsa. Pilih bank dan izinkan lagi.",
};

export function borrowerErrorMessage(error: unknown): string {
  if (error instanceof ApiError) return MESSAGES[error.code] ?? FALLBACK;
  return FALLBACK;
}

/** The notes the API writes when it rejects by itself (`ensureLoan`). */
const AUTO_REJECTION: Record<string, string> = {
  "Peringkat D: ditolak otomatis.":
    "Pemasukan usaha belum memenuhi syarat pinjaman.",
  "Peringkat C hanya untuk segmen mikro.":
    "Hasil penilaian belum cukup untuk pinjaman usaha kecil.",
  "Plafon di bawah batas minimum segmen.":
    "Pemasukan usaha belum cukup untuk jumlah pinjaman paling kecil.",
  "Pemohon ada di daftar hitam.":
    "Ada pinjaman sebelumnya yang belum diselesaikan. Hubungi koperasi.",
};

/** Why a loan was rejected; an officer's own words pass through unchanged. */
export function borrowerDecisionNote(note: string): string {
  return AUTO_REJECTION[note] ?? note;
}

/** History entries a borrower sees; internal bookkeeping stays out. */
export const BORROWER_EVENT_LABEL: Record<string, string> = {
  decided: "Keputusan pengajuan",
  disbursed: "Dana dikirim",
  payment: "Pembayaran diterima",
  payout_failed: "Pengiriman dana gagal",
  reminder: "Pengingat pembayaran",
  field_visit: "Kunjungan petugas",
  reschedule: "Jangka waktu diperpanjang",
  recondition: "Syarat diringankan",
  restructure: "Jadwal disusun ulang",
  default: "Tercatat gagal bayar",
  repaid: "Lunas",
};

/** Entries whose note was typed by a koperasi officer, so it is worth showing. */
export const OFFICER_NOTE_EVENTS: ReadonlySet<string> = new Set([
  "decided",
  "field_visit",
  "reschedule",
  "recondition",
  "restructure",
]);

export const CARD_KIND_LABEL: Record<string, string> = {
  disbursement: "Dana pinjaman masuk",
  qris_sale: "Penjualan QRIS",
  installment: "Bayar cicilan",
  topup: "Setor tunai",
};
