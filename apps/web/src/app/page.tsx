import Link from "next/link";
import { Ikon } from "@/components/d/ikon";
import { LogoTanda } from "@/components/d/logo";
import { Amplop } from "@/components/home/amplop";
import { CaraKerja } from "@/components/home/cara-kerja";
import { HeroHp } from "@/components/home/hero-hp";
import { Hitung } from "@/components/home/hitung";
import { LandingAtas } from "@/components/home/landing-atas";
import { LangsungMasuk } from "@/components/home/langsung-masuk";
import { Muncul } from "@/components/home/muncul";
import { Taman } from "@/components/home/taman";
import {
  AMOUNT,
  DEFAULT_DAYS,
  FUNDING_DAYS,
  heroQuote,
  LATE_FEE,
  MIN_CONTRIBUTION,
  QRIS_MONTHS,
  WEEKS,
} from "@/lib/landing";
import { formatBps, formatHari, formatRupiah } from "@/lib/loan";
import { persen } from "@/lib/tanya";

export const metadata = {
  title: "Lokartha: pinjaman usaha kecil, cicilan mingguan",
  description:
    "Pinjam untuk usahamu dan cicil tiap minggu. Hitung sendiri cicilanmu, risiko dan biayanya ditulis jujur.",
};

/** The phone in the hero shows this loan, worked out by the system's own math. */
const CONTOH = heroQuote(3_000_000, 8, new Date().toISOString().slice(0, 10));

const SYARAT = [
  `QRIS dipakai minimal ${QRIS_MONTHS} bulan`,
  "Rekening usaha terpisah",
  "Lolos cek identitas",
];

const RISIKO: Array<[string, string]> = [
  ["Biaya pinjam", "Tampil di hitungan, sesuai jumlah dan lama"],
  [
    "Denda telat",
    `${formatBps(LATE_FEE.perDayBps)} per hari, maks ${persen(LATE_FEE.capBps)} pinjaman`,
  ],
  ["Kalau telat", "Pengajuan berikutnya ditunda"],
  [`Lewat ${DEFAULT_DAYS} hari`, "Pinjaman ditandai macet"],
  ["Bagi pendana", "Uang bisa berkurang"],
];

const TANYA: Array<[string, string]> = [
  [
    "Lokartha itu apa?",
    "Tempat usaha kecil meminjam dengan cicilan mingguan, dan pendana ikut mendanai sebagian pinjamannya.",
  ],
  [
    "Kenapa rekening usaha dihubungkan?",
    "Mutasi dipakai untuk menghitung berapa yang bisa kamu pinjam. Kata sandimu tidak dibaca dan kamu bisa memutus kapan saja.",
  ],
  [
    "Bagaimana cara bayar cicilan?",
    "Lewat halaman bayar, tiap minggu. Pengingat Telegram tersedia kalau kamu mau.",
  ],
  [
    "Apakah pendana bisa rugi?",
    "Bisa. Tidak ada agunan dan belum ada dana cadangan.",
  ],
];

const FITUR = [
  {
    href: "#hitung",
    latar: "var(--langit-muda)",
    awan: { right: -40, top: 10 },
    gambar: "/d/ilus-warung.svg",
    judul: "Pinjaman kebutuhan usaha",
    isi: "Beli stok atau tambah modal. Batasnya dihitung dari mutasi rekening usaha dan QRIS.",
    aksi: "Hitung cicilannya",
  },
  {
    href: "/mulai",
    latar: "var(--daisy-muda)",
    awan: { left: -40, top: 14 },
    gambar: "/d/ilus-faktur.svg",
    judul: "Dari tagihan pembeli",
    isi: "Fakturmu belum dibayar? Dapat dananya dulu, pembeli yang melunasi saat jatuh tempo.",
    aksi: "Ajukan dari faktur",
  },
  {
    href: "#pendana",
    latar: "linear-gradient(160deg,#EEE8FC,#FCE6F2)",
    awan: { right: -30, top: 6 },
    gambar: "/d/ilus-patungan.svg",
    judul: "Danai bersama-sama",
    isi: `Pendana ikut mendanai sebagian, mulai ${formatRupiah(MIN_CONTRIBUTION)}. Uang kembali tiap cicilan masuk.`,
    aksi: "Lihat cara mendanai",
  },
];

const panah = (
  <span className="panah" aria-hidden="true">
    <Ikon nama="serong" />
  </span>
);

const logo = (
  <span className="logo">
    <span className="logo-kotak">
      <LogoTanda />
    </span>
    Lokartha
  </span>
);

