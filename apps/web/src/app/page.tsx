import Link from "next/link";
import { Ikon } from "@/components/d/ikon";
import { BouncyAccordion } from "@/components/hantui/bouncy-accordion";
import { Amplop } from "@/components/home/amplop";
import { CaraKerja } from "@/components/home/cara-kerja";
import { Hitung } from "@/components/home/hitung";
import { LandingAtas } from "@/components/home/landing-atas";
import { JENIS } from "@/components/ui/map";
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
import { PERTANYAAN, persen } from "@/lib/tanya";

export const metadata = {
  title: "Lokartha: pinjaman usaha kecil, cicilan mingguan",
  description:
    "Pinjam untuk usahamu dan cicil tiap minggu. Hitung sendiri cicilanmu, risiko dan biayanya ditulis jujur.",
};

/** The phone in the hero shows this loan, worked out by the system's own math. */
const CONTOH = heroQuote(3_000_000, 8, new Date().toISOString().slice(0, 10));

const SYARAT = [
  `Usahamu sudah memakai QRIS minimal ${QRIS_MONTHS} bulan.`,
  "Punya rekening usaha yang terpisah dari rekening pribadi.",
  "Lolos cek identitas.",
];

const RISIKO: Array<[string, string]> = [
  [
    "Denda telat",
    `${formatBps(LATE_FEE.perDayBps)} per hari dari cicilan yang telat, paling banyak ${persen(LATE_FEE.capBps)} dari pinjaman.`,
  ],
  ["Akibat telat", "Pengajuan berikutnya ditunda sampai lunas."],
  [`Lewat ${DEFAULT_DAYS} hari`, "Pinjaman ditandai macet."],
  [
    "Untuk pendana",
    "Uang bisa berkurang. Tidak ada agunan dan belum ada dana cadangan.",
  ],
  [
    "Tidak terisi penuh",
    `Kalau belum penuh dalam ${FUNDING_DAYS} hari, dana dikembalikan tanpa biaya.`,
  ],
];

const panah = (
  <span className="panah" aria-hidden="true">
    <Ikon nama="serong" />
  </span>
);

