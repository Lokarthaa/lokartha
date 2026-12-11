/**
 * Wording for the borrower pages: everyday Indonesian, no technical terms.
 * `components/borrower/screens.test.ts` checks what ends up on screen.
 */
import { ApiError } from "./api";
import { type Bahasa, bahasaAktif } from "./bahasa";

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
  SALDO_WALLET_NOT_BOUND: "Saldomu sedang disiapkan. Coba lagi sebentar.",
  SIGNATURE_REQUIRED: "Konfirmasinya belum lengkap. Coba lagi.",
  LOAN_ON_CHAIN:
    "Pendanaan ini lewat jalur lain. Muat ulang halaman lalu coba lagi.",
  LOAN_NOT_ONCHAIN_FIT:
    "Pinjaman bisa Rp2–25 juta selama 3–36 bulan, dibayar tiap bulan. Ubah jumlah atau lamanya.",
  RATE_OUT_OF_RANGE:
    "Bunganya di luar batas pengajuan ini. Isi antara 7,5% dan bunga paling tinggi yang disanggupi usahanya.",
  RATE_MISMATCH:
    "Pendana lain sudah lebih dulu menentukan bunga. Muat ulang halaman lalu coba lagi.",
  TERM_UNIT_MISMATCH: "Satuan jangka waktu belum sesuai dengan jenis pinjaman.",
  TRANSFER_LIMIT:
    "Jumlahnya di luar batas tujuan ini. Cek minimal dan maksimalnya.",
  QRIS_INVALID: "Kode QR ini bukan QRIS yang bisa dibaca. Coba scan lagi.",
  LOAN_NOT_ACTIVE: "Pinjaman ini sedang tidak berjalan.",
  LOAN_ALREADY_OPEN:
    "Pengajuanmu yang lain masih diproses. Selesaikan atau batalkan dulu.",
  LOAN_NOT_OPEN: "Pengajuan ini sudah didanai orang lain atau dibatalkan.",
  MATCH_NOT_PENDING:
    "Tawaran ini sudah lewat waktunya atau sudah dijawab. Muat ulang halaman.",
  OWN_LOAN: "Kamu tidak bisa mendanai pengajuanmu sendiri.",
  INVOICE_REQUIRED: "Isi data tagihan dulu.",
  INVOICE_VERIFIED: "Tagihan sudah dicek dan tidak bisa diubah.",
  WRONG_SEGMENT: "Tagihan hanya untuk pinjaman usaha kecil.",
  KYC_PROVIDER_DISABLED: "Cek identitas otomatis sedang tidak tersedia.",
  PROOF_PROVIDER_DISABLED: "Sumber data ini sedang tidak tersedia.",
  PROOF_PORTAL_UNAVAILABLE:
    "Halaman verifikasi sedang tidak bisa dibuka. Pakai cara tempel link di kotaknya.",
  PAYMENT_PROVIDER_DISABLED: "Cara bayar ini sedang tidak tersedia.",
  DEMO_NOT_CONFIGURED: "Data contoh sedang tidak tersedia.",
  DEMO_LOGIN_FAILED: "Data contoh sedang tidak tersedia.",
  DEMO_PROOF_FAILED: "Data contoh gagal diambil. Coba lagi.",
  BANK_CODE_EXPIRED:
    "Izin dari bank sudah kedaluwarsa. Pilih bank dan izinkan lagi.",
  SOURCE_LINK_ORIGIN:
    "Link ini bukan dari situs yang kami kenal. Buka situsnya lewat tombol di bawah kolom, lalu salin link dari sana.",
  SOURCE_LINK_WRONG_SOURCE:
    "Ini link untuk kotak lain. Tempel di kotak yang sesuai.",
  SOURCE_LINK_PATH:
    "Ini bukan link data. Salin “Link untuk dibagikan”, bukan alamat halaman.",
  SOURCE_LINK_NO_TOKEN: "Link terpotong. Salin lagi seluruh link sampai akhir.",
  SOURCE_LINK_INVALID:
    "Link tidak dikenali. Salin lagi “Link untuk dibagikan” dari situsnya.",
  SOURCE_LINK_EXPIRED:
    "Link ini sudah kedaluwarsa (berlaku 15 menit). Ambil link baru dari situsnya.",
  SOURCE_FETCH_FAILED:
    "Data dari link belum terbaca. Ambil link baru dari situsnya lalu coba lagi.",
  SOURCE_READING:
    "Data yang kamu kirim tadi masih dicek. Tunggu saja, hasilnya muncul sendiri begitu selesai.",
};

const FALLBACK_EN = "Something went wrong. Try again in a moment.";
const BAD_PROOF_EN = "We couldn't check the data. Try sending it again.";

