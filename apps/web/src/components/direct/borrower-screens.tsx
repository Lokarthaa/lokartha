"use client";

import {
  buildSchedule,
  PAYOUT_DESTINATION_CODES,
  PAYOUT_DESTINATIONS,
} from "@lokartha/shared";
import { type PointerEvent, useEffect, useState } from "react";
import { Ikon } from "@/components/d/ikon";
import {
  type BarisMap,
  type KeadaanSekat,
  LegendaMap,
  Map3D,
} from "@/components/d/map-3d";
import { useToast } from "@/components/d/toast";
import { nextInstallment } from "@/lib/borrower";
import {
  AMOUNT,
  type DirectLoan,
  INVOICE_CLOSES_DAYS,
  type SimGrade,
  WEEKS,
} from "@/lib/direct";
import {
  DEFAULT_DAYS,
  FUNDING_DAYS,
  heroQuote,
  LATE_FEE,
  QRIS_MONTHS,
  readCarried,
} from "@/lib/landing";
import { formatBps, formatDay, formatHari, formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import type { Run } from "../borrower/run";
import { JadwalSekat } from "../ui/jadwal";
import { MapSekat, skemaOf } from "../ui/map";
import { RupiahInput } from "../ui/rupiah-input";
import { SimulatorTelat } from "./simulator-telat";
import { Stamp } from "./stamp";

const todayIso = (): string => new Date().toISOString().slice(0, 10);

const percent = (bps: number): string => formatBps(bps).replace(",0%", "%");

/** Whole days from now until `iso`, at least 0. */
const daysUntil = (iso: string): number =>
  Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / 86_400_000));

/** Everyday words for each grade (PRD §4.2). */
export const GRADE_WORD = {
  A: "Sangat baik",
  B: "Baik",
  C: "Cukup",
  D: "Belum memenuhi",
} as const;

/** The rating in words, for lenders. Borrowers never see it. */
export function GradeBadge({ grade }: { grade: keyof typeof GRADE_WORD }) {
  return (
    <span className="grade-line">Penilaian usaha: {GRADE_WORD[grade]}</span>
  );
}

/** "1 dari 3" and three short bars: where the borrower is in getting ready. */
function Langkah({ ke, judul }: { ke: 1 | 2 | 3; judul: string }) {
  return (
    <div className="onb-langkah">
      <span className="chip c-l">{ke} dari 3</span>
      <div className="seg3" aria-hidden="true">
        {[1, 2, 3].map((i) => (
          <i key={i} className={i <= ke ? "on" : undefined} />
        ))}
      </div>
      <h2 className="j3 j">{judul}</h2>
    </div>
  );
}

/** A row with an icon, a bold line and a quiet line under it. */
function Baris({
  ikon,
  warna = "",
  judul,
  ket,
  ujung,
}: {
  ikon: Parameters<typeof Ikon>[0]["nama"];
  warna?: "" | "l" | "d" | "r" | "t";
  judul: string;
  ket?: string;
  ujung?: React.ReactNode;
}) {
  return (
    <div className="li">
      <span className={`ico ${warna}`} aria-hidden="true">
        <Ikon nama={ikon} />
      </span>
      <span className="t">
        <b>{judul}</b>
        {ket ? <span>{ket}</span> : null}
      </span>
      {ujung}
    </div>
  );
}

/** The ID card in the design, tilting under a finger. Decoration only. */
function KartuKtp() {
  const [miring, setMiring] = useState({ x: 6, y: -10 });
  const gerak = (event: PointerEvent<HTMLDivElement>) => {
    const r = event.currentTarget.getBoundingClientRect();
    setMiring({
      y: ((event.clientX - r.left) / r.width - 0.5) * 30,
      x: -((event.clientY - r.top) / r.height - 0.5) * 20,
    });
  };
  return (
    <div
      className="ktp-wadah"
      aria-hidden="true"
      onPointerMove={gerak}
      onPointerLeave={() => setMiring({ x: 6, y: -10 })}
    >
      <div
        className="ktp"
        style={
          {
            transform: `rotateX(${miring.x.toFixed(1)}deg) rotateY(${miring.y.toFixed(1)}deg)`,
            "--kilau": `${(50 + miring.y * 3).toFixed(0)}%`,
          } as React.CSSProperties
        }
      >
        <span className="ktp-judul">KARTU IDENTITAS</span>
        <span className="ktp-foto">
          <Ikon nama="orang" />
        </span>
        <span className="ktp-garis g1" />
        <span className="ktp-garis g2" />
        <span className="ktp-garis g3" />
      </div>
      <p className="kk redup">Gerakkan jari di atas kartu</p>
    </div>
  );
}

/**
 * Before the first request: what is left to get ready (design Peminjam-Baru).
 * Every status comes from the system; the bank step happens on each request.
 */