export default function Home() {
  const berikut = CONTOH?.rows[3] ?? CONTOH?.rows[0];
  const sisa = CONTOH
    ? CONTOH.rows.slice(3).reduce((n, r) => n + r.principal + r.interest, 0)
    : 0;
  return (
    <main id="isi" className="landing halaman lp">
      <LangsungMasuk />
      <Muncul />
      <section id="atas" className="langit lp-langit" aria-labelledby="judul">
        <img className="awan lp-awan-1" src="/d/awan-1.svg" alt="" />
        <img className="awan pelan lp-awan-2" src="/d/awan-2.svg" alt="" />
        <img className="awan lp-awan-3" src="/d/awan-3.svg" alt="" />
        <div className="pesawat lp-pesawat-1">
          <img src="/d/pesawat.svg" alt="" />
        </div>
        <div className="pesawat lp-pesawat-2">
          <img src="/d/pesawat.svg" alt="" />
        </div>
        <Taman />
        <img className="ilus lp-warung" src="/d/ilus-warung.svg" alt="" />

        <div className="wrap lp-kepala">
          <LandingAtas />
        </div>

        <div className="wrap lp-hero">
          <span className="chip c-kaca lp-chip">
            <span className="dot" aria-hidden="true" />
            <span className="lp-chip-panjang">
              Pinjaman usaha kecil · cicilan mingguan
            </span>
            <span className="lp-chip-pendek">Pinjaman usaha kecil</span>
          </span>
          <h1 id="judul" className="j j1">
            Modal usaha, dicicil tiap minggu.
          </h1>
          <p className="lp-lead">
            Dihitung dari penjualanmu sendiri. Semua dalam Rupiah, semua
            kelihatan sebelum kamu setuju.
          </p>
          <div className="lp-tombol">
            <a className="btn btn-krem lp-tombol-utama" href="#hitung">
              Hitung pinjamanku
              {panah}
            </a>
            <a className="btn btn-kaca" href="#pendana">
              Aku mau mendanai
            </a>
          </div>
        </div>

        {CONTOH && berikut ? (
          <HeroHp
            cicilan={formatRupiah(CONTOH.weekly)}
            tanggal={formatHari(berikut.dueDate)}
            sisa={formatRupiah(sisa)}
          >
            <div className="melayang kartu lp-apung lp-apung-1">
              <span className="lp-apung-centang">
                <Ikon nama="centang" />
              </span>
              <div>
                <b className="lp-k">Cicilan 3 lunas</b>
                <p className="kk redup lp-lebar">Dibayar tepat waktu</p>
              </div>
            </div>
            <div className="melayang lp-apung lp-apung-2 lp-lebar">
              <p className="kk">Kalau telat 3 hari</p>
              <p className="n">+{formatRupiah(CONTOH.feePerDay * 3)}</p>
              <p className="kk">denda, maks {persen(LATE_FEE.capBps)}</p>
            </div>
            <div className="melayang kartu lp-apung lp-apung-3 lp-lebar">
              <p className="kk redup">Porsimu</p>
              <p className="n">{formatRupiah(500_000)}</p>
              <div className="prog">
                <i style={{ width: "60%" }} />
              </div>
              <p className="kk redup">Terkumpul 60% · sisa 3 hari</p>
            </div>
            <div className="melayang lp-apung lp-apung-4">
              <p className="b">Faktur dikonfirmasi pembeli</p>
              <p className="kk lp-lebar">
                INV-0412 · {formatRupiah(5_000_000)}
              </p>
            </div>
          </HeroHp>
        ) : null}
      </section>
      <p className="kk redup lp-catatan">
        Tampilan di atas contoh. Angka sebenarnya dihitung dari data usahamu.
      </p>

      <section
        id="fitur"
        className="wrap lp-fitur"
        aria-labelledby="judul-fitur"
      >
        <div className="lp-fitur-judul">
          <span className="chip c-l">Yang bisa kamu lakukan</span>
          <h2 id="judul-fitur" className="j j2">
            Satu tempat untuk usaha kecil dan pendananya.
          </h2>
        </div>
        <div className="lp-fitur-daftar">
          {FITUR.map((f) => (
            <a key={f.judul} href={f.href} className="kartu fitur">
              <span className="fitur-gambar" style={{ background: f.latar }}>
                <img
                  src="/d/awan-3.svg"
                  alt=""
                  className="fitur-awan"
                  style={f.awan}
                />
                <img className="ilus fitur-ilus" src={f.gambar} alt="" />
              </span>
              <span className="fitur-teks">
                <b className="j j4">{f.judul}</b>
                <span className="redup">{f.isi}</span>
                <span className="b fitur-aksi">
                  {f.aksi} <Ikon nama="kanan" />
                </span>
              </span>
            </a>
          ))}
        </div>
      </section>

      <section
        id="map"
        className="wrap lp-map-bagian"
        aria-labelledby="judul-map"
      >
        <div className="berbutir lp-map-panel">
          <img className="awan pelan lp-map-awan" src="/d/awan-2.svg" alt="" />
          <Amplop>
            <span className="chip c-p">Cara Lokartha menyimpan cicilanmu</span>
            <h2 id="judul-map" className="j j2">
              Satu pinjaman, satu map. Satu cicilan, satu sekat.
            </h2>
            <p className="redup lp-map-lead">
              Seperti map amplop di meja kasir. Tiap kali kamu bayar, slip masuk
              ke sekatnya dan tabnya jadi hijau. Coba sendiri.
            </p>
          </Amplop>
        </div>
      </section>

      <section
        id="hitung"
        className="lp-hitung-bagian"
        aria-labelledby="judul-hitung"
      >
        <div className="wrap lp-hitung-wrap">
          <div className="lp-hitung-kiri">
            <span className="chip c-p">Tanpa daftar dulu</span>
            <h2 id="judul-hitung" className="j j2">
              Hitung dulu, baru putuskan.
            </h2>
            <p className="redup lp-hitung-lead">
              Ketik jumlahnya dan pilih lama cicilan. Tanggal bayar, total, dan
              denda langsung tampil.
            </p>
            <div className="kartu p lp-hitung-fakta">
              <div className="bar">
                <span>Pinjaman</span>
                <span>
                  {formatRupiah(AMOUNT.min)} – {formatRupiah(AMOUNT.max)}
                </span>
              </div>
              <div className="bar">
                <span>Cicilan</span>
                <span>
                  {WEEKS.min}–{WEEKS.max} minggu
                </span>
              </div>
              <div className="bar">
                <span>Bayar lewat</span>
                <span>QRIS atau virtual account</span>
              </div>
            </div>
          </div>
          <Hitung />
        </div>
      </section>

      <section className="wrap lp-aturan" aria-labelledby="judul-aturan">
        <div className="lp-aturan-atas">
          <h2 id="judul-aturan" className="j j2">
            Aturannya jelas dari awal.
          </h2>
          <p className="redup">
            Angka-angka ini berlaku untuk semua pinjaman, tertulis sebelum kamu
            setuju.
          </p>
        </div>
        <div className="lp-tile-daftar">
          <div className="tile lp-tile-biru">
            <img className="awan lp-tile-awan-a" src="/d/awan-2.svg" alt="" />
            <p className="b lp-tile-label">Lama cicilan</p>
            <div className="lp-tile-isi">
              <p className="n">
                {WEEKS.min}–{WEEKS.max}
              </p>
              <p>minggu, bayar tiap minggu.</p>
            </div>
          </div>
          <div className="tile lp-tile-krem">
            <p className="b redup">Mulai mendanai dari</p>
            <div>
              <p className="n">Rp{MIN_CONTRIBUTION / 1000}rb</p>
              <p className="redup">
                Satu pinjaman didanai beberapa pendana bersama.
              </p>
            </div>
          </div>
          <div className="tile senja langit lp-tile-senja">
            <img className="awan lp-tile-awan-b" src="/d/awan-3.svg" alt="" />
            <p className="b lp-tile-label">Waktu mengumpulkan dana</p>
            <div className="lp-tile-isi">
              <p className="n">{FUNDING_DAYS} hari</p>
              <p>Tidak penuh? Uang pendana kembali otomatis.</p>
            </div>
          </div>
          <div className="tile lp-tile-gelap">
            <p className="b lp-tile-label">Denda telat</p>
            <div>
              <p className="n">{formatBps(LATE_FEE.perDayBps)}</p>
              <p>per hari, maksimal {persen(LATE_FEE.capBps)} dari pinjaman.</p>
            </div>
          </div>
        </div>
        <div className="lp-siapa">
          <div className="lp-siapa-teks">
            <h3 className="j j3">Siapa yang bisa mengajukan?</h3>
            <p>Kalau belum memenuhi, kami beri tahu apa yang kurang.</p>
          </div>
          <ol className="lp-siapa-daftar">
            {SYARAT.map((item, i) => (
              <li key={item} className="kartu">
                <span className="bul" aria-hidden="true">
                  {i + 1}
                </span>
                {item}
              </li>
            ))}
          </ol>
        </div>
      </section>

      <section id="cara" className="wrap lp-cara" aria-labelledby="judul-cara">
        <CaraKerja />
      </section>

      <section
        id="pendana"
        className="wrap lp-pendana"
        aria-labelledby="judul-pendana"
      >
        <div className="langit senja lp-pendana-panel">
          <img className="awan lp-pendana-awan-1" src="/d/awan-1.svg" alt="" />
          <img
            className="awan pelan lp-pendana-awan-2"
            src="/d/awan-3.svg"
            alt=""
          />
          <div className="lp-pendana-kiri">
            <div className="kartu lp-pendana-kartu">
              <span className="chip c-d">Untuk pendana</span>
              <h2 id="judul-pendana" className="j j2">
                Danai usaha kecil, sebagian-sebagian.
              </h2>
              <p className="lp-pendana-lead">
                Kamu mendanai bersama pendana lain. Uang kembali ke saldo setiap
                cicilan masuk.
              </p>
              <div>
                <Link className="btn btn-pink lp-tombol-utama" href="/lend">
                  Daftar sebagai pendana
                  <span className="panah p" aria-hidden="true">
                    <Ikon nama="serong" />
                  </span>
                </Link>
              </div>
            </div>
            <p className="catatan-risiko lp-risiko">
              <Ikon nama="awas" />
              <span>
                Uangmu bisa berkurang. Tidak ada agunan dan belum ada dana
                cadangan. Kalau pinjaman macet, kerugian dibagi sesuai porsimu.
              </span>
            </p>
          </div>
          <div className="lp-pendana-kanan" aria-hidden="true">
            <div className="lp-koin">
              <div className="koin-tumpuk">
                {[0, 1, 2, 3, 4, 5].map((i) => (
                  <span
                    key={i}
                    className="koin"
                    style={{
                      bottom: i * 13,
                      animation: `koinJatuh .8s cubic-bezier(.3,1.35,.5,1) ${(i * 0.12).toFixed(2)}s both`,
                    }}
                  />
                ))}
              </div>
              <img className="ilus" src="/d/ilus-patungan.svg" alt="" />
            </div>
            <div className="melayang lp-gelembung lp-gelembung-1">
              Mulai {formatRupiah(MIN_CONTRIBUTION)}
            </div>
            <div className="melayang lp-gelembung lp-gelembung-2">
              <span className="lp-meja-saja">
                Dana {FUNDING_DAYS} hari, semua atau tidak sama sekali
              </span>
              <span className="lp-hp-saja">Kumpul {FUNDING_DAYS} hari</span>
            </div>
            <div className="melayang lp-gelembung lp-gelembung-3">
              Uang kembali tiap cicilan
            </div>
          </div>
        </div>
      </section>

      <section
        id="risiko"
        className="wrap lp-risiko-bagian"
        aria-labelledby="judul-risiko"
      >
        <div>
          <h2 id="judul-risiko" className="j j2">
            Risiko dan biaya
          </h2>
          <div className="kartu lp-risiko-kartu">
            {RISIKO.map(([judul, isi]) => (
              <div key={judul} className="bar">
                <span>{judul}</span>
                <span>{isi}</span>
              </div>
            ))}
          </div>
        </div>
        <div>
          <h2 className="j j2 lp-faq-judul">Pertanyaan umum</h2>
          {TANYA.map(([tanya, jawab], i) => (
            <details key={tanya} className="tanya-j" open={i === 0}>
              <summary>{tanya}</summary>
              <p>{jawab}</p>
            </details>
          ))}
          <p className="lp-faq-lagi">
            <Link className="fl" href="/bantuan">
              Pertanyaan lain di Bantuan
            </Link>
          </p>
        </div>
      </section>

      <section className="langit lp-penutup">
        <img className="awan lp-penutup-pink" src="/d/awan-pink.svg" alt="" />
        <img
          className="awan pelan lp-penutup-awan"
          src="/d/awan-1.svg"
          alt=""
        />
        <div className="pesawat lp-penutup-pesawat">
          <img src="/d/pesawat.svg" alt="" />
        </div>
        <div className="lp-penutup-isi">
          <h2 className="j j2">Cek dulu berapa yang bisa kamu pinjam.</h2>
          <Link className="btn btn-krem lp-tombol-utama" href="/mulai">
            Cek apakah usahamu bisa
            {panah}
          </Link>
        </div>
      </section>
      <footer className="wrap lp-kaki">
        {logo}
        <nav aria-label="Tautan bawah">
          <Link className="fl" href="/bantuan">
            Bantuan
          </Link>
          <Link className="fl" href="/bantuan">
            Syarat
          </Link>
          <Link className="fl" href="/bantuan">
            Privasi
          </Link>
          <a className="fl" href="#risiko">
            Risiko
          </a>
          <Link className="fl" href="/transparansi">
            Transparansi
          </Link>
        </nav>
      </footer>
    </main>
  );
}
