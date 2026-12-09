import type { AnomalyCode } from "../features";
import { LOAN_MONTHS } from "../lending/params";
import type { Reason, ReasonCode } from "./types";

type Params = Record<string, string | number>;

function idr(value: string | number | undefined): string {
  if (typeof value !== "number") return String(value ?? "-");
  return value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

/** Indonesian decimal comma, no thousands separator: 0.799 becomes "0,799". */
function dec(value: string | number | undefined): string {
  return String(value ?? "-").replace(".", ",");
}

/** What an anomaly is called in a message. The raw code stays in the params only. */
const ANOMALY_LABELS: Record<AnomalyCode, string> = {
  ACCOUNT_NAME_MISMATCH: "nama rekening tidak sesuai",
  ACCOUNT_REUSED: "rekening dipakai pemohon lain",
  CIRCULAR_TRANSFER: "transfer berputar",
  PRE_APPLICATION_SPIKE: "lonjakan dana masuk sebelum pengajuan",
  PERIOD_GAP: "celah pada periode mutasi",
  BALANCE_DISCONTINUITY: "saldo tidak tersambung",
  QRIS_MISMATCH: "selisih settlement QRIS",
  LOW_CONFIDENCE: "keyakinan kategori rendah",
};

function anomalyLabel(code: string | number | undefined): string {
  return ANOMALY_LABELS[code as AnomalyCode] ?? "tidak dikenal";
}

/** Labels of a comma separated list of anomaly codes. */
function anomalyLabels(codes: string | number | undefined): string {
  return String(codes ?? "")
    .split(",")
    .filter((c) => c !== "")
    .map(anomalyLabel)
    .join(", ");
}

/** Indonesian message per reason code. Params hold numbers and codes only, never names. */
const MESSAGES = {
  ACCOUNT_NAME_MISMATCH: () =>
    "Nama pemilik rekening berbeda dengan nama eKYC, sehingga bukti ditolak.",
  ACCOUNT_REUSED: () =>
    "Rekening ini sudah dipakai pemohon lain, sehingga bukti ditolak.",
  CIRCULAR_TRANSFER: () =>
    "Ada dana yang berputar ke pihak lawan yang sama dalam jumlah serupa, sehingga grade dibatasi dan nilai bukti turun.",
  PRE_APPLICATION_SPIKE: () =>
    "Dana masuk melonjak dalam 30 hari sebelum pengajuan dibandingkan periode sebelumnya.",
  PERIOD_GAP: () =>
    "Mutasi tidak mencakup seluruh 91 hari penilaian, atau ada jeda panjang tanpa transaksi.",
  BALANCE_DISCONTINUITY: () =>
    "Saldo pada mutasi tidak tersambung dari satu transaksi ke transaksi berikutnya.",
  QRIS_MISMATCH: () =>
    "Total settlement QRIS berbeda lebih dari 10% dengan kredit QRIS di mutasi.",
  LOW_CONFIDENCE: (p: Params) =>
    `Keyakinan kategori pada dana masuk rendah (rata-rata ${dec(p.avgConfidence)}), sehingga perlu diperiksa manual.`,
  SINGLE_SOURCE: () =>
    "Penilaian hanya memakai satu sumber data, sehingga nilai bukti dikurangi.",
  ACCOUNT_AGE_SHORT: (p: Params) =>
    p.months === undefined
      ? "Umur rekening tidak diketahui, sehingga nilai bukti dikurangi."
      : `Umur rekening baru ${p.months} bulan, sehingga nilai bukti dikurangi.`,
  NO_INCOME: () =>
    "Tidak ada pendapatan usaha yang terbaca pada 91 hari terakhir.",
  STABILITY_WEAK: (p: Params) =>
    `Pendapatan kurang stabil (nilai kestabilan ${dec(p.score)}).`,
  CASHFLOW_WEAK: (p: Params) =>
    `Arus kas operasional lemah (nilai ${dec(p.score)}).`,
  NEGATIVE_CASHFLOW_MONTHS: (p: Params) =>
    `Arus kas operasional negatif pada ${p.months} dari 3 bulan terakhir.`,
  GRADE_CAPPED_BY_ANOMALY: (p: Params) =>
    `Grade dibatasi maksimal ${p.maxGrade} karena anomali ${anomalyLabel(p.anomaly)}.`,
  GRADE_D_BLOCKED: (p: Params) =>
    `Ada anomali yang menghalangi (${anomalyLabels(p.anomalies)}), sehingga grade D dan pengajuan ditolak.`,
  GRADE_D_LOW_SCORE: (p: Params) =>
    `Skor ${dec(p.score)} di bawah batas grade C (${dec(p.minScore)}), sehingga grade D dan pengajuan ditolak.`,
  LIMIT_REDUCED_BY_CASHFLOW: (p: Params) =>
    `Plafon diturunkan dari Rp${idr(p.fromLimit)} menjadi Rp${idr(p.toLimit)} agar cicilan ${LOAN_MONTHS.max} bulan muat dalam ${p.capPercent}% arus kas bersih bulanan.`,
  LIMIT_CAPPED_AT_MAXIMUM: (p: Params) =>
    `Plafon dibatasi pada maksimum Rp${idr(p.maxLimit)}.`,
  LIMIT_BELOW_MINIMUM: (p: Params) =>
    `Plafon akhir Rp${idr(p.limit)} di bawah minimum Rp${idr(p.minimum)}, sehingga pengajuan ditolak.`,
} as const satisfies Record<ReasonCode, (p: Params) => string>;

export function makeReason(code: ReasonCode, params: Params = {}): Reason {
  return { code, params, message: MESSAGES[code](params) };
}
