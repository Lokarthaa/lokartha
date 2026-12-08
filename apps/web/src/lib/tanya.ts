/**
 * Questions and answers for the landing page and the help page. Every number
 * comes from the system's own rules, never from an example.
 */
import { PLATFORM_FEE_BPS } from "@lokartha/shared";
import type { Teks } from "./bahasa";
import { TENOR_DAYS } from "./direct";
import {
  AMOUNT,
  DEFAULT_DAYS,
  FUNDING_DAYS,
  LATE_FEE,
  MIN_CONTRIBUTION,
  QRIS_MONTHS,
} from "./landing";
import { formatBps, formatRupiah } from "./loan";

/** "5,0%" reads as "5%". */
export const persen = (bps: number): string =>
  formatBps(bps).replace(",0%", "%");

export type Topik = "cicilan" | "saldo" | "akun";

export interface Tanya {
  id: string;
  topik: Topik;
  tanya: Teks;
  jawab: Teks;
}

export const TOPIK: Record<Topik, { judul: Teks; isi: Teks }> = {
  cicilan: {
    judul: { id: "Cicilan", en: "Payments" },
    isi: { id: "Bayar, telat, denda", en: "Paying, late, fees" },
  },
  saldo: {
    judul: { id: "Saldo & dana", en: "Balance & funding" },
    isi: { id: "Isi, tarik, mendanai", en: "Top up, withdraw, fund" },
  },
  akun: {
    judul: { id: "Akun", en: "Account" },
    isi: { id: "Masuk, identitas, rekening", en: "Sign-in, ID, bank account" },
  },
};

