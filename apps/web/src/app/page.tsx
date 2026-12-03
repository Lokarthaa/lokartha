import { PLATFORM_FEE_BPS } from "@lokartha/shared";
import Link from "next/link";
import { BiayaContoh } from "@/components/home/biaya-contoh";
import { CaraKerja } from "@/components/home/cara-kerja";
import { HeroPinjam } from "@/components/home/hero";
import { MapSekat } from "@/components/ui/map";
import { PernyataanRisiko } from "@/components/ui/pernyataan-risiko";
import { SekatTanya } from "@/components/ui/sekat";
import {
  AMOUNT,
  DEFAULT_DAYS,
  FUNDING_DAYS,
  LATE_FEE,
  MIN_CONTRIBUTION,
  QRIS_MONTHS,
  WEEKS,
} from "@/lib/landing";
import { formatBps, formatRupiah } from "@/lib/loan";

export const metadata = {
  title: "Lokartha: pinjaman usaha kecil, cicilan mingguan",
  description:
    "Pinjam untuk usahamu dan cicil tiap minggu. Hitung sendiri cicilanmu, risiko dan biayanya ditulis jujur.",
};

const percent = (bps: number): string => formatBps(bps).replace(",0%", "%");

const syarat = [
  `Usahamu sudah memakai QRIS minimal ${QRIS_MONTHS} bulan.`,
  "Kamu punya rekening usaha yang terpisah dari rekening pribadi.",
  "Kamu lolos cek identitas.",
];

const pertanyaan: Array<[string, string]> = [
  [
    "Lokartha itu apa?",
    "Tempat usaha kecil meminjam dan membayar cicilan tiap minggu. Pinjamannya didanai bersama oleh beberapa pendana, dan semua uangnya dalam Rupiah.",
  ],
  [
    "Siapa yang bisa mengajukan?",
    `Usaha yang sudah memakai QRIS minimal ${QRIS_MONTHS} bulan, punya rekening usaha terpisah, dan lolos cek identitas.`,
  ],
  [
    "Berapa pinjaman dan lama cicilan?",
    `Pinjaman mulai ${formatRupiah(AMOUNT.min)} sampai ${formatRupiah(AMOUNT.max)}, dicicil tiap minggu selama ${WEEKS.min} sampai ${WEEKS.max} minggu. Pinjaman maksimalmu ditentukan dari data usahamu.`,
  ],
  [
    "Kenapa rekening usaha harus dihubungkan?",
    "Dari mutasi rekening, kami menghitung berapa yang bisa kamu pinjam. Yang dibaca hanya mutasi enam bulan terakhir, dan kamu setuju lebih dulu di setiap sesi.",
  ],
  [
    "Apakah kata sandiku dibaca?",
    "Tidak. Kata sandi bankmu tidak kami lihat atau simpan.",
  ],
  [
    "Apa itu denda?",
    `Biaya kalau cicilan telat. Denda ${formatBps(LATE_FEE.perDayBps)} per hari dari cicilan yang telat, maksimal ${percent(LATE_FEE.capBps)} dari pinjaman.`,
  ],
  [
    "Apakah pendana bisa rugi?",
    "Bisa. Tidak ada agunan dan belum ada dana cadangan. Kalau pinjaman macet, kerugian dibagi sesuai porsi tiap pendana.",
  ],
  [
    "Bagaimana cara bayar cicilan?",
    "Lewat QRIS atau virtual account bank. Jumlahnya tampil di layar dan tidak bisa diubah.",
  ],
  [
    "Bagaimana cara menarik uang bagi pendana?",
    "Pilih Tarik ke bank di halaman Saldo. Uang masuk ke rekening yang namanya cocok dengan nama di KTP.",
  ],
];