export function MulaiLangkah({
  identitas,
  pengingat,
}: {
  identitas: "pending" | "verified" | "failed";
  /** Telegram reminders linked; null while unknown or not offered. */
  pengingat: boolean | null;
}) {
  const langkah = [
    {
      judul: "Cek identitas",
      ket:
        identitas === "verified"
          ? "Sudah lolos"
          : identitas === "failed"
            ? "Perlu diulang"
            : "KTP dan foto wajah",
      selesai: identitas === "verified",
    },
    {
      judul: "Hubungkan rekening usaha",
      ket: "Setelah kamu mengisi pengajuan",
      selesai: false,
    },
    ...(pengingat === null
      ? []
      : [
          {
            judul: "Sambungkan pengingat",
            ket: pengingat ? "Sudah tersambung" : "Boleh dilewati",
            selesai: pengingat,
          },
        ]),
  ];
  const selesai = langkah.filter((item) => item.selesai).length;
  return (
    <section className="kartu p mulai" aria-labelledby="mulai-judul">
      <div className="bag">
        <h2 id="mulai-judul" className="j4 j">
          Rakmu masih kosong
        </h2>
        <span className="chip c-l">
          {selesai}/{langkah.length}
        </span>
      </div>
      <p className="k redup">
        Begitu pinjaman pertama cair, map cicilannya muncul di sini.
      </p>
      <div className="prog" aria-hidden="true">
        <i style={{ width: `${(selesai / langkah.length) * 100}%` }} />
      </div>
      <ol className="mulai-daftar">
        {langkah.map((item, index) => (
          <li key={item.judul} className={item.selesai ? "slot lunas" : "slot"}>
            <span className="bul">
              {item.selesai ? <Ikon nama="centang" /> : index + 1}
            </span>
            <span className="t">
              <b>{item.judul}</b>
              <span>{item.ket}</span>
            </span>
            <span className={item.selesai ? "chip c-r" : "chip"}>
              {item.selesai ? "Selesai" : "Belum"}
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}

export function IdentityCard({
  side = "borrower",
  status,
  busy,
  onStart,
  onRefresh,
  onDemo,
}: {
  side?: "borrower" | "lender";
  status: "pending" | "verified" | "failed";
  busy: string | null;
  onStart: () => void;
  onRefresh: () => void;
  onDemo?: () => void;
}) {
  return (
    <section className="task onb">
      {side === "borrower" ? (
        <Langkah ke={1} judul="Cek identitas" />
      ) : (
        <h2 className="j3 j">Cek identitas</h2>
      )}
      <p className="redup">
        {side === "lender"
          ? "Supaya semua orang di Lokartha terbukti nyata, sebelum kamu bisa mendanai."
          : "Supaya pendana tahu peminjam itu nyata, sebelum pengajuanmu diproses."}
      </p>
      <KartuKtp />
      <div className="kartu p">
        <Baris
          ikon="dokumen"
          warna="l"
          judul="Foto KTP"
          ket="Pastikan tulisannya terbaca jelas"
        />
        <Baris
          ikon="orang"
          warna="d"
          judul="Foto wajah"
          ket="Ikuti petunjuk di layar"
        />
      </div>
      <p className="info">
        <Ikon nama="tameng" />
        <span>
          Yang menyimpan: penyedia cek identitas, bukan Lokartha. Hanya nama dan
          nomor KTP yang kami pakai untuk mencocokkan rekening.
        </span>
      </p>
      {status === "failed" ? (
        <div className="awas" role="alert">
          <Ikon nama="awas" />
          <div>
            <p className="b">Pengecekan belum berhasil</p>
            <p className="k">
              Coba lagi atau periksa cahaya saat memotret KTP. Foto di tempat
              terang, tanpa pantulan.
            </p>
          </div>
        </div>
      ) : null}
      <button
        type="button"
        className="button primary block"
        disabled={busy !== null}
        onClick={onStart}
      >
        {busy === "identity"
          ? "Membuka…"
          : status === "failed"
            ? "Ulangi"
            : "Mulai cek identitas"}
      </button>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onRefresh}
      >
        Sudah selesai? Periksa lagi
      </button>
      {onDemo ? (
        <button
          type="button"
          className="button small block"
          disabled={busy !== null}
          onClick={onDemo}
        >
          {busy === "identity-demo" ? "Mengisi…" : "Pakai KTP contoh (demo)"}
        </button>
      ) : null}
      <details className="fold kartu p">
        <summary>Kenapa perlu?</summary>
        <p>
          Pendana meminjamkan uang ke orang yang tidak mereka kenal. Cek
          identitas membuat tiap akun terhubung ke satu orang nyata, jadi
          setelah identitasmu terkonfirmasi kamu bisa{" "}
          {side === "lender" ? "mendanai" : "mengajukan pinjaman"}.
        </p>
      </details>
    </section>
  );
}

/** What is read and what is not, as two tiles (design Onb-DataUsaha). */
function YangDibaca({ invoice }: { invoice: boolean }) {
  return (
    <div className="kisi2 dibaca">
      <div className="dibaca-ya">
        <span className="ico r" aria-hidden="true">
          <Ikon nama="mata" />
        </span>
        <b>Yang kami baca</b>
        <span className="k">
          Mutasi 6 bulan terakhir dan penjualan QRIS
          {invoice ? ", serta fakturmu" : ""}.
        </span>
      </div>
      <div className="dibaca-tidak">
        <span className="ico t" aria-hidden="true">
          <Ikon nama="tameng" />
        </span>
        <b>Yang tidak</b>
        <span className="k">
          Kata sandi bank, saldo untuk dipindahkan, dan data pribadi di luar
          usaha.
        </span>
      </div>
    </div>
  );
}

const BANK_NAMES = PAYOUT_DESTINATION_CODES.filter(
  (code) => !PAYOUT_DESTINATIONS[code].wallet,
).map((code) => PAYOUT_DESTINATIONS[code].name);

/**
 * Which account to check. With the real check set up, the bank's own page
 * opens; in demo mode each bank opens a mock bank site, and says so.
 */
export function BankPicker({
  product,
  demo,
  connect,
  busy,
  onSimulate,
  onConnect,
  onBack,
}: {
  product: DirectLoan["product"];
  demo: boolean;
  connect: boolean;
  busy: string | null;
  onSimulate: (bank: string) => void;
  onConnect: () => void;
  onBack: () => void;
}) {
  const [agreed, setAgreed] = useState(false);
  const locked = busy !== null || !agreed;
  return (
    <section className="task onb">
      <Langkah ke={2} judul="Hubungkan rekening usahamu" />
      <p className="redup">
        Kami membaca mutasi untuk menghitung berapa yang bisa kamu pinjam. Pilih
        rekening tempat uang usahamu masuk.
      </p>
      <YangDibaca invoice={false} />
      <label className="agree">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        <span>
          Saya setuju Lokartha membaca mutasi rekening 6 bulan, penjualan QRIS
          {product === "invoice" ? ", faktur," : ""} dan riwayat pinjaman saya,
          hanya untuk menilai pengajuan ini.
        </span>
      </label>
      {connect ? (
        <button
          type="button"
          className="button primary block"
          disabled={locked}
          onClick={onConnect}
        >
          {busy === "connect" ? "Membuka…" : "Hubungkan lewat halaman bank"}
        </button>
      ) : null}
      <div className="kartu p">
        <h3 className="j4 j">Pilih rekening bank</h3>
        <ul className="bank-list">
          {BANK_NAMES.map((bank) => (
            <li key={bank}>
              {demo ? (
                <button
                  type="button"
                  className="li"
                  disabled={locked}
                  onClick={() => onSimulate(bank)}
                >
                  <span className="ico l" aria-hidden="true">
                    <Ikon nama="bank" />
                  </span>
                  <span className="t">
                    <b>{bank}</b>
                  </span>
                  <span className="chip c-d">Simulasi</span>
                </button>
              ) : (
                <span className="li bank-off">
                  <span className="ico" aria-hidden="true">
                    <Ikon nama="bank" />
                  </span>
                  <span className="t">
                    <b>{bank}</b>
                  </span>
                  <span className="kk redup">Belum tersedia</span>
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>
      {demo ? (
        <p className="muted small">
          Pilihan bertanda simulasi membuka bank tiruan: kamu masuk di situs
          bank itu, mengatur datanya, lalu mengizinkan Lokartha membacanya.
        </p>
      ) : null}
      <p className="muted small">
        Persetujuan diminta setiap kali data dibaca.
      </p>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onBack}
      >
        Kembali
      </button>
    </section>
  );
}

export function ScoringCard({ invoice = false }: { invoice?: boolean }) {
  const tahap = invoice
    ? [
        "Membaca faktur",
        "Mengecek pembayaran dari pembeli",
        "Menghitung jumlah cair",
      ]
    : [
        "Membaca mutasi",
        "Menghitung pemasukan dan pengeluaran",
        "Menghitung batas pinjaman",
      ];
  return (
    <section className="task onb" aria-live="polite" aria-busy="true">
      <Langkah ke={2} judul={invoice ? "Memeriksa faktur" : "Membaca mutasi"} />
      <p className="redup">
        {invoice
          ? "Kami membaca faktur, mengecek pembayaran dari pembeli dan riwayat pinjamanmu, lalu menentukan jumlah cair dan biaya pinjam."
          : "Kami membaca mutasi 6 bulan terakhir, menghitung pemasukan dan pengeluaran, mengecek riwayat pinjaman, lalu menentukan biaya pinjam."}{" "}
        Halaman ini berubah sendiri begitu selesai.
      </p>
      <div className="kartu p">
        {tahap.map((item) => (
          <div key={item} className="li">
            <span className="putar-muat" aria-hidden="true" />
            <span className="t">
              <b>{item}</b>
            </span>
          </div>
        ))}
      </div>
    </section>
  );
}

/** An accepted invoice: the seller sends their buyer a link to confirm it. */
export function BuyerWaitCard({
  loan,
  link,
  busy,
  onCopy,
  onRefresh,
  onCancel,
}: {
  loan: DirectLoan;
  /** Empty until it is loaded. */
  link: string;
  busy: string | null;
  onCopy: () => void;
  onRefresh: () => void;
  onCancel: () => void;
}) {
  const toast = useToast();
  const pembeli = loan.invoice?.buyerName ?? "pembeli";
  return (
    <section className="task">
      <h2 className="j3 j">Minta konfirmasi pembeli</h2>
      <p className="redup">
        Kirim tautan ini ke {pembeli}. Pengajuanmu dilihat pendana setelah
        mereka membenarkan fakturnya.
      </p>
      <div className="kartu p tautan-pembeli">
        <p className="kk redup">Tautan khusus untuk {pembeli}</p>
        <p className="estimate address">{link || "Menyiapkan tautan…"}</p>
        <button
          type="button"
          className="button primary block"
          disabled={!link}
          onClick={() => {
            onCopy();
            toast("Tautan disalin");
          }}
        >
          <Ikon nama="salin" />
          Salin tautan
        </button>
      </div>
      <ol className="kartu p linimasa">
        <li className="slot lunas">
          <span className="bul">
            <Ikon nama="centang" />
          </span>
          <span className="t">
            <b>Tautan dibuat</b>
            <span>Kirim lewat chat atau email</span>
          </span>
        </li>
        <li className="slot ini">
          <span className="bul">2</span>
          <span className="t">
            <b>Dibenarkan pembeli</b>
            <span>Menunggu jawaban {pembeli}</span>
          </span>
        </li>
      </ol>
      <p className="info">
        <Ikon nama="info" />
        <span>
          Pembeli cukup menjawab benar atau tidak. Saat jatuh tempo, mereka
          membayar ke nomor pembayaran khusus faktur ini.
        </span>
      </p>
      <button
        type="button"
        className="button block"
        disabled={busy !== null}
        onClick={onRefresh}
      >
        {busy === "refresh" ? "Memeriksa…" : "Sudah dikonfirmasi? Periksa"}
      </button>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onCancel}
      >
        {busy === "cancel" ? "Membatalkan…" : "Batalkan pengajuan"}
      </button>
    </section>
  );
}

/** A request nobody filled in time: any money collected went back. */
export function ExpiredCard({
  loan,
  onNew,
}: {
  loan: DirectLoan;
  onNew: () => void;
}) {
  return (
    <section className="task">
      <Stamp tone="bad">Tidak terkumpul</Stamp>
      <div className="awas">
        <Ikon nama="awas" />
        <div>
          <h2 className="j4 j">Pendanaan belum terpenuhi</h2>
          <p className="k">
            Pengajuan {formatRupiah(loan.amount)} tidak terkumpul penuh dalam{" "}
            {FUNDING_DAYS} hari, jadi ditutup. Uang pendana sudah dikembalikan
            dan kamu tidak kena biaya apa pun.
          </p>
        </div>
      </div>
      <button type="button" className="button primary block" onClick={onNew}>
        Ajukan lagi
      </button>
    </section>
  );
}

/** Rows that read as a receipt: label on the left, the amount on the right. */
function Rincian({
  rows,
}: {
  rows: Array<[React.ReactNode, React.ReactNode, string?]>;
}) {
  return (
    <dl className="rincian">
      {rows.map(([dt, dd, kelas], index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of rows.
        <div key={index} className={kelas}>
          <dt>{dt}</dt>
          <dd>{dd}</dd>
        </div>
      ))}
    </dl>
  );
}

/** "?" next to a word, opening a one-line explanation. */
function Tanya({ label, children }: { label: string; children: string }) {
  const [buka, setBuka] = useState(false);
  return (
    <>
      <button
        type="button"
        className="tanya tanya-kecil"
        aria-expanded={buka}
        aria-label={`Apa itu ${label}?`}
        onClick={() => setBuka(!buka)}
      >
        ?
      </button>
      {buka ? <span className="tanya-isi kk">{children}</span> : null}
    </>
  );
}

/** The terms the borrower is offered; nothing is listed until agreed. */
export function OfferCard({
  loan,
  busy,
  onAccept,
  onDecline,
}: {
  loan: DirectLoan;
  busy: string | null;
  onAccept: () => void;
  onDecline: () => void;
}) {
  const [agreed, setAgreed] = useState(false);
  const weeks = Math.max(1, Math.ceil(loan.tenorDays / 7));
  const weekly = Math.round(loan.totalDue / weeks);
  // The rate is already decided here, so the simulator shows it without a choice.
  const simGrade =
    loan.grade === "A" || loan.grade === "B" || loan.grade === "C"
      ? (loan.grade as SimGrade)
      : undefined;
  // The dates are fixed when the money is paid out, so the list shows the
  // order and the amounts, computed with the system's own schedule.
  const offerRows = loan.invoice
    ? []
    : buildSchedule({
        principal: loan.amount,
        aprBps: loan.aprBps,
        tenorDays: loan.tenorDays,
        repayment: "weekly",
        startDate: todayIso(),
      });
  return (
    <section className="task" data-zona="uang">
      <span className="chip c-r">
        <Ikon nama="centang" />
        Pengajuanmu lolos
      </span>
      <h2 className="j3 j">Tawaran untuk usahamu</h2>
      <p className="redup">
        Cek tawarannya;{" "}
        {loan.invoice
          ? "setelah kamu setuju, pembeli diminta membenarkan fakturnya."
          : "pendana baru melihatnya setelah kamu setuju."}
      </p>
      <div className="struk">
        <p className="k redup">
          {loan.invoice ? "Uang yang kamu terima" : "Kamu terima"}
        </p>
        <p className="n struk-angka">{formatRupiah(loan.amount)}</p>
        {loan.invoice ? (
          <InvoiceFacts loan={loan} receipt />
        ) : (
          <Rincian
            rows={[
              ["Cicilan tiap minggu", <b key="w">± {formatRupiah(weekly)}</b>],
              ["Lama", `${weeks} minggu`],
              [
                <>
                  Biaya pinjam{" "}
                  <Tanya label="biaya pinjam">
                    Selisih antara total yang kamu bayar dan uang yang kamu
                    terima.
                  </Tanya>
                </>,
                formatRupiah(loan.totalDue - loan.amount),
              ],
              [
                "Pemasukan rata-rata",
                <>
                  {loan.monthlyIncome !== null
                    ? `${formatRupiah(loan.monthlyIncome)} per bulan`
                    : "—"}
                  <span className="kk redup rincian-catatan">
                    Transfer antar rekeningmu sendiri tidak dihitung.
                  </span>
                </>,
              ],
              ["Total kamu kembalikan", formatRupiah(loan.totalDue), "total"],
            ]}
          />
        )}
      </div>
      {loan.amount < loan.requested ? (
        <p className="muted small">
          Kamu mengajukan {formatRupiah(loan.requested)}. Jumlahnya disesuaikan
          dengan pemasukan usahamu.
        </p>
      ) : null}
      {offerRows.length > 0 ? (
        <div className="kartu p">
          <div className="bag">
            <h3 className="j4 j">Jadwal cicilan</h3>
            <span className="chip">Tiap 7 hari</span>
          </div>
          <ol className="jadwal-pendek">
            {offerRows.slice(0, 4).map((row) => (
              <li key={row.seq} className="slot">
                <span className="bul">{row.seq}</span>
                <span className="t">
                  <b>Cicilan {row.seq}</b>
                </span>
                <span className="v">{formatRupiah(row.amount)}</span>
              </li>
            ))}
          </ol>
          {offerRows.length > 4 ? (
            <p className="k redup">dan {offerRows.length - 4} cicilan lagi.</p>
          ) : null}
          <p className="muted small">
            Tanggal pasti ditentukan saat dana cair, tiap 7 hari sesudahnya.
          </p>
        </div>
      ) : null}
      {loan.invoice ? null : (
        <SimulatorTelat
          amount={loan.amount}
          weeks={weeks}
          {...(simGrade ? { grade: simGrade } : {})}
        />
      )}
      <div className="awas notice serius">
        <Ikon nama="awas" />
        <div>
          <p>
            Telat bayar kena denda {formatBps(LATE_FEE.perDayBps)} per hari dari
            jumlah yang telat, paling banyak {percent(LATE_FEE.capBps)} dari
            pinjaman.
          </p>
          <p>
            Pengajuan berikutnya ditunda sampai lunas. Lewat {DEFAULT_DAYS}{" "}
            hari, pinjaman ditandai macet.
          </p>
        </div>
      </div>
      <label className="agree">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        <span>Aku paham denda dan akibat telat.</span>
      </label>
      <button
        type="button"
        className="button primary block"
        disabled={busy !== null || !agreed}
        onClick={onAccept}
      >
        {busy === "accept"
          ? "Mengirim…"
          : loan.invoice
            ? "Setuju, minta konfirmasi pembeli"
            : "Setuju dan ajukan"}
      </button>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onDecline}
      >
        {busy === "cancel" ? "Membatalkan…" : "Tidak jadi"}
      </button>
    </section>
  );
}

/** Two kinds of loan, side by side on a wide screen (design Peminjam-Ajukan). */
export function ChooseProduct({
  onLoan,
  onInvoice,
}: {
  onLoan: () => void;
  /** Left out while invoices cannot be checked. */
  onInvoice?: () => void;
}) {
  return (
    <section className="task">
      <h2 className="j3 j">Pilih jenis pinjaman</h2>
      <p className="redup">
        Pilih yang paling pas dengan cara uang masuk ke usahamu.
      </p>
      <div className="pilih-jenis">
        <div className="berkas">
          <div className="isi jenis-isi">
            <img className="ilus jenis-ilus" src="/d/ilus-warung.svg" alt="" />
            <h3 className="j4 j">Untuk kebutuhan usaha</h3>
            <p className="k redup">
              Uang tunai untuk tambah stok atau biaya usaha. Dicicil tiap minggu
              dari omzet.
            </p>
            <div className="chip-baris">
              <span className="chip c-l">
                {formatRupiah(AMOUNT.min)}–{formatRupiah(AMOUNT.max)}
              </span>
              <span className="chip c-l">
                {WEEKS.min}–{WEEKS.max} minggu
              </span>
            </div>
            <button
              type="button"
              className="button primary block"
              onClick={onLoan}
            >
              Ajukan pinjaman
            </button>
          </div>
        </div>
        <div className="berkas d">
          <div className="isi jenis-isi">
            <img className="ilus jenis-ilus" src="/d/ilus-faktur.svg" alt="" />
            <h3 className="j4 j">Dari tagihan pembeli</h3>
            <p className="k redup">
              Pembeli belum bayar fakturmu? Cairkan 70% dulu, Rp25 juta sampai
              Rp150 juta. Bayar sekaligus saat faktur jatuh tempo.
            </p>
            <div className="chip-baris">
              <span className="chip c-d">Cair 70%</span>
              <span className="chip c-d">Pembeli harus konfirmasi</span>
            </div>
            <button
              type="button"
              className="button block"
              disabled={!onInvoice}
              onClick={onInvoice}
            >
              {onInvoice ? "Cairkan tagihan" : "Belum tersedia"}
            </button>
          </div>
        </div>
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          Syaratnya: usahamu sudah menerima pembayaran QRIS minimal{" "}
          {QRIS_MONTHS} bulan.
        </span>
      </p>
    </section>
  );
}

export function InvoiceApplyForm({
  busy,
  onSubmit,
}: {
  busy: string | null;
  onSubmit: (body: {
    product: "invoice";
    businessName: string;
    purpose: string;
  }) => void;
}) {
  const [businessName, setBusinessName] = useState("");
  const [purpose, setPurpose] = useState("Beli bahan baku");
  return (
    <section className="task">
      <h2 className="j3 j">Cairkan tagihan</h2>
      <p className="redup">
        Untuk faktur yang belum dibayar pembeli dan jatuh tempo 30 sampai 180
        hari lagi.
      </p>
      <div className="kartu p">
        <Baris
          ikon="dompet"
          warna="d"
          judul="Cair 70% dari nilai faktur"
          ket="Paling banyak Rp150 juta"
        />
        <Baris
          ikon="jam"
          warna="l"
          judul="Bayar sekaligus saat jatuh tempo"
          ket="Boleh lebih cepat"
        />
        <Baris
          ikon="naik"
          warna="r"
          judul="Biaya pinjam 9–10,5% per tahun"
          ket="Sesuai hasil cek usahamu"
        />
      </div>
      <form
        className="form kartu p"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit({
            product: "invoice",
            businessName: businessName.trim(),
            purpose: purpose.trim(),
          });
        }}
      >
        <label>
          Nama usaha
          <input
            required
            maxLength={120}
            value={businessName}
            onChange={(e) => setBusinessName(e.target.value)}
            placeholder="Kafe Senja"
          />
        </label>
        <label>
          Untuk apa?
          <input
            required
            maxLength={300}
            value={purpose}
            onChange={(e) => setPurpose(e.target.value)}
          />
          <span className="muted">Dilihat pendana saat memilih.</span>
        </label>
        <p className="muted small">
          Data faktur dibaca langsung dari sistem pajak di langkah berikutnya,
          jadi kamu tidak perlu mengetiknya.
        </p>
        <button
          type="submit"
          className="button primary block"
          disabled={busy !== null || businessName.trim() === ""}
        >
          {busy === "apply" ? "Mengirim…" : "Lanjut cek faktur"}
        </button>
      </form>
    </section>
  );
}

/** What an invoice request is worth, for the offer and the waiting screen. */
function InvoiceFacts({
  loan,
  receipt = false,
}: {
  loan: DirectLoan;
  /** On the offer: the amount to return closes the list. */
  receipt?: boolean;
}) {
  const { invoice } = loan;
  if (!invoice) return null;
  return (
    <Rincian
      rows={[
        ["Cair", <b key="c">{formatRupiah(loan.amount)}</b>],
        ["Faktur", `${formatRupiah(invoice.amount)} ke ${invoice.buyerName}`],
        ["Biaya pinjam", formatRupiah(loan.totalDue - loan.amount)],
        [
          receipt ? "Sekali bayar, jatuh tempo" : "Sekali bayar",
          `${receipt ? "" : `${formatRupiah(loan.totalDue)} pada `}${formatDay(invoice.dueDate)}`,
        ],
        ...(receipt
          ? ([
              ["Total kamu kembalikan", formatRupiah(loan.totalDue), "total"],
            ] as Array<[string, string, string]>)
          : []),
      ]}
    />
  );
}

export function ApplyForm({
  busy,
  onSubmit,
}: {
  busy: string | null;
  onSubmit: (body: {
    businessName: string;
    purpose: string;
    amount: number;
    tenorDays: number;
  }) => void;
}) {
  const [businessName, setBusinessName] = useState("");
  const [purpose, setPurpose] = useState("Tambah stok dagangan");
  const [amountText, setAmountText] = useState("");
  const [weeks, setWeeks] = useState(4);
  // What was typed on the landing page, if the visitor came from there.
  useEffect(() => {
    const carried = readCarried(window.location.search);
    if (!carried) return;
    setAmountText(String(carried.amount));
    setWeeks(carried.weeks);
  }, []);
  const amount = Number(amountText) || 0;
  const amountOk = amount >= AMOUNT.min && amount <= AMOUNT.max;
  const geserNilai = Math.min(Math.max(amount, AMOUNT.min), AMOUNT.max);
  const quote = heroQuote(amount, weeks, todayIso());

  return (
    <section className="task">
      <h2 className="j3 j">Mau pinjam berapa?</h2>
      <p className="redup">
        Isi jumlah dan lama cicilan. Setelah dikirim, kami cek pemasukan usaha
        dan menilai kelayakannya.
      </p>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!amountOk) return;
          onSubmit({
            businessName: businessName.trim(),
            purpose: purpose.trim(),
            amount,
            tenorDays: weeks * 7,
          });
        }}
      >
        <div className="kartu p form">
          <RupiahInput
            label="Mau pinjam berapa?"
            value={amountText}
            onChange={setAmountText}
            aria-invalid={!amountOk}
          >
            <span className={amountOk || amountText === "" ? "muted" : "error"}>
              Pinjaman mulai {formatRupiah(AMOUNT.min)} sampai{" "}
              {formatRupiah(AMOUNT.max)}.
            </span>
          </RupiahInput>
          <input
            type="range"
            className="geser"
            aria-label="Geser jumlah pinjaman"
            min={AMOUNT.min}
            max={AMOUNT.max}
            step={AMOUNT.step}
            value={geserNilai}
            onChange={(e) => setAmountText(e.target.value)}
            style={
              {
                "--p": `${((geserNilai - AMOUNT.min) / (AMOUNT.max - AMOUNT.min)) * 100}%`,
              } as React.CSSProperties
            }
          />
          <label>
            Dicicil berapa minggu?
            <strong className="slider-value">{weeks} minggu</strong>
            <input
              type="range"
              className="geser"
              min={WEEKS.min}
              max={WEEKS.max}
              value={weeks}
              onChange={(e) => setWeeks(Number(e.target.value))}
              style={
                {
                  "--p": `${((weeks - WEEKS.min) / (WEEKS.max - WEEKS.min)) * 100}%`,
                } as React.CSSProperties
              }
            />
          </label>
        </div>

        {quote ? (
          <div className="kartu p inv perkiraan" aria-live="polite">
            <p className="k">Perkiraan cicilan tiap minggu</p>
            <p className="n perkiraan-angka">{formatRupiah(quote.weekly)}</p>
            <p className="k perkiraan-catatan">
              Total {formatRupiah(quote.total)} · biaya{" "}
              {formatRupiah(quote.cost)}. Dihitung dengan biaya tertinggi;
              angkamu bisa lebih kecil.
            </p>
          </div>
        ) : null}
        {amountOk ? <SimulatorTelat amount={amount} weeks={weeks} /> : null}

        <div className="kartu p form">
          <label>
            Nama usaha
            <input
              required
              maxLength={120}
              value={businessName}
              onChange={(e) => setBusinessName(e.target.value)}
              placeholder="Warung Bu Sari"
            />
          </label>
          <label>
            Untuk apa?
            <input
              required
              maxLength={300}
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
            />
            <span className="muted">Dilihat pendana saat memilih.</span>
          </label>
        </div>
        <button
          type="submit"
          className="button primary block"
          disabled={busy !== null || businessName.trim() === "" || !amountOk}
        >
          {busy === "apply" ? "Mengirim…" : "Ajukan"}
        </button>
      </form>
    </section>
  );
}