export const PERTANYAAN: Tanya[] = [
  {
    id: "apa",
    topik: "akun",
    tanya: { id: "Lokartha itu apa?", en: "What is Lokartha?" },
    jawab: {
      id: "Tempat usaha kecil meminjam dan membayar cicilan sesuai jadwal yang mereka pilih. Pinjamannya didanai bersama oleh beberapa pendana, dan semua uangnya dalam Rupiah.",
      en: "A place where small businesses borrow and pay back on a schedule they choose. Each loan is funded together by several lenders, and all the money is in Rupiah.",
    },
  },
  {
    id: "siapa",
    topik: "akun",
    tanya: { id: "Siapa yang bisa mengajukan?", en: "Who can apply?" },
    jawab: {
      id: `Usaha yang sudah memakai QRIS minimal ${QRIS_MONTHS} bulan, punya rekening usaha terpisah, dan lolos cek identitas.`,
      en: `Businesses that have used QRIS for at least ${QRIS_MONTHS} months, have a separate business bank account, and pass the ID check.`,
    },
  },
  {
    id: "berapa",
    topik: "cicilan",
    tanya: {
      id: "Berapa pinjaman dan lama cicilan?",
      en: "How much can I borrow, and for how long?",
    },
    jawab: {
      id: `Pinjaman mulai ${formatRupiah(AMOUNT.min)} sampai ${formatRupiah(AMOUNT.max)}, paling sebentar ${TENOR_DAYS.min} hari, selama apa pun yang kamu butuhkan. Cicilannya bisa harian, mingguan, dua mingguan, bulanan, sekali di akhir, atau tiap berapa hari yang kamu atur sendiri. Pinjaman maksimalmu ditentukan dari data usahamu.`,
      en: `From ${formatRupiah(AMOUNT.min)} to ${formatRupiah(AMOUNT.max)}, for at least ${TENOR_DAYS.min} days and as long as you need. Pay daily, weekly, every two weeks, monthly, once at the end, or every so many days you choose. Your limit is set from your business data.`,
    },
  },
  {
    id: "denda",
    topik: "cicilan",
    tanya: { id: "Berapa denda kalau telat?", en: "What's the late fee?" },
    jawab: {
      id: `Denda ${formatBps(LATE_FEE.perDayBps)} per hari dari cicilan yang telat, paling banyak ${persen(LATE_FEE.capBps)} dari pinjaman. Pengajuan berikutnya ditunda sampai lunas.`,
      en: `${formatBps(LATE_FEE.perDayBps)} a day on the late payment, capped at ${persen(LATE_FEE.capBps)} of the loan. New applications wait until it's paid off.`,
    },
  },
  {
    id: "macet",
    topik: "cicilan",
    tanya: {
      id: "Apa yang terjadi kalau pinjaman macet?",
      en: "What happens if a loan defaults?",
    },
    jawab: {
      id: `Kalau cicilan lewat ${DEFAULT_DAYS} hari, pinjaman ditandai macet. Bagi pendana, kerugian dibagi sesuai porsi masing-masing.`,
      en: `If a payment is more than ${DEFAULT_DAYS} days late, the loan is marked as defaulted. Lenders share the loss in proportion to what each put in.`,
    },
  },
  {
    id: "bayar",
    topik: "cicilan",
    tanya: {
      id: "Bagaimana cara bayar cicilan?",
      en: "How do I make a payment?",
    },
    jawab: {
      id: "Lewat QRIS atau virtual account bank. Jumlahnya tampil di layar dan tidak bisa diubah.",
      en: "With QRIS or a bank virtual account. The amount is shown on screen and can't be changed.",
    },
  },
  {
    id: "rekening",
    topik: "akun",
    tanya: {
      id: "Kenapa rekening usaha perlu dihubungkan?",
      en: "Why connect my business bank account?",
    },
    jawab: {
      id: "Dari mutasi rekening, kami menghitung berapa yang bisa kamu pinjam. Yang dibaca hanya mutasi enam bulan terakhir, dan kamu setuju lebih dulu di setiap sesi. Kata sandi bankmu tidak kami lihat atau simpan.",
      en: "Your statement tells us how much you can borrow. We only read the last six months, and you agree first every time. We never see or keep your bank password.",
    },
  },
  {
    id: "tarik",
    topik: "saldo",
    tanya: {
      id: "Bagaimana cara tarik saldo?",
      en: "How do I withdraw my balance?",
    },
    jawab: {
      id: "Buka halaman Saldo, lalu pilih tarik ke bank. Uang masuk ke rekening yang namanya cocok dengan nama di KTP.",
      en: "Open the Balance page and choose withdraw to bank. The money goes to an account whose name matches your ID card.",
    },
  },
  {
    id: "rugi",
    topik: "saldo",
    tanya: { id: "Apakah pendana bisa rugi?", en: "Can lenders lose money?" },
    jawab: {
      id: `Bisa. Tidak ada agunan dan belum ada dana cadangan. Kalau pinjaman macet, kerugian dibagi sesuai porsi tiap pendana. Dari biaya pinjam, platform mengambil ${persen(PLATFORM_FEE_BPS)} per tahun.`,
      en: `Yes. There's no collateral and no reserve fund yet. If a loan defaults, lenders share the loss in proportion. The platform takes ${persen(PLATFORM_FEE_BPS)} a year out of the borrowing cost.`,
    },
  },
  {
    id: "tidak-penuh",
    topik: "saldo",
    tanya: {
      id: "Bagaimana kalau pengajuan tidak terisi penuh?",
      en: "What if an application isn't fully funded?",
    },
    jawab: {
      id: `Kalau belum penuh dalam ${FUNDING_DAYS} hari, dana pendana dikembalikan dan pengajuan dibatalkan tanpa biaya.`,
      en: `If it isn't full within ${FUNDING_DAYS} days, lenders get their money back and the application is cancelled at no cost.`,
    },
  },
  {
    id: "mulai-danai",
    topik: "saldo",
    tanya: {
      id: "Berapa paling sedikit untuk mendanai?",
      en: "What's the least I can fund?",
    },
    jawab: {
      id: `Mulai ${formatRupiah(MIN_CONTRIBUTION)} per pengajuan. Satu pengajuan didanai bersama beberapa pendana.`,
      en: `From ${formatRupiah(MIN_CONTRIBUTION)} per application. Each application is funded together by several lenders.`,
    },
  },
];