export default function Home() {
  return (
    <main id="isi" className="home polos">
      <section className="band" aria-labelledby="judul">
        <div className="wadah hero">
          <HeroPinjam />
        </div>
        <div className="wadah bukti-wadah">
          <dl className="bukti">
            <div>
              <dt className="nilai">
                {formatRupiah(AMOUNT.min)}–{formatRupiah(AMOUNT.max)}
              </dt>
              <dd className="ket">Pinjaman yang bisa diajukan</dd>
            </div>
            <div>
              <dt className="nilai">
                {WEEKS.min}–{WEEKS.max} minggu
              </dt>
              <dd className="ket">Lama cicilan, dibayar tiap minggu</dd>
            </div>
            <div>
              <dt className="nilai">{formatBps(LATE_FEE.perDayBps)} / hari</dt>
              <dd className="ket">
                Denda kalau telat, maksimal {percent(LATE_FEE.capBps)} dari
                pinjaman
              </dd>
            </div>
          </dl>
        </div>
      </section>

      <section className="band" aria-labelledby="jenis">
        <div className="wadah">
          <h2 id="jenis">Dua jenis pinjaman</h2>
          <div className="dua-map">
            <MapSekat skema="langit" nama="Kebutuhan usaha">
              <h3>Pinjaman untuk kebutuhan usaha</h3>
              <p>
                Pinjam sesuai penjualan usahamu, bayar tiap minggu dari omzet.
              </p>
              <dl className="facts">
                <dt>Dibaca dari</dt>
                <dd>Mutasi rekening usaha dan data QRIS</dd>
                <dt>Cocok untuk</dt>
                <dd>Beli stok, tambah modal kerja</dd>
              </dl>
            </MapSekat>
            <MapSekat skema="daisy" nama="Tagihan pembeli">
              <h3>Pinjaman dari tagihan pembeli</h3>
              <p>
                Tagihanmu ke pembeli sudah ada, tapi belum dibayar. Kamu dapat
                dananya dulu, pembeli yang melunasi.
              </p>
              <dl className="facts">
                <dt>Dibaca dari</dt>
                <dd>Faktur dan konfirmasi pembeli</dd>
                <dt>Cocok untuk</dt>
                <dd>Menunggu pembeli bayar tempo</dd>
              </dl>
            </MapSekat>
          </div>
        </div>
      </section>

      <section className="band band-putih" aria-labelledby="syarat">
        <div className="wadah">
          <h2 id="syarat">Siapa yang bisa mengajukan</h2>
          <ul className="syarat">
            {syarat.map((item) => (
              <li key={item}>
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2.5}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M4 12.5l5 5L20 6.5" />
                </svg>
                {item}
              </li>
            ))}
          </ul>
          <p>Kalau belum memenuhi, kami beri tahu apa yang perlu dilengkapi.</p>
        </div>
      </section>

      <section className="band" aria-labelledby="how" id="cara-kerja">
        <div className="wadah">
          <h2 id="how">Cara kerja</h2>
          <CaraKerja />
        </div>
      </section>

      <section
        className="band band-navy"
        aria-labelledby="judul-pendana"
        id="pendana"
      >
        <div className="wadah">
          <h2 id="judul-pendana">Danai usaha kecil, sebagian-sebagian.</h2>
          <p>
            Kamu danai bersama pendana lain. Satu pinjaman didanai oleh beberapa
            orang. Mulai {formatRupiah(MIN_CONTRIBUTION)}.
          </p>
          <PernyataanRisiko>
            Uangmu bisa berkurang. Tidak ada agunan dan belum ada dana cadangan.
            Kalau pinjaman macet, kerugian dibagi sesuai porsimu.
          </PernyataanRisiko>
          <Link className="button primary" href="/lend">
            Daftar sebagai pendana
          </Link>
        </div>
      </section>

      <section className="band" aria-labelledby="risk" id="risiko">
        <div className="wadah">
          <h2 id="risk">Risiko dan biaya</h2>
          <dl className="tanya-jawab">
            <div>
              <dt>Berapa biaya pinjam?</dt>
              <dd>
                <BiayaContoh />
              </dd>
            </div>
            <div>
              <dt>Berapa denda telat?</dt>
              <dd>
                {formatBps(LATE_FEE.perDayBps)} dari cicilan yang telat per
                hari, maksimal {percent(LATE_FEE.capBps)} dari pinjaman.
              </dd>
            </div>
            <div>
              <dt>Apa akibat telat bagi peminjam?</dt>
              <dd>Pengajuan berikutnya ditunda sampai lunas.</dd>
            </div>
            <div>
              <dt>Apa akibat lewat {DEFAULT_DAYS} hari?</dt>
              <dd>Pinjaman ditandai macet.</dd>
            </div>
            <div>
              <dt>Apa risiko bagi pendana?</dt>
              <dd>
                Uang bisa berkurang. Tidak ada agunan dan dana cadangan. Dari
                biaya pinjam, platform mengambil {percent(PLATFORM_FEE_BPS)} per
                tahun.
              </dd>
            </div>
            <div>
              <dt>Bagaimana kalau pengajuan tidak terisi penuh?</dt>
              <dd>
                Kalau belum penuh dalam {FUNDING_DAYS} hari, dana pendana
                dikembalikan dan pengajuan dibatalkan tanpa biaya.
              </dd>
            </div>
          </dl>
        </div>
      </section>

      <section className="band" aria-labelledby="faq" id="faq">
        <div className="wadah">
          <h2 id="faq">Pertanyaan umum</h2>
          <ul className="sekat-list sekat-tanya-daftar">
            {pertanyaan.map(([tanya, jawab]) => (
              <SekatTanya key={tanya} tanya={tanya} grup="faq">
                <p>{jawab}</p>
              </SekatTanya>
            ))}
          </ul>
        </div>
      </section>

      <section
        className="band band-penutup band-putih"
        aria-labelledby="penutup"
      >
        <div className="wadah">
          <h2 id="penutup">Hitung dulu cicilanmu, baru putuskan.</h2>
          <Link className="button primary" href="/apply">
            Cek apakah usahamu bisa
          </Link>
        </div>
      </section>

      <footer className="footer-landing">
        <div className="wadah">
          <nav aria-label="Tautan bawah">
            <ul>
              <li>
                <a href="#faq">Bantuan</a>
              </li>
              <li>
                <a href="#risiko">Risiko</a>
              </li>
            </ul>
          </nav>
          <p>Lokartha adalah pinjaman usaha kecil dengan cicilan mingguan.</p>
        </div>
      </footer>
    </main>
  );
}
