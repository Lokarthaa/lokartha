import { cookies } from "next/headers";
import Link from "next/link";
import { redirect } from "next/navigation";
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
import { penerjemah, type Teks } from "@/lib/bahasa";
import { bahasaServer, teksServer } from "@/lib/bahasa-server";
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
import { bacaPeran, KUKI_PERAN, RUMAH } from "@/lib/peran-rumah";
import { persen } from "@/lib/tanya";

export async function generateMetadata() {
  const t = await teksServer();
  return {
    title: t(
      "Lokartha: pinjaman usaha kecil, cicilan mingguan",
      "Lokartha: small business loans, paid back weekly",
    ),
    description: t(
      "Pinjam untuk usahamu dan cicil tiap minggu. Hitung sendiri cicilanmu, risiko dan biayanya ditulis jujur.",
      "Borrow for your business and pay back every week. Work out your payments yourself; the risks and costs are written plainly.",
    ),
  };
}

/** The phone in the hero shows this loan, worked out by the system's own math. */
const CONTOH = heroQuote(3_000_000, 8, new Date().toISOString().slice(0, 10));

const SYARAT: Teks[] = [
  {
    id: `QRIS dipakai minimal ${QRIS_MONTHS} bulan`,
    en: `QRIS used for at least ${QRIS_MONTHS} months`,
  },
  { id: "Rekening usaha terpisah", en: "A separate business account" },
  { id: "Lolos cek identitas", en: "Pass the ID check" },
];

const RISIKO: Array<[Teks, Teks]> = [
  [
    { id: "Biaya pinjam", en: "Borrowing cost" },
    {
      id: "Tampil di hitungan, sesuai jumlah dan lama",
      en: "Shown in the calculator, by amount and term",
    },
  ],
  [
    { id: "Denda telat", en: "Late fee" },
    {
      id: `${formatBps(LATE_FEE.perDayBps)} per hari, maks ${persen(LATE_FEE.capBps)} pinjaman`,
      en: `${formatBps(LATE_FEE.perDayBps)} a day, at most ${persen(LATE_FEE.capBps)} of the loan`,
    },
  ],
  [
    { id: "Kalau telat", en: "If you pay late" },
    { id: "Pengajuan berikutnya ditunda", en: "Your next application waits" },
  ],
  [
    { id: `Lewat ${DEFAULT_DAYS} hari`, en: `After ${DEFAULT_DAYS} days` },
    { id: "Pinjaman ditandai macet", en: "The loan is marked as defaulted" },
  ],
  [
    { id: "Bagi pendana", en: "For lenders" },
    { id: "Uang bisa berkurang", en: "You can lose money" },
  ],
];

const TANYA: Array<[Teks, Teks]> = [
  [
    { id: "Lokartha itu apa?", en: "What is Lokartha?" },
    {
      id: "Tempat usaha kecil meminjam dengan cicilan mingguan, dan pendana ikut mendanai sebagian pinjamannya.",
      en: "A place where small businesses borrow with weekly payments, and lenders each fund part of a loan.",
    },
  ],
  [
    {
      id: "Kenapa rekening usaha dihubungkan?",
      en: "Why connect a business account?",
    },
    {
      id: "Mutasi dipakai untuk menghitung berapa yang bisa kamu pinjam. Kata sandimu tidak dibaca dan kamu bisa memutus kapan saja.",
      en: "Your statement is used to work out how much you can borrow. Your password is never read, and you can disconnect any time.",
    },
  ],
  [
    {
      id: "Bagaimana cara bayar cicilan?",
      en: "How do I make payments?",
    },
    {
      id: "Lewat halaman bayar, tiap minggu. Pengingat Telegram tersedia kalau kamu mau.",
      en: "On the payment page, every week. Telegram reminders are there if you want them.",
    },
  ],
  [
    { id: "Apakah pendana bisa rugi?", en: "Can lenders lose money?" },
    {
      id: "Bisa. Tidak ada agunan dan belum ada dana cadangan.",
      en: "Yes. There's no collateral and no reserve fund yet.",
    },
  ],
];

