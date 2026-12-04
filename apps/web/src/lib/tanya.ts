/**
 * Questions and answers for the landing page and the help page. Every number
 * comes from the system's own rules, never from an example.
 */
import { PLATFORM_FEE_BPS } from "@lokartha/shared";
import {
  AMOUNT,
  DEFAULT_DAYS,
  FUNDING_DAYS,
  LATE_FEE,
  MIN_CONTRIBUTION,
  QRIS_MONTHS,
  WEEKS,
} from "./landing";
import { formatBps, formatRupiah } from "./loan";

/** "5,0%" reads as "5%". */
export const persen = (bps: number): string =>
  formatBps(bps).replace(",0%", "%");

export type Topik = "cicilan" | "saldo" | "akun";

export interface Tanya {
  id: string;
  topik: Topik;
  tanya: string;
  jawab: string;
}

export const TOPIK: Record<Topik, { judul: string; isi: string }> = {
  cicilan: { judul: "Cicilan", isi: "Bayar, telat, denda" },
  saldo: { judul: "Saldo & dana", isi: "Isi, tarik, mendanai" },
  akun: { judul: "Akun", isi: "Masuk, identitas, rekening" },
};

export const PERTANYAAN: Tanya[] = [
  {
    id: "apa",
    topik: "akun",
    tanya: "Lokartha itu apa?",
    jawab:
      "Tempat usaha kecil meminjam dan membayar cicilan tiap minggu. Pinjamannya didanai bersama oleh beberapa pendana, dan semua uangnya dalam Rupiah.",
  },
  {
    id: "siapa",
    topik: "akun",
    tanya: "Siapa yang bisa mengajukan?",
    jawab: `Usaha yang sudah memakai QRIS minimal ${QRIS_MONTHS} bulan, punya rekening usaha terpisah, dan lolos cek identitas.`,
  },
  {
    id: "berapa",
    topik: "cicilan",
    tanya: "Berapa pinjaman dan lama cicilan?",
    jawab: `Pinjaman mulai ${formatRupiah(AMOUNT.min)} sampai ${formatRupiah(AMOUNT.max)}, dicicil tiap minggu selama ${WEEKS.min} sampai ${WEEKS.max} minggu. Pinjaman maksimalmu ditentukan dari data usahamu.`,
  },
  {
    id: "denda",
    topik: "cicilan",
    tanya: "Berapa denda kalau telat?",
    jawab: `Denda ${formatBps(LATE_FEE.perDayBps)} per hari dari cicilan yang telat, paling banyak ${persen(LATE_FEE.capBps)} dari pinjaman. Pengajuan berikutnya ditunda sampai lunas.`,
  },
  {
    id: "macet",
    topik: "cicilan",
    tanya: "Apa yang terjadi kalau pinjaman macet?",
    jawab: `Kalau cicilan lewat ${DEFAULT_DAYS} hari, pinjaman ditandai macet. Bagi pendana, kerugian dibagi sesuai porsi masing-masing.`,
  },
  {
    id: "bayar",
    topik: "cicilan",
    tanya: "Bagaimana cara bayar cicilan?",
    jawab:
      "Lewat QRIS atau virtual account bank. Jumlahnya tampil di layar dan tidak bisa diubah.",
  },
  {
    id: "rekening",
    topik: "akun",
    tanya: "Kenapa rekening usaha perlu dihubungkan?",
    jawab:
      "Dari mutasi rekening, kami menghitung berapa yang bisa kamu pinjam. Yang dibaca hanya mutasi enam bulan terakhir, dan kamu setuju lebih dulu di setiap sesi. Kata sandi bankmu tidak kami lihat atau simpan.",
  },
  {
    id: "tarik",
    topik: "saldo",
    tanya: "Bagaimana cara tarik saldo?",
    jawab:
      "Buka halaman Saldo, lalu pilih tarik ke bank. Uang masuk ke rekening yang namanya cocok dengan nama di KTP.",
  },
  {
    id: "rugi",
    topik: "saldo",
    tanya: "Apakah pendana bisa rugi?",
    jawab: `Bisa. Tidak ada agunan dan belum ada dana cadangan. Kalau pinjaman macet, kerugian dibagi sesuai porsi tiap pendana. Dari biaya pinjam, platform mengambil ${persen(PLATFORM_FEE_BPS)} per tahun.`,
  },
  {
    id: "tidak-penuh",
    topik: "saldo",
    tanya: "Bagaimana kalau pengajuan tidak terisi penuh?",
    jawab: `Kalau belum penuh dalam ${FUNDING_DAYS} hari, dana pendana dikembalikan dan pengajuan dibatalkan tanpa biaya.`,
  },
  {
    id: "mulai-danai",
    topik: "saldo",
    tanya: "Berapa paling sedikit untuk mendanai?",
    jawab: `Mulai ${formatRupiah(MIN_CONTRIBUTION)} per pengajuan. Satu pengajuan didanai bersama beberapa pendana.`,
  },
];
