import {
  type Bahasa,
  bahasaAktif,
  LOKAL,
  type Penerjemah,
  type Teks,
} from "./bahasa";

export const APPLICATION_STATUS_LABEL: Record<string, Teks> = {
  draft: { id: "Draf", en: "Draft" },
  submitted: { id: "Diajukan", en: "Submitted" },
  under_review: { id: "Ditinjau", en: "Under review" },
  approved: { id: "Disetujui", en: "Approved" },
  rejected: { id: "Ditolak", en: "Rejected" },
  cancelled: { id: "Dibatalkan", en: "Cancelled" },
  active: { id: "Berjalan", en: "Active" },
};

export const RECOMMENDATION_LABEL: Record<string, Teks> = {
  approve: { id: "Setujui", en: "Approve" },
  approve_with_second_source: {
    id: "Setujui dengan sumber data kedua",
    en: "Approve with a second data source",
  },
  joint_liability_or_resurvey: {
    id: "Tanggung renteng atau survei ulang",
    en: "Joint liability or re-survey",
  },
  reject: { id: "Tolak", en: "Reject" },
};

export const SUBSCORE_LABEL: Record<string, Teks> = {
  stability: { id: "Stabilitas arus kas", en: "Cash flow stability" },
  trend: { id: "Tren", en: "Trend" },
  cashflow: { id: "Arus kas bebas", en: "Free cash flow" },
  evidence: { id: "Kualitas bukti", en: "Evidence quality" },
};

export const FLAG_LABEL: Record<string, Teks> = {
  COLLECTIBILITY_3_PLUS_ACTIVE: {
    id: "Ada fasilitas aktif dengan kolektibilitas 3 atau lebih",
    en: "An active facility with collectibility 3 or worse",
  },
  DSR_ABOVE_LIMIT: {
    id: "Rasio cicilan terhadap pendapatan (DSR) di atas batas",
    en: "Debt service ratio (DSR) above the limit",
  },
  NO_IDEB: { id: "Belum ada laporan iDeb", en: "No iDeb report yet" },
  UNVERIFIED_IDEB: {
    id: "Laporan iDeb belum terverifikasi",
    en: "iDeb report not verified",
  },
  GRADE_D: { id: "Peringkat kredit D", en: "Credit grade D" },
};

/** Flags the API refuses to sign over without a written override reason. */
export const OVERRIDE_FLAGS = new Set([
  "COLLECTIBILITY_3_PLUS_ACTIVE",
  "DSR_ABOVE_LIMIT",
  "NO_IDEB",
  "UNVERIFIED_IDEB",
]);

export function statusLabel(status: string, t: Penerjemah): string {
  const kata = APPLICATION_STATUS_LABEL[status];
  return kata ? t(kata) : status;
}

export function formatBps(bps: number): string {
  return `${(bps / 100).toFixed(1).replace(".", ",")}%`;
}

export function shortId(value: string): string {
  return value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

export function formatDateIso(iso: string, b: Bahasa = bahasaAktif()): string {
  return new Date(iso).toLocaleDateString(LOKAL[b], {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export const LOAN_STATUS_LABEL: Record<string, Teks> = {
  under_review: {
    id: "Menunggu keputusan koperasi",
    en: "Waiting for the cooperative's decision",
  },
  awaiting_funding: {
    id: "Disetujui · menunggu pendanaan",
    en: "Approved · waiting for funding",
  },
  active: { id: "Berjalan", en: "Active" },
  repaid: { id: "Lunas", en: "Repaid" },
  defaulted: { id: "Wanprestasi (default)", en: "Defaulted" },
  rejected: { id: "Ditolak", en: "Rejected" },
};

export const ESCALATION_LABEL: Record<number, Teks> = {
  0: { id: "Lancar", en: "Current" },
  1: {
    id: "Tingkat 1 · masa tenggang & pengingat (hari 1–7)",
    en: "Level 1 · grace period & reminders (days 1–7)",
  },
  2: {
    id: "Tingkat 2 · pendekatan kekeluargaan (hari 8–30)",
    en: "Level 2 · personal approach (days 8–30)",
  },
  3: {
    id: "Tingkat 3 · restrukturisasi 3R (hari 31–90)",
    en: "Level 3 · 3R restructuring (days 31–90)",
  },
  4: {
    id: "Tingkat 4 · wanprestasi (> 90 hari)",
    en: "Level 4 · default (> 90 days)",
  },
};

export const EVENT_LABEL: Record<string, Teks> = {
  decided: { id: "Keputusan", en: "Decision" },
  funded: { id: "Didanai (Junior + Senior)", en: "Funded (Junior + Senior)" },
  disbursed: { id: "Dicairkan ke kartu", en: "Paid out to card" },
  payment: { id: "Pembayaran", en: "Payment" },
  reminder: {
    id: "Pengingat WhatsApp (tiruan)",
    en: "WhatsApp reminder (simulated)",
  },
  field_visit: { id: "Kunjungan lapangan", en: "Field visit" },
  reschedule: { id: "Rescheduling", en: "Rescheduling" },
  recondition: { id: "Reconditioning", en: "Reconditioning" },
  restructure: { id: "Restructuring", en: "Restructuring" },
  default: { id: "Dinyatakan wanprestasi", en: "Declared in default" },
  repaid: { id: "Lunas", en: "Repaid" },
  payout_failed: { id: "Transfer gagal", en: "Transfer failed" },
};

export const NEOBANK_KIND_LABEL: Record<string, Teks> = {
  disbursement: { id: "Pencairan pinjaman", en: "Loan payout" },
  qris_sale: { id: "Penjualan QRIS", en: "QRIS sale" },
  installment: { id: "Cicilan", en: "Installment" },
  topup: { id: "Setoran tunai", en: "Cash deposit" },
};

export function loanStatusLabel(status: string, t: Penerjemah): string {
  const kata = LOAN_STATUS_LABEL[status];
  return kata ? t(kata) : status;
}
