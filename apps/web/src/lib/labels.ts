export const APPLICATION_STATUS_LABEL: Record<string, string> = {
  draft: "Draf",
  submitted: "Diajukan",
  under_review: "Ditinjau",
  approved: "Disetujui",
  rejected: "Ditolak",
  cancelled: "Dibatalkan",
  active: "Berjalan",
};

export const RECOMMENDATION_LABEL: Record<string, string> = {
  approve: "Setujui",
  approve_with_second_source: "Setujui dengan sumber data kedua",
  joint_liability_or_resurvey: "Tanggung renteng atau survei ulang",
  reject: "Tolak",
};

export const SUBSCORE_LABEL: Record<string, string> = {
  stability: "Stabilitas arus kas",
  trend: "Tren",
  cashflow: "Arus kas bebas",
  evidence: "Kualitas bukti",
};

export const FLAG_LABEL: Record<string, string> = {
  COLLECTIBILITY_3_PLUS_ACTIVE:
    "Ada fasilitas aktif dengan kolektibilitas 3 atau lebih",
  DSR_ABOVE_LIMIT: "Rasio cicilan terhadap pendapatan (DSR) di atas batas",
  NO_IDEB: "Belum ada laporan iDeb",
  UNVERIFIED_IDEB: "Laporan iDeb belum terverifikasi",
  GRADE_D: "Peringkat kredit D",
};

/** Flags the API refuses to sign over without a written override reason. */
export const OVERRIDE_FLAGS = new Set([
  "COLLECTIBILITY_3_PLUS_ACTIVE",
  "DSR_ABOVE_LIMIT",
  "NO_IDEB",
  "UNVERIFIED_IDEB",
]);

export function statusLabel(status: string): string {
  return APPLICATION_STATUS_LABEL[status] ?? status;
}

export function formatBps(bps: number): string {
  return `${(bps / 100).toFixed(1).replace(".", ",")}%`;
}

export function shortId(value: string): string {
  return value.length > 14 ? `${value.slice(0, 8)}…${value.slice(-4)}` : value;
}

export function formatDateIso(iso: string): string {
  return new Date(iso).toLocaleDateString("id-ID", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}

export const LOAN_STATUS_LABEL: Record<string, string> = {
  under_review: "Menunggu keputusan koperasi",
  awaiting_funding: "Disetujui · menunggu pendanaan",
  active: "Berjalan",
  repaid: "Lunas",
  defaulted: "Wanprestasi (default)",
  rejected: "Ditolak",
};

export const ESCALATION_LABEL: Record<number, string> = {
  0: "Lancar",
  1: "Tingkat 1 · masa tenggang & pengingat (hari 1–7)",
  2: "Tingkat 2 · pendekatan kekeluargaan (hari 8–30)",
  3: "Tingkat 3 · restrukturisasi 3R (hari 31–90)",
  4: "Tingkat 4 · wanprestasi (> 90 hari)",
};

export const EVENT_LABEL: Record<string, string> = {
  decided: "Keputusan",
  funded: "Didanai (Junior + Senior)",
  disbursed: "Dicairkan ke kartu",
  payment: "Pembayaran",
  reminder: "Pengingat WhatsApp (tiruan)",
  field_visit: "Kunjungan lapangan",
  reschedule: "Rescheduling",
  recondition: "Reconditioning",
  restructure: "Restructuring",
  default: "Dinyatakan wanprestasi",
  repaid: "Lunas",
  payout_failed: "Transfer gagal",
};

export const NEOBANK_KIND_LABEL: Record<string, string> = {
  disbursement: "Pencairan pinjaman",
  qris_sale: "Penjualan QRIS",
  installment: "Cicilan",
  topup: "Setoran tunai",
};

export function loanStatusLabel(status: string): string {
  return LOAN_STATUS_LABEL[status] ?? status;
}