/** The same messages in everyday English. */
const MESSAGES_EN: Record<string, string> = {
  API_UNREACHABLE: "Can't connect. Check your internet and try again.",
  API_NOT_CONFIGURED: "The service isn't ready yet. Try again later.",
  UNAUTHENTICATED: "Your session ended. Sign out and sign in again.",
  INVALID_REQUEST: "Something isn't filled in right. Check it again.",
  NOT_FOUND: "Not found.",
  FORBIDDEN: "You're not a member of this cooperative yet.",
  RATE_LIMITED: "Too many tries. Wait a moment.",
  PAYLOAD_TOO_LARGE: "The file is too big.",
  UNSUPPORTED_MEDIA_TYPE: "This file type can't be used.",
  ALREADY_MEMBER: "You're already registered with this cooperative.",
  CONSENT_ACTIVE: "You've already given this permission.",
  CONSENT_REQUIRED: "Permission to use your data isn't complete.",
  EKYC_REQUIRED: "Your ID check isn't finished yet.",
  EKYC_FAILED: "Your ID didn't match. Try again.",
  FEATURES_REQUIRED: "Your income details aren't complete.",
  FEATURES_CHANGED: "Your details changed. Send the application once more.",
  SCORE_REQUIRED: "The application hasn't been assessed yet.",
  SCORE_LOCKED: "This application has already been assessed.",
  INCOMPLETE_BANK_EVIDENCE: "Your bank account details aren't complete.",
  INCOMPLETE_QRIS_EVIDENCE: "Your QRIS sales details aren't complete.",
  PROOF_REUSED: "This data was already sent.",
  STALE_DATA: "The data is too old. Send the latest.",
  STALE: "The data is too old. Send the latest.",
  WRONG_APPLICATION: "This data is for another application.",
  WRONG_APPLICANT: "This data belongs to someone else.",
  INCOMPLETE: "The data isn't complete. Try sending it again.",
  MALFORMED: BAD_PROOF_EN,
  MALFORMED_DATA: BAD_PROOF_EN,
  UNKNOWN_PROVIDER: BAD_PROOF_EN,
  IDENTIFIER_MISMATCH: BAD_PROOF_EN,
  BAD_SIGNATURE: BAD_PROOF_EN,
  UNTRUSTED_WITNESS: BAD_PROOF_EN,
  FUTURE_TIMESTAMP: BAD_PROOF_EN,
  INSUFFICIENT_BALANCE: "Your balance isn't enough.",
  FUNDING_EXCEEDED: "That's more than what's still needed.",
  PAYOUT_FAILED: "Sending failed. Your balance has been put back.",
  SALDO_WALLET_NOT_BOUND:
    "Your balance is still being set up. Try again in a moment.",
  SIGNATURE_REQUIRED: "The confirmation wasn't complete. Try again.",
  LOAN_ON_CHAIN:
    "This funding goes another way. Reload the page and try again.",
  LOAN_NOT_ONCHAIN_FIT:
    "Loans can be Rp2–25 million over 3–36 months, paid monthly. Change the amount or the length.",
  RATE_OUT_OF_RANGE:
    "That rate is outside this request's limits. Enter between 7.5% and the highest rate the business can pay.",
  RATE_MISMATCH:
    "Another lender already set the rate. Reload the page and try again.",
  TERM_UNIT_MISMATCH: "The term unit doesn't match this loan type.",
  TRANSFER_LIMIT:
    "That amount is outside this destination's limits. Check the minimum and maximum.",
  QRIS_INVALID:
    "This QR code isn't a QRIS code we can read. Try scanning again.",
  LOAN_NOT_ACTIVE: "This loan isn't running right now.",
  LOAN_ALREADY_OPEN:
    "Your other application is still in progress. Finish or cancel it first.",
  LOAN_NOT_OPEN: "This application was already funded by others or cancelled.",
  MATCH_NOT_PENDING:
    "This offer has expired or was already answered. Reload the page.",
  OWN_LOAN: "You can't fund your own application.",
  INVOICE_REQUIRED: "Fill in the invoice details first.",
  INVOICE_VERIFIED: "The invoice has been checked and can't be changed.",
  WRONG_SEGMENT: "Invoices are only for small business loans.",
  KYC_PROVIDER_DISABLED: "Automatic ID checks aren't available right now.",
  PROOF_PROVIDER_DISABLED: "This data source isn't available right now.",
  PROOF_PORTAL_UNAVAILABLE:
    "The verification page can't open right now. Paste the link in its box instead.",
  PAYMENT_PROVIDER_DISABLED: "This payment method isn't available right now.",
  DEMO_NOT_CONFIGURED: "Sample data isn't available right now.",
  DEMO_LOGIN_FAILED: "Sample data isn't available right now.",
  DEMO_PROOF_FAILED: "Couldn't get the sample data. Try again.",
  BANK_CODE_EXPIRED:
    "The bank's permission expired. Pick your bank and allow it again.",
  SOURCE_LINK_ORIGIN:
    "This link isn't from a site we know. Open the site with the button under the box, then copy the link from there.",
  SOURCE_LINK_WRONG_SOURCE:
    "This link belongs in another box. Paste it in the right one.",
  SOURCE_LINK_PATH:
    "This isn't a data link. Copy the “Share link”, not the page address.",
  SOURCE_LINK_NO_TOKEN: "The link is cut off. Copy the whole link again.",
  SOURCE_LINK_INVALID:
    "We don't recognize this link. Copy the “Share link” from the site again.",
  SOURCE_LINK_EXPIRED:
    "This link has expired (it lasts 15 minutes). Get a new one from the site.",
  SOURCE_FETCH_FAILED:
    "We couldn't read the data from the link. Get a new link from the site and try again.",
  SOURCE_READING:
    "What you sent is still being checked. Just wait; the result shows up by itself when it's done.",
};

export function borrowerErrorMessage(
  error: unknown,
  b: Bahasa = bahasaAktif(),
): string {
  const [pesan, cadangan] =
    b === "en" ? [MESSAGES_EN, FALLBACK_EN] : [MESSAGES, FALLBACK];
  if (error instanceof ApiError) return pesan[error.code] ?? cadangan;
  return cadangan;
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