/**
 * Step 2 of getting ready: the borrower proves money comes in, from their
 * bank account. When the check is not set up yet, say so honestly.
 */
export function VerifyCard({
  loan,
  available,
  connect,
  busy,
  onPickBank,
  onRefresh,
  onCancel,
}: {
  loan: DirectLoan;
  /** Some bank can be checked, for real or simulated. */
  available: boolean;
  /** The real bank check is set up, so a result may arrive from outside. */
  connect: boolean;
  busy: string | null;
  onPickBank: () => void;
  onRefresh: () => void;
  onCancel: () => void;
}) {
  const invoice = loan.product === "invoice";
  return (
    <section className="task onb">
      <Langkah
        ke={2}
        judul={invoice ? "Cek faktur dan pemasukan" : "Cek pemasukan usaha"}
      />
      <p className="redup">
        {invoice
          ? "Kami cek fakturmu di e-Faktur, mutasi rekening bank dan penjualan QRIS 6 bulan terakhir, serta riwayat pinjamanmu. Hasilnya menentukan biaya pinjam dan jumlah yang bisa cair."
          : "Kami cek mutasi rekening bank dan penjualan QRIS 6 bulan terakhir serta riwayat pinjamanmu, lalu langsung menilai kelayakanmu. Hasilnya menentukan biaya pinjam dan pinjaman maksimal."}
      </p>
      <YangDibaca invoice={invoice} />
      <div className="kartu p">
        <Baris
          ikon="tameng"
          warna="r"
          judul="Kata sandi bankmu tidak kami lihat atau simpan."
        />
        <Baris
          ikon="mata"
          warna="l"
          judul={
            invoice
              ? "Pendana melihat ringkasan penilaian usahamu, nama pembeli, jumlah dan tanggal faktur."
              : "Pendana hanya melihat ringkasan penilaian dan rata-rata pemasukanmu."
          }
        />
      </div>

      {available ? (
        <button
          type="button"
          className="button primary block"
          disabled={busy !== null}
          onClick={onPickBank}
        >
          Pilih bank
        </button>
      ) : (
        <p className="notice">
          Pemeriksaan rekening bank belum tersedia saat ini. Coba lagi nanti;
          pengajuanmu aman tersimpan.
        </p>
      )}
      {connect ? (
        <div className="followup">
          <p className="muted">
            Sudah selesai di halaman bank? Halaman ini memeriksa sendiri.
          </p>
          <button
            type="button"
            className="button small"
            disabled={busy !== null}
            onClick={onRefresh}
          >
            {busy === "refresh" ? "Memeriksa…" : "Periksa lagi"}
          </button>
        </div>
      ) : null}

      <p className="muted small">
        Pengajuan {loan.businessName}
        {invoice ? "" : ` ${formatRupiah(loan.amount)}`} belum dilihat pendana
        sampai langkah ini selesai.
      </p>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onCancel}
      >
        {busy === "cancel" ? "Membatalkan…" : "Batalkan pengajuan"}
      </button>
    </section>
  );
}

