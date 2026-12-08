import type { IcsResult, IdebFacility } from "@lokartha/shared";
import { type Bahasa, bahasaAktif, type Teks } from "./bahasa";

/** The API is served by this Next.js app under /api. */
const API_BASE = "/api";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
    this.name = "ApiError";
  }
}

export interface Membership {
  id: string;
  koperasiId: string;
  koperasiSlug: string;
  role: string;
  status: string;
  applicantRef: string | null;
}

export interface Me {
  id: string;
  isAdmin: boolean;
  walletAddress: string | null;
  memberships: Membership[];
}

export interface KoperasiSummary {
  id: string;
  name: string;
  slug: string;
}

export interface ApplicationView {
  id: string;
  applicationRef: string;
  koperasiId: string;
  amount: number;
  tenorWeeks: number;
  segment: "micro" | "small";
  tenorDays: number | null;
  purpose: string;
  applicationDate: string;
  status: string;
}

export interface ConsentView {
  id: string;
  koperasiId: string;
  kind: string;
  textVersion: string;
  scope: unknown;
  grantedAt: string;
  revokedAt: string | null;
}

/** One authenticated JSON call. Throws `ApiError` carrying the API's code. */
export async function api<T>(
  token: string,
  path: string,
  init: { method?: string; body?: unknown; form?: FormData } = {},
): Promise<T> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` };
  let body: BodyInit | undefined;
  if (init.form) {
    body = init.form;
  } else if (init.body !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.body);
  }
  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      method: init.method ?? (body === undefined ? "GET" : "POST"),
      headers,
      body,
      cache: "no-store",
    });
  } catch {
    throw new ApiError(0, "API_UNREACHABLE");
  }
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new ApiError(response.status, payload?.error ?? "REQUEST_FAILED");
  }
  return (await response.json()) as T;
}

export const API_URL = API_BASE;

/**
 * Requests a signed proof from the Next server route, which holds the demo
 * password and binds the proof to the caller's own application. Browser only.
 */
export async function demoProof(
  token: string,
  body:
    | ({ applicationId: string; directLoanId?: never } & {
        service: string;
        persona: string;
      })
    | ({ directLoanId: string; applicationId?: never } & {
        service: string;
        persona: string;
      })
    /** What a bank connection allowed, for the request it is for. */
    | { directLoanId: string; code: string },
): Promise<Record<string, unknown>> {
  const response = await fetch("/api/demo-proof", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new ApiError(response.status, payload?.error ?? "REQUEST_FAILED");
  }
  return (await response.json()) as Record<string, unknown>;
}

export type ScoreView = IcsResult & { stale: boolean };

export const STAFF_ROLES = [
  "koperasi_officer",
  "koperasi_manager",
  "koperasi_supervisor",
] as const;
export type StaffRole = (typeof STAFF_ROLES)[number];

export const ROLE_LABEL: Record<string, Teks> = {
  borrower: { id: "Anggota peminjam", en: "Borrowing member" },
  koperasi_officer: { id: "Petugas", en: "Officer" },
  koperasi_manager: { id: "Manajer", en: "Manager" },
  koperasi_supervisor: { id: "Pengawas", en: "Supervisor" },
};

/** A borrower membership as koperasi staff see it. */
export interface MemberView {
  id: string;
  userId: string;
  status: string;
  createdAt: string;
  businessName: string | null;
  businessType: string | null;
  address: string | null;
}

export interface CreditReviewView {
  ideb: Array<{
    verified: boolean;
    source: "proof" | "upload";
    createdAt: string;
    facilities: IdebFacility[];
  }>;
  observations: Array<{
    date: string;
    direction: "in" | "out";
    amount: number;
    counterpartyName: string;
    description: string;
  }>;
  dsr: {
    dsrBps: number;
    limitBps: number;
    existingMonthly: number;
    newMonthly: number;
    incomeMonthly: number;
  };
  flags: string[];
}

export interface PoolTransaction {
  to: `0x${string}`;
  data: `0x${string}`;
  chainId: number;
  koperasiRef: `0x${string}`;
  summary: string;
}

export interface RelayerJobView {
  id: string;
  kind: string;
  status: string;
  txHash: string | null;
  lastError: string | null;
}

/** Plain-Indonesian text for the API's error codes; unknown codes are shown as-is. */
const MESSAGES: Record<string, string> = {
  API_UNREACHABLE:
    "Server tidak bisa dihubungi. Periksa koneksi lalu coba lagi.",
  API_NOT_CONFIGURED:
    "API belum dikonfigurasi: periksa variabel .env (DATABASE_URL, PRIVY_*, dll).",
  UNAUTHENTICATED: "Sesi tidak valid. Masuk ulang.",
  NOT_FOUND: "Data tidak ditemukan, atau kamu tidak punya akses.",
  INVALID_REQUEST: "Isian tidak valid. Periksa lagi formulirnya.",
  ALREADY_MEMBER: "Kamu sudah terdaftar di koperasi ini.",
  CONSENT_ACTIVE: "Persetujuan ini sudah aktif.",
  CONSENT_REQUIRED: "Persetujuan pemakaian data belum lengkap.",
  EKYC_REQUIRED: "Verifikasi identitas belum selesai.",
  EKYC_FAILED: "Verifikasi identitas gagal. Coba persona lain.",
  FEATURES_REQUIRED: "Bukti arus kas belum diproses.",
  FEATURES_CHANGED: "Bukti berubah sejak skor dihitung.",
  INCOMPLETE_BANK_EVIDENCE: "Bukti rekening bank belum lengkap.",
  INCOMPLETE_QRIS_EVIDENCE: "Bukti QRIS belum lengkap.",
  QUOTE_USED: "Tanda tangan ini sudah dipakai. Tekan danai lagi.",
  USDC_SWAP_FAILED: "Penukaran USDC gagal. USDC kamu tidak berpindah.",
  USDC_KEPT_IN_SALDO:
    "Pinjaman ini keburu penuh. USDC-mu sudah ditukar dan Rupiah-nya ada di saldo.",
  PROOF_REUSED: "Bukti ini sudah pernah dikirim.",
  SCORE_LOCKED: "Skor sudah dikunci.",
  SCORE_REQUIRED: "Pengajuan ini belum punya skor kredit.",
  STALE_DATA: "Data bukti sudah kedaluwarsa.",
  MALFORMED:
    "Data dari link bentuknya tidak dikenali. Ambil link baru lalu coba lagi.",
  MALFORMED_DATA:
    "Isi data dari link tidak lengkap atau rusak. Ambil link baru lalu coba lagi.",
  UNKNOWN_PROVIDER:
    "Link ini dari sumber yang belum kami kenali. Pakai link dari situs bank atau QRIS yang disediakan di halaman ini.",
  IDENTIFIER_MISMATCH:
    "Data dari link tidak cocok dengan tanda keasliannya. Ambil link baru lalu coba lagi.",
  BAD_SIGNATURE:
    "Data dari link gagal diperiksa keasliannya. Ambil link baru lalu coba lagi.",
  UNTRUSTED_WITNESS:
    "Pemeriksa keaslian data ini belum terdaftar di server (RECLAIM_ATTESTORS belum cocok). Hubungi tim Lokartha.",
  WRONG_APPLICANT:
    "Link ini dibuat untuk akun lain. Ambil link baru setelah masuk dengan akunmu.",
  STALE: "Link sudah terlalu lama. Ambil link baru lalu coba lagi.",
  FUTURE_TIMESTAMP:
    "Jam di data dari link tidak wajar. Ambil link baru lalu coba lagi.",
  INCOMPLETE:
    "Data dari link belum lengkap. Pastikan link bank dan link QRIS sama-sama dari situs yang disediakan.",
  WRONG_APPLICATION: "Bukti ini untuk pengajuan lain.",
  OVERRIDE_REASON_REQUIRED:
    "Ada catatan risiko: isi alasan pengecualian (minimal 20 karakter).",
  SLUG_TAKEN: "Slug itu sudah dipakai koperasi lain.",
  POOL_EXISTS: "Pool koperasi ini sudah dibuat.",
  POOL_NOT_READY: "Pool koperasi belum siap.",
  SIGNER_WALLET_MISSING:
    "Ada penanda tangan yang belum menghubungkan wallet ke akunnya.",
  NO_MATCHING_ONCHAIN_EVENT: "Transaksi belum ditemukan di chain.",
  WALLET_BOUND: "Akun ini sudah terhubung ke wallet lain.",
  APPROVAL_SIGNER_MISMATCH: "Tanda tangan tidak cocok dengan wallet.",
  CHAIN_UNAVAILABLE: "Chain tidak bisa dihubungi. Coba lagi nanti.",
  CHAIN_APPLICATION_MISSING: "Pengajuan ini belum ada di pool.",
  CHAIN_APR_MISMATCH:
    "Bunga pool koperasi ini beda dari aplikasi, jadi tidak disalin.",
  CHAIN_ATTESTATION_MISSING: "Bukti penghasilan belum sah di chain.",
  CHAIN_BUSY: "Ada langkah chain yang sedang berjalan.",
  CHAIN_NOTHING_TO_RETRY: "Tidak ada langkah yang ditolak.",
  CHAIN_NOTHING_TO_SIGN: "Tidak ada yang perlu ditandatangani.",
  CHAIN_NOT_LATE:
    "Di chain pinjaman ini belum terlambat (atau sudah lewat 90 hari).",
  CHAIN_POOL_CASH: "Kas pool kurang untuk pinjaman ini.",
  CHAIN_POOL_CONCENTRATION: "Pinjaman melebihi 20% nilai pool.",
  CHAIN_RESTRUCTURE_LIMIT: "Jadwal ulang di chain sudah dua kali.",
  CHAIN_SIGNATURE_EXPIRED: "Permintaan tanda tangan kedaluwarsa. Siapkan lagi.",
  SALDO_WALLET_NOT_BOUND: "Saldomu sedang disiapkan. Coba lagi sebentar.",
  SIGNATURE_REQUIRED: "Konfirmasinya belum lengkap. Coba lagi.",
  LOAN_ON_CHAIN:
    "Pendanaan ini lewat jalur lain. Muat ulang halaman lalu coba lagi.",
  LOAN_NOT_ONCHAIN_FIT:
    "Pinjaman bisa Rp2–25 juta selama 2–12 minggu, dibayar tiap minggu. Ubah jumlah atau lamanya.",
  CHAIN_SIGNER_NOT_ON_POOL: "Wallet ini bukan penanda tangan pool koperasi.",
  CHAIN_STATE_MISMATCH: "Status pinjaman di chain tidak cocok.",
  RATE_LIMITED: "Terlalu banyak permintaan. Tunggu sebentar.",
  DEMO_NOT_CONFIGURED:
    "Layanan bukti tiruan belum dikonfigurasi (DEMO_SOURCES_URL).",
  DEMO_LOGIN_FAILED: "Gagal masuk ke layanan bukti tiruan.",
  DEMO_PROOF_FAILED: "Layanan bukti tiruan menolak permintaan.",
  FORBIDDEN: "Kamu belum jadi anggota aktif koperasi ini.",
};

/** The same messages in English. */
const MESSAGES_EN: Record<string, string> = {
  API_UNREACHABLE:
    "Can't reach the server. Check your connection and try again.",
  API_NOT_CONFIGURED:
    "The API isn't configured: check the .env variables (DATABASE_URL, PRIVY_*, etc.).",
  UNAUTHENTICATED: "Your session isn't valid. Sign in again.",
  NOT_FOUND: "Not found, or you don't have access.",
  INVALID_REQUEST: "Something in the form isn't valid. Check it again.",
  ALREADY_MEMBER: "You're already a member of this cooperative.",
  CONSENT_ACTIVE: "This consent is already active.",
  CONSENT_REQUIRED: "Data consent isn't complete yet.",
  EKYC_REQUIRED: "The ID check isn't finished yet.",
  EKYC_FAILED: "The ID check failed. Try another persona.",
  FEATURES_REQUIRED: "The cash-flow proof hasn't been processed yet.",
  FEATURES_CHANGED: "The proof changed after the score was worked out.",
  INCOMPLETE_BANK_EVIDENCE: "The bank account proof isn't complete.",
  INCOMPLETE_QRIS_EVIDENCE: "The QRIS proof isn't complete.",
  QUOTE_USED: "This signature was already used. Tap fund again.",
  USDC_SWAP_FAILED: "The USDC swap failed. Your USDC didn't move.",
  USDC_KEPT_IN_SALDO:
    "This loan filled up first. Your USDC was swapped and the Rupiah is in your balance.",
  PROOF_REUSED: "This proof was already sent.",
  SCORE_LOCKED: "The score is locked.",
  SCORE_REQUIRED: "This application has no credit score yet.",
  STALE_DATA: "The proof data has expired.",
  MALFORMED:
    "We don't recognise the data from this link. Get a new link and try again.",
  MALFORMED_DATA:
    "The data from this link is incomplete or broken. Get a new link and try again.",
  UNKNOWN_PROVIDER:
    "This link comes from a source we don't know yet. Use a link from the bank or QRIS site shown on this page.",
  IDENTIFIER_MISMATCH:
    "The data from this link doesn't match its proof. Get a new link and try again.",
  BAD_SIGNATURE:
    "We couldn't verify the data from this link. Get a new link and try again.",
  UNTRUSTED_WITNESS:
    "The checker for this data isn't registered on the server (RECLAIM_ATTESTORS doesn't match). Contact the Lokartha team.",
  WRONG_APPLICANT:
    "This link was made for another account. Get a new link after signing in with yours.",
  STALE: "This link is too old. Get a new link and try again.",
  FUTURE_TIMESTAMP:
    "The time in this link's data looks wrong. Get a new link and try again.",
  INCOMPLETE:
    "The data from the links isn't complete. Make sure both the bank and QRIS links come from the sites shown.",
  WRONG_APPLICATION: "This proof is for another application.",
  OVERRIDE_REASON_REQUIRED:
    "There's a risk note: give a reason for the exception (at least 20 characters).",
  SLUG_TAKEN: "Another cooperative already uses that slug.",
  POOL_EXISTS: "This cooperative's pool already exists.",
  POOL_NOT_READY: "The cooperative's pool isn't ready yet.",
  SIGNER_WALLET_MISSING:
    "A signer hasn't linked a wallet to their account yet.",
  NO_MATCHING_ONCHAIN_EVENT: "The transaction isn't on chain yet.",
  WALLET_BOUND: "This account is already linked to another wallet.",
  APPROVAL_SIGNER_MISMATCH: "The signature doesn't match the wallet.",
  CHAIN_UNAVAILABLE: "Can't reach the chain. Try again later.",
  CHAIN_APPLICATION_MISSING: "This application isn't in the pool yet.",
  CHAIN_APR_MISMATCH:
    "This cooperative's pool rate differs from the app's, so it wasn't copied.",
  CHAIN_ATTESTATION_MISSING: "The income proof isn't valid on chain yet.",
  CHAIN_BUSY: "A chain step is already running.",
  CHAIN_NOTHING_TO_RETRY: "No step was rejected.",
  CHAIN_NOTHING_TO_SIGN: "Nothing needs signing.",
  CHAIN_NOT_LATE: "On chain this loan isn't late yet (or is past 90 days).",
  CHAIN_POOL_CASH: "The pool doesn't have enough cash for this loan.",
  CHAIN_POOL_CONCENTRATION: "The loan is more than 20% of the pool.",
  CHAIN_RESTRUCTURE_LIMIT:
    "The schedule has already been changed twice on chain.",
  CHAIN_SIGNATURE_EXPIRED: "The signature request expired. Prepare it again.",
  SALDO_WALLET_NOT_BOUND:
    "Your balance is still being set up. Try again in a moment.",
  SIGNATURE_REQUIRED: "The confirmation wasn't complete. Try again.",
  LOAN_ON_CHAIN:
    "This funding goes another way. Reload the page and try again.",
  LOAN_NOT_ONCHAIN_FIT:
    "Loans can be Rp2–25 million over 2–12 weeks, paid weekly. Change the amount or the length.",
  CHAIN_SIGNER_NOT_ON_POOL:
    "This wallet isn't a signer of the cooperative's pool.",
  CHAIN_STATE_MISMATCH: "The loan's status on chain doesn't match.",
  RATE_LIMITED: "Too many requests. Wait a moment.",
  DEMO_NOT_CONFIGURED:
    "The practice proof service isn't configured (DEMO_SOURCES_URL).",
  DEMO_LOGIN_FAILED: "Couldn't sign in to the practice proof service.",
  DEMO_PROOF_FAILED: "The practice proof service refused the request.",
  FORBIDDEN: "You're not an active member of this cooperative yet.",
};

export function errorMessage(
  error: unknown,
  b: Bahasa = bahasaAktif(),
): string {
  if (error instanceof ApiError) {
    const known = (b === "en" ? MESSAGES_EN : MESSAGES)[error.code];
    // The code stays visible so a report can name it.
    return known
      ? `${known} (${b === "en" ? "code" : "kode"}: ${error.code})`
      : `${b === "en" ? "Failed" : "Gagal"} (${error.code}).`;
  }
  return error instanceof Error
    ? error.message
    : b === "en"
      ? "Something went wrong."
      : "Terjadi kesalahan.";
}

// ---------------------------------------------------------------- lending (PRD)

export interface LoanView {
  id: string;
  applicationId: string;
  koperasiId: string;
  segment: "micro" | "small";
  status:
    | "under_review"
    | "awaiting_funding"
    | "active"
    | "repaid"
    | "defaulted"
    | "rejected";
  grade: string;
  decisionMode: "auto" | "officer" | "pending";
  decisionNote: string | null;
  checks: {
    secondSourceVerified?: boolean;
    guarantors?: string[];
    resurvey?: boolean;
  };
  requested: number;
  creditLine: number;
  principal: number;
  aprBps: number;
  tenorDays: number;
  repayment: "weekly" | "bullet";
  tranches: {
    juniorBps: number;
    junior: number;
    senior: number;
    seniorRateBps: number;
    seniorOwed: number;
    seniorPaid: number;
    juniorPaid: number;
  };
  outstanding: number;
  daysPastDue: number;
  escalationLevel: 0 | 1 | 2 | 3 | 4;
  disbursedAt: string | null;
  closedAt: string | null;
  installments: Array<{
    seq: number;
    dueDate: string;
    principal: number;
    interest: number;
    paid: number;
    status: "due" | "paid" | "superseded";
  }>;
  payments: Array<{
    amount: number;
    source: string;
    senior: number;
    junior: number;
    createdAt: string;
  }>;
  events: Array<{
    kind: string;
    note: string | null;
    params: Record<string, unknown>;
    createdAt: string;
  }>;
  sft: {
    tokenId: number;
    kind: "cashflow" | "invoice";
    slot: string;
    value: number;
    status: string;
    allocations: Array<{ holder: string; value: number }>;
  } | null;
  viewerRole?: string;
}

export interface FinancingView {
  applicationId: string;
  segment: "micro" | "small";
  invoice: {
    number: string;
    offTaker: string;
    amount: number;
    issueDate: string;
    dueDays: number;
    verified: boolean;
  } | null;
  loan: LoanView | null;
}

export interface KoperasiLoanRow {
  id: string;
  applicationId: string;
  applicationRef: string;
  businessName: string | null;
  segment: "micro" | "small";
  status: LoanView["status"];
  grade: string;
  decisionMode: string;
  principal: number;
  outstanding: number;
  daysPastDue: number;
  escalationLevel: number;
  createdAt: string;
}

export interface CapitalView {
  balance: number;
  deployed: number;
  totals: Record<string, number>;
}

export interface NeobankView {
  accountNumber: string;
  balance: number;
  transactions: Array<{
    id: string;
    kind: string;
    amount: number;
    loanId: string | null;
    note: string | null;
    createdAt: string;
  }>;
}

export interface SeniorPoolView {
  seniorRateBps: number;
  idrPerUsdc: number;
  cash: number;
  outstanding: number;
  nav: number;
  sharePrice: number;
  activeLoans: number;
  koperasiCount: number;
  portfolio: {
    total: number;
    senior: number;
    junior: number;
    weightedAprBps: number;
    firstLossThreshold: number;
  };
  closed: Record<string, number>;
  recoveredFromJunior: number;
  position: {
    shares: number;
    deposited: number;
    withdrawn: number;
    value: number;
  };
}

export interface LendingParams {
  demoTools: boolean;
  /** Income is proved with the sample bank and QRIS sources (no real provider yet). */
  demoIncome: boolean;
  idrPerUsdc: number;
  seniorRateBps: number;
  qrisInstallmentBps: number;
  guarantors: { min: number; max: number };
  integrations: {
    didit: boolean;
    xendit: boolean;
    reclaim: {
      bank: boolean;
      qris: boolean;
      payroll: boolean;
      ideb: boolean;
      /** The e-Faktur invoice, for an invoice request. */
      invoice?: boolean;
    };
  };
  /** The sites a borrower copies data links from; null when links are off. */
  sourceSites: {
    bank: string;
    qris: string;
    payroll?: string;
    ideb?: string;
    /** The e-Faktur site, for an invoice request. */
    invoice?: string;
  } | null;
  payoutBanks: Array<{ code: string; name: string }>;
}

export interface PayoutAccountView {
  bank: string;
  accountHolder: string;
  accountLast4: string;
}

export interface QrisView {
  referenceId: string;
  qrString: string;
  amount: number;
}

Object.assign(MESSAGES, {
  ALREADY_DECIDED: "Pengajuan ini sudah diputuskan.",
  SECOND_SOURCE_REQUIRED:
    "Grade B: konfirmasi dulu bukti transaksi tambahan sudah dicek.",
  GROUP_LIABILITY_REQUIRED:
    "Grade C: isi 3–5 anggota tanggung renteng, atau centang survei ulang.",
  INSUFFICIENT_BALANCE: "Saldo tidak cukup.",
  POOL_LIQUIDITY_SHORT:
    "Kas Senior Pool sedang tidak cukup untuk penarikan ini.",
  LOAN_NOT_ACTIVE: "Pinjaman ini tidak sedang berjalan.",
  ESCALATION_LEVEL_TOO_LOW:
    "Tindakan ini belum boleh: tingkat keterlambatan belum sampai.",
  INVOICE_REQUIRED: "Isi data faktur dulu.",
  INVOICE_VERIFIED: "Faktur sudah terverifikasi dan tidak bisa diubah.",
  WRONG_SEGMENT: "Faktur hanya untuk pengajuan segmen usaha kecil.",
  KYC_PROVIDER_DISABLED: "Verifikasi Didit belum dikonfigurasi.",
  PROOF_PROVIDER_DISABLED: "Membaca data lewat link belum bisa dipakai.",
  PROOF_PORTAL_UNAVAILABLE:
    "Halaman verifikasi sedang tidak bisa dibuka. Pakai cara tempel link di kotaknya.",
  SOURCE_LINK_ORIGIN:
    "Link ini bukan dari situs yang didaftarkan di server. Buka situsnya lewat tombol “Buka situs…” di bawah kolom, lalu salin link dari sana.",
  SOURCE_LINK_WRONG_SOURCE:
    "Ini link sumber yang lain. Tempel di kotak sumber yang sesuai (rekening, QRIS, riwayat pinjaman, atau slip gaji).",
  SOURCE_LINK_PATH:
    "Ini bukan link data. Salin “Link untuk dibagikan”, bukan alamat halaman.",
  SOURCE_LINK_NO_TOKEN:
    "Link terpotong: bagian akhirnya (kode setelah “t=”) hilang. Salin lagi seluruh link.",
  SOURCE_LINK_INVALID:
    "Link tidak dikenali. Salin lagi “Link untuk dibagikan” dari situs sumbernya.",
  SOURCE_LINK_EXPIRED:
    "Link ini sudah kedaluwarsa (berlaku 15 menit). Buka situsnya, salin “Link untuk dibagikan” yang baru, lalu kirim lagi.",
  SOURCE_FETCH_FAILED:
    "Data dari link belum terbaca. Link mungkin sudah lewat 15 menit; ambil link baru lalu coba lagi.",
  SOURCE_READING:
    "Data yang kamu kirim tadi masih dibaca. Tunggu saja, hasilnya muncul sendiri begitu selesai.",
  PAYMENT_PROVIDER_DISABLED: "Pembayaran Xendit belum dikonfigurasi.",
});