export default function Home() {
  return (
    <main id="isi" className="landing halaman">
      <section className="langit landing-langit" aria-labelledby="judul">
        <span className="deko-matahari" aria-hidden="true" />
        <img
          className="awan"
          src="/d/awan-1.svg"
          alt=""
          style={{ width: 420, left: -180, top: 560 }}
        />
        <img
          className="awan pelan"
          src="/d/awan-2.svg"
          alt=""
          style={{ width: 360, right: -120, top: 120, opacity: 0.95 }}
        />
        <img
          className="awan"
          src="/d/awan-pink.svg"
          alt=""
          style={{ width: 300, left: "38%", bottom: 260, opacity: 0.9 }}
        />
        <div className="pesawat" style={{ left: "8%", top: 120, width: 170 }}>
          <img src="/d/pesawat.svg" alt="" />
        </div>

        <div className="wrap landing-wrap">
          <LandingAtas />
          <div className="landing-hero">
            <div className="landing-hero-teks">
              <span className="chip c-kaca">
                <span className="dot" aria-hidden="true" />
                Pinjaman usaha kecil · cicilan mingguan
              </span>
              <h1 id="judul" className="j j1">
                Modal usaha, dicicil tiap minggu.
              </h1>
              <p className="landing-lead">
                Dihitung dari penjualanmu sendiri. Semua dalam Rupiah, semua
                kelihatan sebelum kamu setuju.
              </p>
              <div className="landing-tombol">
                <a className="btn btn-krem" href="#hitung">
                  Hitung pinjamanku
                  {panah}
                </a>
                <Link className="btn btn-kaca" href="/lend">
                  Aku mau mendanai
                </Link>
              </div>
            </div>

            {CONTOH ? (
              <div className="hp-contoh" aria-hidden="true">
                <div className="hp melayang">
                  <div className="hp-layar">
                    <div className="hp-langit langit">
                      <span className="hp-kecil">Cicilan berikutnya</span>
                      <b className="n">{formatRupiah(CONTOH.weekly)}</b>
                      <span className="hp-kecil">
                        {formatHari(
                          CONTOH.rows[3]?.dueDate ??
                            CONTOH.rows[0]?.dueDate ??
                            "",
                        )}
                      </span>
                    </div>
                    <div className="hp-isi">
                      <div className="seg8">
                        {CONTOH.rows.map((row) => (
                          <i
                            key={row.seq}
                            className={
                              row.seq <= 3 ? "l" : row.seq === 4 ? "n" : ""
                            }
                          />
                        ))}
                      </div>
                      {CONTOH.rows.slice(2, 6).map((row) => (
                        <div
                          key={row.seq}
                          className={
                            row.seq <= 3
                              ? "slot lunas"
                              : row.seq === 4
                                ? "slot ini"
                                : "slot"
                          }
                        >
                          <span className="bul">
                            {row.seq <= 3 ? <Ikon nama="centang" /> : row.seq}
                          </span>
                          <span className="t">
                            <b>Cicilan {row.seq}</b>
                            <span>{formatHari(row.dueDate)}</span>
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                </div>
                <div className="apung apung-1 kartu melayang">
                  <span className="ico r">
                    <Ikon nama="centang" />
                  </span>
                  <b>Cicilan 3 lunas</b>
                </div>
                <div className="apung apung-2 kartu melayang">
                  <span className="ico d">
                    <Ikon nama="dokumen" />
                  </span>
                  <b>Faktur dibenarkan pembeli</b>
                </div>
                <div className="apung apung-3 kartu melayang">
                  <span className="kk redup">Kalau telat 1 hari</span>
                  <b>+{formatRupiah(CONTOH.feePerDay)}</b>
                </div>
                <div className="apung apung-4 kartu melayang">
                  <span className="kk redup">Danai mulai</span>
                  <b>{formatRupiah(MIN_CONTRIBUTION)}</b>
                </div>
              </div>
            ) : null}
          </div>
        </div>
        <img className="bukit ilus" src="/d/bukit.svg" alt="" />
      </section>

      <p className="wrap landing-catatan kk redup">
        Tampilan di atas contoh. Angka sebenarnya dihitung dari data usahamu.
      </p>

      <section
        className="wrap bagian"
        id="pinjaman"
        aria-labelledby="judul-fitur"
      >
        <span className="chip c-l">Yang bisa kamu lakukan</span>
        <h2 id="judul-fitur" className="j j2">
          Satu tempat untuk usaha kecil dan pendananya.
        </h2>
        <ul className="fitur">
          <li className="kartu fitur-kartu fitur-langit">
            <img className="ilus" src="/d/ilus-warung.svg" alt="" />
            <span className="chip c-p">{JENIS.langit}</span>
            <h3 className="j j3">Pinjaman kebutuhan usaha</h3>
            <p className="redup">
              Pinjam {formatRupiah(AMOUNT.min)} sampai{" "}
              {formatRupiah(AMOUNT.max)}, sesuai penjualan usahamu. Dicicil{" "}
              {WEEKS.min} sampai {WEEKS.max} minggu.
            </p>
            <a className="btn btn-putih btn-k" href="#hitung">
              Hitung cicilannya
            </a>
          </li>
          <li className="kartu fitur-kartu fitur-daisy">
            <img className="ilus" src="/d/ilus-faktur.svg" alt="" />
            <span className="chip c-p">{JENIS.daisy}</span>
            <h3 className="j j3">Dari tagihan pembeli</h3>
            <p className="redup">
              Tagihanmu ke pembeli belum dibayar? Dapat dananya dulu, pembeli
              yang melunasi saat jatuh tempo.
            </p>
            <Link className="btn btn-putih btn-k" href="/mulai">
              Ajukan dari faktur
            </Link>
          </li>
          <li className="kartu fitur-kartu fitur-lila">
            <img className="ilus" src="/d/ilus-patungan.svg" alt="" />
            <span className="chip c-p">Patungan</span>
            <h3 className="j j3">Danai bersama-sama</h3>
            <p className="redup">
              Satu pinjaman didanai beberapa orang. Mulai{" "}
              {formatRupiah(MIN_CONTRIBUTION)}.
            </p>
            <a className="btn btn-putih btn-k" href="#pendana">
              Lihat cara mendanai
            </a>
          </li>
        </ul>
      </section>

      <section className="wrap bagian bagian-dua" aria-labelledby="judul-map">
        <div>
          <span className="chip c-d">Cara Lokartha menyimpan cicilanmu</span>
          <h2 id="judul-map" className="j j2">
            Satu pinjaman, satu map. Satu cicilan, satu sekat.
          </h2>
          <p className="redup">
            Sekat hijau sudah lunas, yang bergaris biru berikutnya, merah
            berarti telat. Coba bayar atau lewatkan satu cicilan.
          </p>
        </div>
        <Amplop />
      </section>

      <section
        className="meja-bagian"
        id="hitung"
        aria-labelledby="judul-hitung"
      >
        <div className="wrap bagian">
          <span className="chip c-r">Tanpa daftar dulu</span>
          <h2 id="judul-hitung" className="j j2">
            Hitung dulu, baru putuskan.
          </h2>
          <Hitung />
        </div>
      </section>

      <section className="wrap bagian" aria-labelledby="judul-aturan">
        <h2 id="judul-aturan" className="j j2">
          Aturannya jelas dari awal.
        </h2>
        <dl className="aturan">
          <div className="kartu p">
            <dt className="kk redup">Lama cicilan</dt>
            <dd className="n j3">
              {WEEKS.min}–{WEEKS.max} minggu
            </dd>
          </div>
          <div className="kartu p">
            <dt className="kk redup">Mulai mendanai</dt>
            <dd className="n j3">{formatRupiah(MIN_CONTRIBUTION)}</dd>
          </div>
          <div className="kartu p">
            <dt className="kk redup">Kumpulkan dana</dt>
            <dd className="n j3">{FUNDING_DAYS} hari</dd>
          </div>
          <div className="kartu p">
            <dt className="kk redup">Denda telat per hari</dt>
            <dd className="n j3">{formatBps(LATE_FEE.perDayBps)}</dd>
            <dd className="kk redup">
              paling banyak {persen(LATE_FEE.capBps)}
            </dd>
          </div>
        </dl>
        <div className="siapa">
          <h3 className="j j3">Siapa yang bisa mengajukan?</h3>
          <ul>
            {SYARAT.map((item) => (
              <li key={item}>
                <span className="bul" aria-hidden="true">
                  <Ikon nama="centang" />
                </span>
                {item}
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="wrap bagian" aria-labelledby="judul-cara">
        <span className="chip c-l">Cara kerjanya</span>
        <h2 id="judul-cara" className="j j2">
          Dari masuk sampai lunas.
        </h2>
        <CaraKerja />
      </section>

      <section
        className="langit senja pendana-bagian"
        id="pendana"
        aria-labelledby="judul-pendana"
      >
        <img
          className="awan"
          src="/d/awan-pink.svg"
          alt=""
          style={{ width: 340, right: -120, top: 40 }}
        />
        <div className="wrap pendana-isi">
          <div className="kartu p pendana-kartu">
            <span className="chip c-d">Untuk pendana</span>
            <h2 id="judul-pendana" className="j j2">
              Danai usaha kecil, sebagian-sebagian.
            </h2>
            <p className="redup">
              Kamu danai bersama pendana lain. Uang kembali tiap cicilan masuk,
              dalam Rupiah.
            </p>
            <p className="catatan-risiko">
              <Ikon nama="awas" />
              <span>
                Uangmu bisa berkurang. Tidak ada agunan dan belum ada dana
                cadangan. Kalau pinjaman macet, kerugian dibagi sesuai porsimu.
              </span>
            </p>
            <Link className="btn btn-pink" href="/lend">
              Daftar sebagai pendana
              {panah}
            </Link>
          </div>
          <div className="koin-wadah" aria-hidden="true">
            <div className="koin-tumpuk">
              {[0, 1, 2, 3, 4].map((i) => (
                <span
                  key={i}
                  className="koin"
                  style={{ bottom: i * 22, animationDelay: `${i * 0.12}s` }}
                />
              ))}
            </div>
            <span className="chip c-p koin-label koin-label-1">
              Mulai {formatRupiah(MIN_CONTRIBUTION)}
            </span>
            <span className="chip c-p koin-label koin-label-2">
              Kembali tiap cicilan
            </span>
          </div>
        </div>
      </section>

      <section
        className="wrap bagian bagian-dua"
        id="risiko"
        aria-labelledby="judul-risiko"
      >
        <div>
          <span className="chip c-t">Risiko dan biaya</span>
          <h2 id="judul-risiko" className="j j2">
            Yang perlu kamu tahu sebelum setuju.
          </h2>
          <ul className="risiko-daftar">
            {RISIKO.map(([judul, isi]) => (
              <li key={judul} className="bar">
                <span>{judul}</span>
                <span>{isi}</span>
              </li>
            ))}
          </ul>
        </div>
        <div>
          <h3 className="j j3 faq-judul">Pertanyaan umum</h3>
          <BouncyAccordion
            items={PERTANYAAN.slice(0, 7).map((item) => ({
              id: item.id,
              title: item.tanya,
              content: <p>{item.jawab}</p>,
            }))}
          />
        </div>
      </section>

      <section className="wrap bagian">
        <div className="langit penutup">
          <img
            className="awan"
            src="/d/awan-1.svg"
            alt=""
            style={{ width: 300, right: -80, bottom: -60 }}
          />
          <h2 className="j j2">Hitung dulu cicilanmu, baru putuskan.</h2>
          <div className="landing-tombol">
            <Link className="btn btn-krem" href="/mulai">
              Cek apakah usahamu bisa
              {panah}
            </Link>
          </div>
        </div>
      </section>

      <footer className="wrap landing-kaki">
        <p className="b">Lokartha</p>
        <p className="k redup">Pinjaman usaha kecil dengan cicilan mingguan.</p>
        <nav aria-label="Tautan bawah">
          <Link href="/bantuan">Bantuan</Link>
          <a href="#risiko">Risiko</a>
          <a href="#hitung">Hitung</a>
          <Link href="/mulai">Masuk</Link>
        </nav>
      </footer>
    </main>
  );
}