/** Seven pills, one per day of collecting; the days gone are filled. */
function HariKumpul({ sisa }: { sisa: number }) {
  const lewat = Math.max(0, Math.min(FUNDING_DAYS, FUNDING_DAYS - sisa));
  return (
    <ol
      className="hari-kumpul"
      aria-label={`Hari ke-${Math.min(FUNDING_DAYS, lewat + 1)} dari ${FUNDING_DAYS}`}
    >
      {Array.from({ length: FUNDING_DAYS }, (_, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: one pill per day, fixed.
        <li key={i} className={i < lewat ? "on" : undefined} aria-hidden="true">
          H{i + 1}
        </li>
      ))}
    </ol>
  );
}

export function WaitingCard({
  loan,
  busy,
  onCancel,
}: {
  loan: DirectLoan;
  busy: string | null;
  onCancel: () => void;
}) {
  const weeks = Math.round(loan.tenorDays / 7);
  const weekly = loan.amount > 0 ? Math.round(loan.totalDue / weeks) : 0;
  const share =
    loan.amount > 0 ? Math.round((loan.funded / loan.amount) * 100) : 0;
  if (loan.invoice && loan.tenorDays < INVOICE_CLOSES_DAYS) {
    return (
      <section className="task">
        <div className="awas">
          <Ikon nama="awas" />
          <div>
            <h2 className="j4 j">Pendanaan sudah ditutup</h2>
            <p className="k">
              Fakturnya hampir jatuh tempo, jadi tidak bisa didanai lagi.
              Batalkan pengajuan; uang pendana yang sempat masuk dikembalikan.
            </p>
          </div>
        </div>
        <button
          type="button"
          className="button primary block"
          disabled={busy !== null}
          onClick={onCancel}
        >
          {busy === "cancel" ? "Membatalkan…" : "Batalkan pengajuan"}
        </button>
      </section>
    );
  }
  const sisa = loan.fundingEndsAt ? daysUntil(loan.fundingEndsAt) : null;
  return (
    <section className="task">
      <Stamp>Dikumpulkan</Stamp>
      <h2 className="j3 j">Menunggu pendana</h2>
      <p className="redup">
        Pengajuanmu sudah dilihat para pendana. Bisa didanai beberapa orang
        sekaligus; halaman ini berubah sendiri begitu penuh.
      </p>
      <div className="kartu p kumpul">
        <div className="bag">
          <span className="k redup">Terkumpul</span>
          {sisa !== null ? (
            <span className="chip c-d">Sisa {sisa} hari</span>
          ) : null}
        </div>
        <p className="kumpul-angka">
          <b className="n">{formatRupiah(loan.funded)}</b>{" "}
          <span className="redup">dari {formatRupiah(loan.amount)}</span>
        </p>
        <div className="prog" role="img" aria-label={`Terkumpul ${share}%`}>
          <i style={{ width: `${share}%` }} />
        </div>
        {sisa !== null ? <HariKumpul sisa={sisa} /> : null}
      </div>
      {loan.fundingEndsAt ? (
        <p className="info">
          <Ikon nama="info" />
          <span>
            Ditutup {formatDay(loan.fundingEndsAt)}. Kalau dalam {FUNDING_DAYS}{" "}
            hari belum penuh, pengajuan dibatalkan dan dana pendana
            dikembalikan. Kamu tidak kena biaya.
          </span>
        </p>
      ) : null}
      <MapSekat skema={skemaOf(loan.product)} nama={loan.businessName}>
        {loan.invoice ? (
          <InvoiceFacts loan={loan} />
        ) : (
          <Rincian
            rows={[
              ["Pinjaman", <b key="p">{formatRupiah(loan.amount)}</b>],
              ["Biaya pinjam", formatRupiah(loan.totalDue - loan.amount)],
              [
                "Cicilan",
                `± ${formatRupiah(weekly)} per minggu, ${weeks} minggu`,
              ],
              ...(loan.monthlyIncome !== null
                ? ([
                    [
                      "Pemasukan",
                      `± ${formatRupiah(loan.monthlyIncome)} per bulan`,
                    ],
                  ] as Array<[string, string]>)
                : []),
            ]}
          />
        )}
        {loan.invoice ? (
          <p className="muted small">
            Pendanaan ditutup {INVOICE_CLOSES_DAYS} hari sebelum jatuh tempo.
          </p>
        ) : null}
        {!loan.invoice && loan.amount < loan.requested ? (
          <p className="muted small">
            Kamu mengajukan {formatRupiah(loan.requested)}. Jumlahnya
            disesuaikan dengan pemasukan usahamu.
          </p>
        ) : null}
      </MapSekat>
      <div className="kartu p upnext">
        <h3 className="j4 j">Berikutnya</h3>
        <ol className="linimasa">
          <li className="slot">
            <span className="bul">1</span>
            <span className="t">
              <b>Begitu penuh, uang langsung cair ke saldo kamu</b>
            </span>
          </li>
          <li className="slot">
            <span className="bul">2</span>
            <span className="t">
              <b>
                {loan.invoice
                  ? `Bayar sekaligus ${formatRupiah(loan.totalDue)} pada ${formatDay(loan.invoice.dueDate)}`
                  : `Cicilan pertama ± ${formatRupiah(weekly)}, 7 hari setelah cair`}
              </b>
            </span>
          </li>
        </ol>
      </div>
      <p className="waiting-pulse" aria-live="polite">
        Mencari pendana…
      </p>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onCancel}
      >
        {busy === "cancel" ? "Membatalkan…" : "Batalkan pengajuan"}
      </button>
    </section>
  );
}

