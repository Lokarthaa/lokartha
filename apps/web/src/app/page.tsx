import {
  LATE_FEE_CAP_BPS,
  LATE_FEE_PER_DAY_BPS,
  PLATFORM_FEE_BPS,
} from "@lokartha/shared";
import Link from "next/link";
import { HeroPinjam } from "@/components/home/hero";
import { MapSekat } from "@/components/ui/map";
import { AMOUNT, RATES, WEEKS } from "@/lib/direct";
import { formatBps, formatRupiah } from "@/lib/loan";

const percent = (bps: number): string => formatBps(bps).replace(",0%", "%");

const steps = [
  {
    title: "Usaha mengajukan",
    body: "Pilih jumlah dan lama cicilan. Cicilan per minggunya langsung kelihatan.",
  },
  {
    title: "Pemasukan dicek",
    body: "Hubungkan rekening bank. Pemasukan 6 bulan terakhir dicek (syarat: QRIS minimal 6 bulan). Hasilnya menentukan biaya pinjam dan pinjaman maksimal.",
  },
  {
    title: "Pendana memilih",
    body: "Siapa pun bisa jadi pendana: pilih usaha yang mau didanai, lalu danai sebagian atau seluruhnya.",
  },
  {
    title: "Dicicil tiap minggu",
    body: "Usaha membayar cicilan, pendana melihat uangnya kembali sampai lunas.",
  },
];

const questions = [
  [
    "Apa syarat mengajukan?",
    "Usahamu sudah menerima pembayaran QRIS minimal 6 bulan, dan identitasmu dicek.",
  ],
  ["Perlu jaminan?", "Tidak perlu jaminan."],
  [
    "Kapan uangnya cair?",
    "Begitu pengajuanmu terisi penuh oleh pendana, uangnya langsung masuk ke saldo kamu.",
  ],
  [
    "Apa kata sandi bank saya terlihat?",
    "Tidak. Kata sandi bankmu tidak kami lihat atau simpan.",
  ],
];

export default function Home() {
  return (
    <main className="home">
      <header className="hero">
        <HeroPinjam />
      </header>

      <section aria-labelledby="products">
        <h2 id="products">Dua cara dapat dana</h2>
        <div className="choices">
          <MapSekat skema="kunyit" nama="Pinjaman">
            <p>
              Untuk menambah stok atau biaya usaha. Dicicil tiap minggu selama{" "}
              {WEEKS.min}–{WEEKS.max} minggu, dari {formatRupiah(AMOUNT.min)}{" "}
              sampai {formatRupiah(AMOUNT.max)}.
            </p>
          </MapSekat>
          <MapSekat skema="teal" nama="Tagihan">
            <p>
              Untuk usaha yang punya tagihan tempo dari pembeli. Tagihan
              dibuktikan dulu, lalu dicairkan sebagian dan dibayar sekali saat
              jatuh tempo.
            </p>
          </MapSekat>
        </div>
      </section>

      <section aria-labelledby="pendana">
        <h2 id="pendana">Untuk pendana</h2>
        <p>
          Pendana memilih usaha yang mau didanai, lalu menerima cicilannya
          kembali. Ada risiko: baca bagian di bawah sebelum mendanai.
        </p>
        <p className="pendana-tautan">
          <Link href="/lend">Lihat pengajuan yang bisa didanai</Link>
        </p>
      </section>

      <section aria-labelledby="how">
        <h2 id="how">Cara kerja</h2>
        <ol className="process">
          {steps.map((step) => (
            <li key={step.title}>
              <h3>{step.title}</h3>
              <p>{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="risk">
        <h2 id="risk">Risiko dan biaya</h2>
        <h3>Kalau kamu meminjam</h3>
        <ul className="risiko-daftar">
          <li>
            Biaya pinjam {percent(RATES.best)} sampai {percent(RATES.worst)} per
            tahun, tergantung hasil cek usahamu. Totalnya dalam rupiah tampil
            sebelum kamu setuju.
          </li>
          <li>
            Telat bayar kena denda {percent(LATE_FEE_PER_DAY_BPS)} per hari dari
            jumlah yang telat, paling banyak {percent(LATE_FEE_CAP_BPS)} dari
            pinjaman.
          </li>
          <li>
            Lewat 90 hari, pinjaman tercatat gagal bayar dan pengajuan baru
            tidak diterima sampai sisanya lunas.
          </li>
        </ul>
        <h3>Kalau kamu mendanai</h3>
        <ul className="risiko-daftar">
          <li>
            Tidak ada jaminan dan tidak ada dana cadangan untuk menutup rugi.
            Pendana bisa rugi sebagian atau seluruhnya.
          </li>
          <li>
            Dari bunga peminjam, platform mengambil {percent(PLATFORM_FEE_BPS)}{" "}
            per tahun. Bunga yang tertulis bukan janji.
          </li>
          <li>
            Kalau pengajuan belum terisi penuh dalam 7 hari, dana pendana
            dikembalikan.
          </li>
        </ul>
      </section>

      <section aria-labelledby="faq" className="faq">
        <h2 id="faq">Pertanyaan umum</h2>
        {questions.map(([question, answer]) => (
          <details key={question}>
            <summary>{question}</summary>
            <p>{answer}</p>
          </details>
        ))}
      </section>

      <footer>
        <p>
          Dana disalurkan lewat rekening bank atas nama usaha. Baca syarat dan
          ketentuan sebelum mengajukan.
        </p>
      </footer>
    </main>
  );
}