const FITUR = [
  {
    href: "#hitung",
    latar: "var(--langit-muda)",
    awan: { right: -40, top: 10 },
    gambar: "/d/ilus-warung.svg",
    judul: { id: "Pinjaman kebutuhan usaha", en: "Working capital loans" },
    isi: {
      id: "Beli stok atau tambah modal. Batasnya dihitung dari mutasi rekening usaha dan QRIS.",
      en: "Buy stock or add capital. The limit is worked out from your business account and QRIS history.",
    },
    aksi: { id: "Hitung cicilannya", en: "Work out the payments" },
  },
  {
    href: "/mulai",
    latar: "var(--daisy-muda)",
    awan: { left: -40, top: 14 },
    gambar: "/d/ilus-faktur.svg",
    judul: { id: "Dari tagihan pembeli", en: "From a buyer's invoice" },
    isi: {
      id: "Fakturmu belum dibayar? Dapat dananya dulu, pembeli yang melunasi saat jatuh tempo.",
      en: "Invoice not paid yet? Get the money now; the buyer pays it off when it's due.",
    },
    aksi: { id: "Ajukan dari faktur", en: "Apply with an invoice" },
  },
  {
    href: "#pendana",
    latar: "linear-gradient(160deg,#EEE8FC,#FCE6F2)",
    awan: { right: -30, top: 6 },
    gambar: "/d/ilus-patungan.svg",
    judul: { id: "Danai bersama-sama", en: "Fund together" },
    isi: {
      id: `Pendana ikut mendanai sebagian, mulai ${formatRupiah(MIN_CONTRIBUTION)}. Uang kembali tiap cicilan masuk.`,
      en: `Each lender funds a part, from ${formatRupiah(MIN_CONTRIBUTION)}. Money comes back with every payment.`,
    },
    aksi: { id: "Lihat cara mendanai", en: "See how funding works" },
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

export default async function Home() {
  // Signed in on this browser before: straight to their own home.
  const peran = bacaPeran((await cookies()).get(KUKI_PERAN)?.value);
  if (peran) redirect(RUMAH[peran]);
  const bahasa = await bahasaServer();
  const t = penerjemah(bahasa);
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
              {t(
                "Pinjaman usaha kecil · cicilan mingguan",
                "Small business loans · weekly payments",
              )}
            </span>
            <span className="lp-chip-pendek">
              {t("Pinjaman usaha kecil", "Small business loans")}
            </span>
          </span>
          <h1 id="judul" className="j j1">
            {t(
              "Modal usaha, dicicil tiap minggu.",
              "Working capital, paid back weekly.",
            )}
          </h1>
          <p className="lp-lead">
            {t(
              "Dihitung dari penjualanmu sendiri. Semua dalam Rupiah, semua kelihatan sebelum kamu setuju.",
              "Worked out from your own sales. All in Rupiah, all shown before you agree.",
            )}
          </p>
          <div className="lp-tombol">
            <a className="btn btn-krem lp-tombol-utama" href="#hitung">
              {t("Hitung pinjamanku", "Work out my loan")}
              {panah}
            </a>
            <a className="btn btn-kaca" href="#pendana">
              {t("Aku mau mendanai", "I want to fund")}
            </a>
          </div>
        </div>

        {CONTOH && berikut ? (
          <HeroHp
            cicilan={formatRupiah(CONTOH.weekly)}
            tanggal={formatHari(berikut.dueDate, bahasa)}
            sisa={formatRupiah(sisa)}
          >
            <div className="melayang kartu lp-apung lp-apung-1">
              <span className="lp-apung-centang">
                <Ikon nama="centang" />
              </span>
              <div>
                <b className="lp-k">{t("Cicilan 3 lunas", "Payment 3 paid")}</b>
                <p className="kk redup lp-lebar">
                  {t("Dibayar tepat waktu", "Paid on time")}
                </p>
              </div>
            </div>
            <div className="melayang lp-apung lp-apung-2 lp-lebar">
              <p className="kk">{t("Kalau telat 3 hari", "If 3 days late")}</p>
              <p className="n">+{formatRupiah(CONTOH.feePerDay * 3)}</p>
              <p className="kk">
                {t("denda, maks", "late fee, at most")}{" "}
                {persen(LATE_FEE.capBps)}
              </p>
            </div>
            <div className="melayang kartu lp-apung lp-apung-3 lp-lebar">
              <p className="kk redup">{t("Porsimu", "Your share")}</p>
              <p className="n">{formatRupiah(500_000)}</p>
              <div className="prog">
                <i style={{ width: "60%" }} />
              </div>
              <p className="kk redup">
                {t("Terkumpul 60% · sisa 3 hari", "60% raised · 3 days left")}
              </p>
            </div>
            <div className="melayang lp-apung lp-apung-4">
              <p className="b">
                {t("Faktur dikonfirmasi pembeli", "Invoice confirmed by buyer")}
              </p>
              <p className="kk lp-lebar">
                INV-0412 · {formatRupiah(5_000_000)}
              </p>
            </div>
          </HeroHp>
        ) : null}
      </section>
      <p className="kk redup lp-catatan">
        {t(
          "Tampilan di atas contoh. Angka sebenarnya dihitung dari data usahamu.",
          "The screens above are examples. Real numbers are worked out from your business data.",
        )}
      </p>

      <section
        id="fitur"
        className="wrap lp-fitur"
        aria-labelledby="judul-fitur"
      >
        <div className="lp-fitur-judul">
          <span className="chip c-l">
            {t("Yang bisa kamu lakukan", "What you can do")}
          </span>
          <h2 id="judul-fitur" className="j j2">
            {t(
              "Satu tempat untuk usaha kecil dan pendananya.",
              "One place for small businesses and their lenders.",
            )}
          </h2>
        </div>
        <div className="lp-fitur-daftar">
          {FITUR.map((f) => (
            <a key={f.judul.id} href={f.href} className="kartu fitur">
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
                <b className="j j4">{t(f.judul)}</b>
                <span className="redup">{t(f.isi)}</span>
                <span className="b fitur-aksi">
                  {t(f.aksi)} <Ikon nama="kanan" />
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
            <span className="chip c-p">
              {t(
                "Cara Lokartha menyimpan cicilanmu",
                "How Lokartha keeps your payments",
              )}
            </span>
            <h2 id="judul-map" className="j j2">
              {t(
                "Satu pinjaman, satu map. Satu cicilan, satu sekat.",
                "One loan, one folder. One payment, one pocket.",
              )}
            </h2>
            <p className="redup lp-map-lead">
              {t(
                "Seperti map amplop di meja kasir. Tiap kali kamu bayar, slip masuk ke sekatnya dan tabnya jadi hijau. Coba sendiri.",
                "Like an envelope folder at the till. Each time you pay, a slip goes into its pocket and the tab turns green. Try it.",
              )}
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
            <span className="chip c-p">
              {t("Tanpa daftar dulu", "No sign-up needed")}
            </span>
            <h2 id="judul-hitung" className="j j2">
              {t("Hitung dulu, baru putuskan.", "Do the maths, then decide.")}
            </h2>
            <p className="redup lp-hitung-lead">
              {t(
                "Ketik jumlahnya dan pilih lama cicilan. Tanggal bayar, total, dan denda langsung tampil.",
                "Type the amount and pick a term. Payment dates, the total, and late fees show up straight away.",
              )}
            </p>
            <div className="kartu p lp-hitung-fakta">
              <div className="bar">
                <span>{t("Pinjaman", "Loan")}</span>
                <span>
                  {formatRupiah(AMOUNT.min)} – {formatRupiah(AMOUNT.max)}
                </span>
              </div>
              <div className="bar">
                <span>{t("Cicilan", "Payments")}</span>
                <span>
                  {WEEKS.min}–{WEEKS.max} {t("minggu", "weeks")}
                </span>
              </div>
              <div className="bar">
                <span>{t("Bayar lewat", "Pay with")}</span>
                <span>
                  {t("QRIS atau virtual account", "QRIS or virtual account")}
                </span>
              </div>
            </div>
          </div>
          <Hitung />
        </div>
      </section>

      <section
        id="aturan"
        className="wrap lp-aturan"
        aria-labelledby="judul-aturan"
      >
        <div className="lp-aturan-atas">
          <h2 id="judul-aturan" className="j j2">
            {t(
              "Aturannya jelas dari awal.",
              "The rules are clear from the start.",
            )}
          </h2>
          <p className="redup">
            {t(
              "Angka-angka ini berlaku untuk semua pinjaman, tertulis sebelum kamu setuju.",
              "These numbers apply to every loan, written down before you agree.",
            )}
          </p>
        </div>
        <div className="lp-tile-daftar">
          <div className="tile lp-tile-biru">
            <img className="awan lp-tile-awan-a" src="/d/awan-2.svg" alt="" />
            <p className="b lp-tile-label">{t("Lama cicilan", "Loan term")}</p>
            <div className="lp-tile-isi">
              <p className="n">
                {WEEKS.min}–{WEEKS.max}
              </p>
              <p>
                {t("minggu, bayar tiap minggu.", "weeks, paid every week.")}
              </p>
            </div>
          </div>
          <div className="tile lp-tile-krem">
            <p className="b redup">
              {t("Mulai mendanai dari", "Start funding from")}
            </p>
            <div>
              <p className="n">
                Rp{MIN_CONTRIBUTION / 1000}
                {t("rb", "k")}
              </p>
              <p className="redup">
                {t(
                  "Satu pinjaman didanai beberapa pendana bersama.",
                  "Each loan is funded by several lenders together.",
                )}
              </p>
            </div>
          </div>
          <div className="tile senja langit lp-tile-senja">
            <img className="awan lp-tile-awan-b" src="/d/awan-3.svg" alt="" />
            <p className="b lp-tile-label">
              {t("Waktu mengumpulkan dana", "Time to raise funds")}
            </p>
            <div className="lp-tile-isi">
              <p className="n">
                {FUNDING_DAYS} {t("hari", "days")}
              </p>
              <p>
                {t(
                  "Tidak penuh? Uang pendana kembali otomatis.",
                  "Not filled? Lenders get their money back automatically.",
                )}
              </p>
            </div>
          </div>
          <div className="tile lp-tile-gelap">
            <p className="b lp-tile-label">{t("Denda telat", "Late fee")}</p>
            <div>
              <p className="n">{formatBps(LATE_FEE.perDayBps)}</p>
              <p>
                {t(
                  `per hari, maksimal ${persen(LATE_FEE.capBps)} dari pinjaman.`,
                  `a day, at most ${persen(LATE_FEE.capBps)} of the loan.`,
                )}
              </p>
            </div>
          </div>
        </div>
        <div className="lp-siapa">
          <div className="lp-siapa-teks">
            <h3 className="j j3">
              {t("Siapa yang bisa mengajukan?", "Who can apply?")}
            </h3>
            <p>
              {t(
                "Kalau belum memenuhi, kami beri tahu apa yang kurang.",
                "If you don't qualify yet, we tell you what's missing.",
              )}
            </p>
          </div>
          <ol className="lp-siapa-daftar">
            {SYARAT.map((item, i) => (
              <li key={item.id} className="kartu">
                <span className="bul" aria-hidden="true">
                  {i + 1}
                </span>
                {t(item)}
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
              <span className="chip c-d">
                {t("Untuk pendana", "For lenders")}
              </span>
              <h2 id="judul-pendana" className="j j2">
                {t(
                  "Danai usaha kecil, sebagian-sebagian.",
                  "Fund small businesses, a part at a time.",
                )}
              </h2>
              <p className="lp-pendana-lead">
                {t(
                  "Kamu mendanai bersama pendana lain. Uang kembali ke saldo setiap cicilan masuk.",
                  "You fund alongside other lenders. Money comes back to your balance with every payment.",
                )}
              </p>
              <div>
                <Link className="btn btn-pink lp-tombol-utama" href="/lend">
                  {t("Daftar sebagai pendana", "Sign up as a lender")}
                  <span className="panah p" aria-hidden="true">
                    <Ikon nama="serong" />
                  </span>
                </Link>
              </div>
            </div>
            <p className="catatan-risiko lp-risiko">
              <Ikon nama="awas" />
              <span>
                {t(
                  "Uangmu bisa berkurang. Tidak ada agunan dan belum ada dana cadangan. Kalau pinjaman macet, kerugian dibagi sesuai porsimu.",
                  "You can lose money. There's no collateral and no reserve fund yet. If a loan defaults, the loss is shared by your portion.",
                )}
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
              {t("Mulai", "From")} {formatRupiah(MIN_CONTRIBUTION)}
            </div>
            <div className="melayang lp-gelembung lp-gelembung-2">
              <span className="lp-meja-saja">
                {t(
                  `Dana ${FUNDING_DAYS} hari, semua atau tidak sama sekali`,
                  `${FUNDING_DAYS}-day funding, all or nothing`,
                )}
              </span>
              <span className="lp-hp-saja">
                {t(
                  `Kumpul ${FUNDING_DAYS} hari`,
                  `${FUNDING_DAYS}-day funding`,
                )}
              </span>
            </div>
            <div className="melayang lp-gelembung lp-gelembung-3">
              {t("Uang kembali tiap cicilan", "Money back with every payment")}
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
            {t("Risiko dan biaya", "Risks and costs")}
          </h2>
          <div className="kartu lp-risiko-kartu">
            {RISIKO.map(([judul, isi]) => (
              <div key={judul.id} className="bar">
                <span>{t(judul)}</span>
                <span>{t(isi)}</span>
              </div>
            ))}
          </div>
        </div>
        <div>
          <h2 className="j j2 lp-faq-judul">
            {t("Pertanyaan umum", "Common questions")}
          </h2>
          {TANYA.map(([tanya, jawab], i) => (
            <details key={tanya.id} className="tanya-j" open={i === 0}>
              <summary>{t(tanya)}</summary>
              <p>{t(jawab)}</p>
            </details>
          ))}
          <p className="lp-faq-lagi">
            <Link className="fl" href="/bantuan">
              {t("Pertanyaan lain di Bantuan", "More questions in Help")}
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
          <h2 className="j j2">
            {t(
              "Cek dulu berapa yang bisa kamu pinjam.",
              "See how much you can borrow first.",
            )}
          </h2>
          <Link className="btn btn-krem lp-tombol-utama" href="/mulai">
            {t("Cek apakah usahamu bisa", "Check if your business qualifies")}
            {panah}
          </Link>
        </div>
      </section>
      <footer className="wrap lp-kaki">
        {logo}
        <nav aria-label={t("Tautan bawah", "Footer links")}>
          <Link className="fl" href="/bantuan">
            {t("Bantuan", "Help")}
          </Link>
          <Link className="fl" href="/bantuan">
            {t("Syarat", "Terms")}
          </Link>
          <Link className="fl" href="/bantuan">
            {t("Privasi", "Privacy")}
          </Link>
          <a className="fl" href="#risiko">
            {t("Risiko", "Risks")}
          </a>
          <Link className="fl" href="/transparansi">
            {t("Transparansi", "Transparency")}
          </Link>
        </nav>
      </footer>
    </main>
  );
}