function PayForm({
  loan,
  suggested,
  busy,
  run,
  onDone,
}: {
  loan: DirectLoan;
  suggested: number;
  busy: string | null;
  run: Run;
  onDone: () => void;
}) {
  const call = useApi();
  const [amount, setAmount] = useState(String(suggested));
  const value = Number(amount.replace(/\D/g, "")) || 0;
  return (
    <form
      className="form pay kartu p"
      onSubmit={(event) => {
        event.preventDefault();
        run("pay", async () => {
          await call(`/direct-loans/${loan.id}/payments`, {
            body: { amount: value },
          });
          onDone();
        });
      }}
    >
      <RupiahInput label="Jumlah bayar" value={amount} onChange={setAmount} />
      <button
        type="button"
        className="link"
        onClick={() => setAmount(String(loan.outstanding + loan.lateFee))}
      >
        Lunasi semua ({formatRupiah(loan.outstanding + loan.lateFee)})
      </button>
      <button
        type="submit"
        className="button primary block"
        disabled={busy !== null || value <= 0}
      >
        {busy === "pay" ? "Membayar…" : `Bayar ${formatRupiah(value)}`}
      </button>
    </form>
  );
}

type Installment = DirectLoan["installments"][number];

const sisaCicilan = (row: Installment): number =>
  row.principal + row.interest - row.paid;

/** The installments as folder slots, colored and worded by their state. */
function barisMap(rows: Installment[], today: string): BarisMap[] {
  const sorted = [...rows].sort((a, b) => a.seq - b.seq);
  const pertama = sorted.find((row) => row.status === "due");
  return sorted.map((row) => {
    let keadaan: KeadaanSekat = "belum";
    if (row.status === "paid") keadaan = "lunas";
    else if (row.dueDate < today) keadaan = "telat";
    else if (row === pertama) keadaan = "ini";
    return {
      seq: row.seq,
      tanggal: formatHari(row.dueDate),
      jumlah: row.principal + row.interest,
      keadaan,
    };
  });
}

/**
 * The installments after the next one, as a deck of cards: tap the top card
 * to put it at the back (design Peminjam-Rak).
 */
function TumpukCicilan({ rows }: { rows: Installment[] }) {
  const [atas, setAtas] = useState(0);
  if (rows.length === 0) return null;
  const n = rows.length;
  const tampil = Math.min(n, 3);
  const kartuAtas = rows[atas % n];
  return (
    <div className="kartu p tumpuk-wadah">
      <div className="bag">
        <h3 className="j4 j">Cicilan berikutnya</h3>
        <span className="chip">{n} lagi</span>
      </div>
      <div className="tumpuk" style={{ height: 150 + (tampil - 1) * 14 }}>
        {Array.from({ length: tampil }, (_, k) => {
          const row = rows[(atas + k) % n];
          if (!row) return null;
          const depan = k === 0;
          return (
            <button
              key={row.seq}
              type="button"
              className={`tumpuk-kartu warna-${row.seq % 3}`}
              tabIndex={depan ? 0 : -1}
              aria-hidden={!depan}
              aria-label={
                depan
                  ? `Cicilan ${row.seq}, ${formatRupiah(sisaCicilan(row))}, ${formatHari(row.dueDate)}. Ketuk untuk kartu berikutnya.`
                  : undefined
              }
              disabled={!depan || n < 2}
              onClick={() => setAtas((atas + 1) % n)}
              style={{
                zIndex: tampil - k,
                transform: `translateY(${k * 14}px) scale(${1 - k * 0.05})`,
                opacity: 1 - k * 0.22,
              }}
            >
              <span className="kk">Cicilan {row.seq}</span>
              <b className="n">{formatRupiah(sisaCicilan(row))}</b>
              <span className="k">{formatHari(row.dueDate)}</span>
            </button>
          );
        })}
      </div>
      {n > 1 && kartuAtas ? (
        <p className="kk redup">
          Ketuk kartu untuk melihat cicilan sesudahnya.
        </p>
      ) : null}
    </div>
  );
}

/**
 * What is due now, the way to pay it, and the schedule as a folder. Used by
 * the loan on the shelf, and by a late or marked-as-failed one.
 */
function Repayment({
  loan,
  busy,
  run,
  balance,
  onTopUp,
}: {
  loan: DirectLoan;
  busy: string | null;
  run: Run;
  balance: number | null;
  onTopUp?: () => void;
}) {
  const call = useApi();
  const [paying, setPaying] = useState(false);
  const [pilih, setPilih] = useState<number | null>(null);
  const next = nextInstallment(loan.installments);
  const today = todayIso();
  const late = next !== null && (loan.daysLate > 0 || next.dueDate < today);
  const invoice = loan.invoice;
  const due = loan.installments
    .filter((row) => row.status === "due")
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const nextRow = due[0];
  // What is due now: the oldest installment and any late fee.
  const suggested = (next?.amount ?? loan.outstanding) + loan.lateFee;
  const short = balance !== null && balance < suggested;
  const payOnPage = () =>
    run("page", async () => {
      const { origin, pathname } = window.location;
      const created = await call<{ paymentUrl: string }>(
        `/direct-loans/${loan.id}/payments/checkout`,
        { body: { amount: suggested, returnUrl: `${origin}${pathname}` } },
      );
      window.location.assign(created.paymentUrl);
    });
  const pageButton = (primary: boolean) => (
    <button
      type="button"
      className={primary ? "button primary block" : "button block"}
      disabled={busy !== null}
      onClick={payOnPage}
    >
      {busy === "page"
        ? "Membuka…"
        : primary
          ? "Bayar sekarang"
          : "Bayar dari bank atau dompet digital"}
    </button>
  );
  return (
    <>
      {next ? (
        <div className={late ? "kartu p tagihan telat" : "kartu p inv tagihan"}>
          <div className="bag">
            <span className="k">
              {late
                ? "Seharusnya dibayar"
                : invoice
                  ? "Tagihan"
                  : "Cicilan terdekat"}
            </span>
            <span className={late ? "chip c-t" : "chip"}>
              {late
                ? formatHari(next.dueDate)
                : `Jatuh tempo ${formatHari(next.dueDate)}`}
            </span>
          </div>
          <p className="n tagihan-angka">{formatRupiah(suggested)}</p>
          <p className="k">
            {invoice
              ? `Sekali bayar · ${loan.businessName}`
              : `Cicilan ${nextRow?.seq ?? 1} dari ${loan.installments.length} · ${loan.businessName}`}
          </p>
          {loan.lateFee > 0 ? (
            <Rincian
              rows={[
                [invoice ? "Tagihan" : "Cicilan", formatRupiah(next.amount)],
                ["Denda sampai hari ini", formatRupiah(loan.lateFee)],
                ["Total dibayar", formatRupiah(suggested), "total"],
              ]}
            />
          ) : null}
        </div>
      ) : null}
      {balance !== null ? (
        <p className="muted">
          Saldo kamu {formatRupiah(balance)}
          {short ? " · belum cukup untuk pembayaran ini" : ""}.
        </p>
      ) : null}
      {short ? (
        <>
          {pageButton(true)}
          <button type="button" className="link" onClick={onTopUp}>
            Isi saldo dulu
          </button>
        </>
      ) : paying ? (
        <PayForm
          key={suggested}
          loan={loan}
          suggested={suggested}
          busy={busy}
          run={run}
          onDone={() => setPaying(false)}
        />
      ) : (
        <>
          <button
            type="button"
            className="button primary block"
            onClick={() => setPaying(true)}
          >
            {invoice ? "Bayar tagihan" : "Bayar cicilan"}
          </button>
          {pageButton(false)}
        </>
      )}
      <p className="muted small">
        Di halaman pembayaran kamu pilih sendiri caranya: QRIS, transfer bank,
        dompet digital, atau gerai.
      </p>
      <p>
        Sisa yang harus dibayar, sudah termasuk biaya pinjam:{" "}
        <strong>{formatRupiah(loan.outstanding)}</strong>
      </p>
      {invoice ? (
        <p className="muted small">
          Setelah {invoice.buyerName} membayar fakturmu, lunasi di sini. Boleh
          lebih cepat dari jatuh tempo.
        </p>
      ) : null}
      {invoice ? null : <TumpukCicilan rows={due.slice(1)} />}
      {invoice || loan.installments.length < 2 ? null : (
        <div className="kartu p rak-map">
          <h3 className="j4 j">Map cicilan</h3>
          <p className="kk redup">
            Satu sekat untuk tiap cicilan. Geser untuk memutar, ketuk nomor
            untuk melihat isinya.
          </p>
          <Map3D
            judul={loan.businessName}
            rows={barisMap(loan.installments, today)}
            pilih={pilih}
            onPilih={setPilih}
          />
          <LegendaMap />
        </div>
      )}
      <MapSekat
        skema={skemaOf(loan.product)}
        nama={loan.businessName}
        buka={invoice !== null}
        rata
      >
        <JadwalSekat
          installments={loan.installments}
          today={today}
          sekali={invoice !== null}
        />
      </MapSekat>
    </>
  );
}

/** What keeps happening while a payment stays late (design Peminjam-Telat). */
function KalauTerusTelat() {
  return (
    <div className="kartu p">
      <h3 className="j4 j">Kalau terus telat</h3>
      <ul className="akibat">
        <li>
          Denda bertambah tiap hari, paling banyak {percent(LATE_FEE.capBps)}{" "}
          dari pinjaman.
        </li>
        <li>Pengajuan baru ditunda sampai lunas.</li>
        <li>
          Lewat {DEFAULT_DAYS} hari, pinjaman ditandai macet dan pendana diberi
          tahu.
        </li>
      </ul>
    </div>
  );
}

export function RepayingCard({
  loan,
  busy,
  run,
  balance = null,
  onTopUp,
}: {
  loan: DirectLoan;
  busy: string | null;
  run: Run;
  balance?: number | null;
  onTopUp?: () => void;
}) {
  // Before the first payment, say where the money went, whatever is left of it.
  const justPaidOut =
    balance !== null && loan.installments.every((row) => row.paid === 0);
  const next = nextInstallment(loan.installments);
  const late =
    loan.daysLate > 0 || (next !== null && next.dueDate < todayIso());
  return (
    <section className="task" data-zona="uang">
      {late ? (
        <div className="awas" role="status">
          <Ikon nama="awas" />
          <div>
            <p className="b">
              {loan.daysLate > 0
                ? `Telat ${loan.daysLate} hari`
                : loan.invoice
                  ? "Pembayaran belum masuk"
                  : "Cicilan belum masuk"}
            </p>
            <p className="k">
              Denda sampai hari ini {formatRupiah(loan.lateFee)}, dan bertambah
              tiap hari. Bayar sekarang supaya tidak membesar.
            </p>
          </div>
        </div>
      ) : null}
      {justPaidOut ? <Stamp>Berjalan</Stamp> : null}
      <h2 className="visually-hidden">
        {loan.invoice
          ? late
            ? "Pembayaran terlambat"
            : "Bayar sekaligus"
          : late
            ? "Cicilan terlambat"
            : "Cicilan berikutnya"}
      </h2>
      {justPaidOut ? (
        <p className="notice success">
          Dana {formatRupiah(loan.amount)} sudah cair ke saldo kamu. Bayar
          supplier atau tarik ke rekeningmu di bagian saldo di bawah.
        </p>
      ) : null}
      <Repayment
        loan={loan}
        busy={busy}
        run={run}
        balance={balance}
        onTopUp={onTopUp}
      />
      {late ? <KalauTerusTelat /> : null}
    </section>
  );
}

export function DefaultedCard({
  loan,
  busy,
  run,
  balance = null,
  onTopUp,
}: {
  loan: DirectLoan;
  busy: string | null;
  run: Run;
  balance?: number | null;
  onTopUp?: () => void;
}) {
  return (
    <section className="task" data-zona="uang">
      <div className="awas" role="status">
        <Ikon nama="awas" />
        <div>
          <p className="b">
            {loan.invoice ? "Pembayaran" : "Cicilan"} sudah lewat{" "}
            {loan.daysLate} hari
          </p>
          <p className="k">
            Pinjaman ini ditandai macet, dan pengajuan baru belum bisa diterima
            sampai sisa pinjaman dilunasi.
          </p>
        </div>
      </div>
      <Stamp tone="bad">Macet</Stamp>
      <h2 className="j3 j">Pembayaran terlambat</h2>
      <Repayment
        loan={loan}
        busy={busy}
        run={run}
        balance={balance}
        onTopUp={onTopUp}
      />
    </section>
  );
}

/** A loan paid off: a receipt with a stamp (designs Peminjam-Lunas, Bukti-Lunas). */
export function RepaidCard({
  loan,
  onNew,
}: {
  loan: DirectLoan;
  onNew: () => void;
}) {
  const n = loan.installments.length;
  const invoice = loan.invoice !== null;
  const hitung = !invoice && n > 0;
  return (
    <section className="task">
      <Stamp tone="done">Lunas</Stamp>
      <h2 className="j3 j">Pinjaman lunas</h2>
      <p className="redup">
        {invoice
          ? "Tagihan sudah dibayar penuh."
          : hitung
            ? `Semua ${n} cicilan sudah dibayar.`
            : "Pinjaman sudah dibayar penuh."}{" "}
        Kamu sudah mengembalikan {formatRupiah(loan.totalDue)} untuk pinjaman{" "}
        {formatRupiah(loan.amount)}.
      </p>
      <div className="struk bukti">
        <div className="bag">
          <span className="kk redup">Bukti lunas</span>
          <span className="stempel" aria-hidden="true">
            LUNAS
          </span>
        </div>
        <Rincian
          rows={[
            ["Pinjaman", loan.businessName],
            ["Pokok", formatRupiah(loan.amount)],
            ...(!hitung
              ? []
              : ([["Cicilan", `${n} dari ${n}`]] as Array<[string, string]>)),
            ["Mulai", formatDay(loan.createdAt)],
            ["Nomor bukti", loan.id.slice(0, 8).toUpperCase()],
            ["Total dibayar", formatRupiah(loan.totalDue), "total"],
          ]}
        />
      </div>
      <button type="button" className="button primary block" onClick={onNew}>
        Lihat rak
      </button>
      {n > 0 ? (
        <MapSekat skema={skemaOf(loan.product)} nama={loan.businessName} rata>
          <JadwalSekat
            installments={loan.installments}
            today={todayIso()}
            sekali={invoice}
          />
        </MapSekat>
      ) : null}
    </section>
  );
}

/** Loans that are over, kept on the shelf as closed maps. Only what the API returned. */
export function RakSelesai({ loans }: { loans: DirectLoan[] }) {
  const done = loans.filter((loan) => loan.status === "repaid");
  if (done.length === 0) return null;
  return (
    <section className="task" aria-labelledby="selesai">
      <h2 id="selesai" className="j4 j">
        Selesai
      </h2>
      <ul className="rak">
        {done.map((loan) => (
          <li key={loan.id}>
            <MapSekat skema={skemaOf(loan.product)} nama={loan.businessName}>
              <p>
                <strong>Lunas.</strong> Kamu mengembalikan{" "}
                {formatRupiah(loan.totalDue)} untuk pinjaman{" "}
                {formatRupiah(loan.amount)}.
              </p>
              <p className="muted small">
                Diajukan {formatDay(loan.createdAt)}
              </p>
            </MapSekat>
          </li>
        ))}
      </ul>
    </section>
  );
}

const REFUSAL: Record<NonNullable<DirectLoan["rejectReason"]>, string> = {
  ARREARS:
    "Ada pinjaman di tempat lain yang pembayarannya macet. Selesaikan dulu, lalu ajukan lagi.",
  DEFAULTED:
    "Ada pinjaman sebelumnya yang ditandai macet. Lunasi dulu sebelum mengajukan lagi.",
  ANOMALY:
    "Data rekening ini tidak bisa dipakai: pemiliknya tidak cocok, atau rekeningnya sudah dipakai usaha lain.",
  GRADE_D: "Hasil penilaian pemasukanmu belum memenuhi syarat pinjaman.",
  DSCR_TOO_LOW:
    "Pemasukan bersihmu belum cukup untuk cicilan pinjaman sebesar ini. Coba jumlah lebih kecil atau waktu lebih panjang.",
  BELOW_MINIMUM:
    "Pemasukan usahamu belum cukup untuk pinjaman paling kecil, Rp2 juta.",
  SELLER_MISMATCH:
    "Nama penjual di faktur tidak sama dengan nama pemilik rekening.",
  INVOICE_PAID: "Faktur ini sudah dibayar, jadi tidak bisa dicairkan.",
  INVOICE_TERM:
    "Faktur harus jatuh tempo 30 sampai 180 hari lagi. Pakai faktur lain.",
  BUYER_UNPROVEN:
    "Pembeli di faktur ini belum cukup sering membayar ke rekeningmu. Minimal 2 kali dalam 6 bulan.",
  GRADE_TOO_LOW:
    "Nilai usahamu belum cukup untuk pencairan faktur. Kamu masih bisa mencoba pinjaman biasa.",
  QRIS_REQUIRED: `Usahamu belum menerima pembayaran QRIS selama ${QRIS_MONTHS} bulan. Ajukan lagi setelah genap ${QRIS_MONTHS} bulan.`,
  BUYER_DENIED: "Pembeli menyatakan faktur ini tidak benar.",
  UNFILLED: `Pendanaan tidak terpenuhi dalam ${FUNDING_DAYS} hari.`,
};

/** Reasons that read differently when an invoice is what was refused. */
const INVOICE_REFUSAL: Partial<
  Record<NonNullable<DirectLoan["rejectReason"]>, string>
> = {
  GRADE_D: "Hasil penilaian usahamu belum memenuhi syarat.",
  DSCR_TOO_LOW:
    "Dengan pinjaman lain yang sedang kamu bayar, faktur ini belum cukup untuk menutupnya.",
  BELOW_MINIMUM:
    "70% dari faktur ini masih di bawah Rp25 juta, jumlah paling kecil untuk tagihan.",
};

export function RejectedCard({
  loan,
  onNew,
}: {
  loan: DirectLoan;
  onNew: () => void;
}) {
  return (
    <section className="task">
      <div className="awas">
        <Ikon nama="info" />
        <div>
          <h2 className="j4 j">Belum bisa disetujui</h2>
          <p className="k">
            {(loan.product === "invoice" && loan.rejectReason
              ? INVOICE_REFUSAL[loan.rejectReason]
              : undefined) ?? REFUSAL[loan.rejectReason ?? "GRADE_D"]}
          </p>
        </div>
      </div>
      <p className="redup">
        {loan.product === "invoice"
          ? "Kamu bisa mengajukan lagi dengan faktur lain. Tidak ada biaya apa pun."
          : "Kamu bisa mengajukan lagi setelah pemasukan usahamu lebih stabil. Tidak ada biaya apa pun."}
      </p>
      <button type="button" className="button primary block" onClick={onNew}>
        Ajukan lagi
      </button>
    </section>
  );
}
