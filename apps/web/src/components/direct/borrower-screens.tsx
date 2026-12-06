"use client";

import {
  buildSchedule,
  PAYOUT_DESTINATION_CODES,
  PAYOUT_DESTINATIONS,
} from "@lokartha/shared";
import Link from "next/link";
import {
  createContext,
  type PointerEvent,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from "react";
import { Ikon, type NamaIkon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
import {
  type BarisMap,
  type KeadaanSekat,
  LegendaMap,
  Map3D,
} from "@/components/d/map-3d";
import { useToast } from "@/components/d/toast";
import { nextInstallment } from "@/lib/borrower";
import { buatCerita, JENIS_USAHA, LAMA_USAHA } from "@/lib/cerita-usaha";
import {
  AMOUNT,
  type DirectLoan,
  INVOICE_CLOSES_DAYS,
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

/* ------------------------------------------------------------ the frame */

/**
 * What the page adds around a borrower screen: an error above, the saldo or
 * finished loans below. Set by the borrower page; empty in previews.
 */
export const BingkaiCtx = createContext<{
  atas?: ReactNode;
  bawah?: ReactNode;
}>({});

/**
 * One borrower screen as the design draws it: the title and line in the sky,
 * the content on the sheet, and the main button pinned to the bottom.
 */
function Bingkai({
  judul,
  sub,
  langkah,
  daisy,
  aksi,
  onKembali,
  kanan,
  hias,
  polos = false,
  children,
}: {
  judul: ReactNode;
  sub?: ReactNode;
  langkah?: 1 | 2 | 3;
  daisy?: boolean;
  aksi?: ReactNode;
  /** A screen opened from the Rak (the map, paying): back to the Rak. */
  onKembali?: () => void;
  kanan?: ReactNode;
  hias?: "matahari" | "pesawat" | "awan" | "kilau" | "polos";
  /** Leave out the shared notices and saldo below (a screen of its own). */
  polos?: boolean;
  children: ReactNode;
}) {
  const ctx = useContext(BingkaiCtx);
  const atas = ctx.atas;
  const bawah = polos ? null : ctx.bawah;
  return (
    <Layar
      peran="peminjam"
      judul={judul}
      sub={sub}
      {...(onKembali ? { onKembali } : {})}
      {...(kanan ? { kanan } : {})}
      {...(hias ? { hias } : {})}
      {...(langkah ? { langkah } : {})}
      {...(daisy ? { daisy } : {})}
      {...(aksi ? { aksi } : {})}
    >
      <div className="isi-tumpuk borrower">
        {atas}
        {children}
        {bawah}
      </div>
    </Layar>
  );
}

/** A row with a round icon, a bold line and a quiet line (design `.li`). */
function Li({
  ikon,
  warna = "",
  judul,
  ket,
  ujung,
}: {
  ikon: NamaIkon | ReactNode;
  warna?: "" | "l" | "d" | "r" | "t" | "n";
  judul: ReactNode;
  ket?: ReactNode;
  ujung?: ReactNode;
}) {
  return (
    <div className="li">
      <span className={warna ? `ico ${warna}` : "ico"} aria-hidden="true">
        {typeof ikon === "string" ? <Ikon nama={ikon as NamaIkon} /> : ikon}
      </span>
      <span className="t">
        <b>{judul}</b>
        {ket ? <span>{ket}</span> : null}
      </span>
      {ujung}
    </div>
  );
}

/** Label on the left, value on the right (design `.bar`). */
function Bar({ kiri, kanan }: { kiri: ReactNode; kanan: ReactNode }) {
  return (
    <div className="bar">
      <span>{kiri}</span>
      <span>{kanan}</span>
    </div>
  );
}

/** A spinning ring, for steps still running. */
function Putar() {
  return <span className="putar-muat" aria-hidden="true" />;
}

/* ------------------------------------------------------------ getting ready */

/**
 * Before the first request (design Peminjam-Baru): an empty shelf and what is
 * left to get ready. Every status comes from the system.
 */
export function MulaiLangkah({
  identitas,
  pengingat,
  onPilih,
}: {
  identitas: "pending" | "verified" | "failed";
  /** Telegram reminders linked; null while not offered. */
  pengingat: boolean | null;
  onPilih?: (langkah: "identitas" | "rekening" | "pengingat") => void;
}) {
  const lolos = identitas === "verified";
  const langkah = [
    {
      kunci: "identitas" as const,
      judul: "Cek identitas",
      ket: lolos
        ? "Sudah lolos"
        : identitas === "failed"
          ? "Perlu diulang"
          : "KTP dan foto wajah",
      selesai: lolos,
      bisa: !lolos,
    },
    {
      kunci: "rekening" as const,
      judul: "Hubungkan rekening usaha",
      ket: lolos ? "Saat kamu mengajukan" : "Setelah cek identitas",
      selesai: false,
      bisa: lolos,
    },
    ...(pengingat === null
      ? []
      : [
          {
            kunci: "pengingat" as const,
            judul: "Sambungkan pengingat",
            ket: pengingat ? "Sudah tersambung" : "Opsional",
            selesai: pengingat,
            bisa: !pengingat,
          },
        ]),
  ];
  const n = langkah.length;
  const selesai = langkah.filter((l) => l.selesai).length;
  return (
    <Bingkai
      judul="Selamat datang"
      sub={`${n - selesai === 1 ? "Satu" : n - selesai === 2 ? "Dua" : "Tiga"} langkah lagi sebelum bisa mengajukan.`}
    >
      <div className="kartu baru-kartu">
        <div className="langit baru-langit">
          <img className="awan" src="/d/awan-1.svg" alt="" />
          <img className="ilus" src="/d/ilus-warung.svg" alt="" />
        </div>
        <div className="baru-isi">
          <h2 className="j j3">Rakmu masih kosong</h2>
          <p className="redup">
            Begitu pinjaman pertama cair, map cicilannya muncul di sini.
          </p>
          <div className="baru-prog">
            <div className="prog" aria-hidden="true">
              <i style={{ width: `${(selesai / n) * 100}%` }} />
            </div>
            <b className="k">
              {selesai}/{n}
            </b>
          </div>
        </div>
      </div>
      <div className="kartu baru-langkah">
        {langkah.map((l, i) => (
          <button
            key={l.kunci}
            type="button"
            className="li"
            disabled={!l.bisa || !onPilih}
            onClick={() => onPilih?.(l.kunci)}
          >
            <span className={l.selesai ? "bul selesai" : "bul"}>
              {l.selesai ? <Ikon nama="centang" /> : i + 1}
            </span>
            <span className="t">
              <b>{l.judul}</b>
              <span>{l.ket}</span>
            </span>
            <span
              className={l.selesai ? "chip c-r" : l.bisa ? "chip c-l" : "chip"}
            >
              {l.selesai ? "Selesai" : l.bisa ? "Mulai" : "Nanti"}
            </span>
          </button>
        ))}
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          Belum punya QRIS {QRIS_MONTHS} bulan? Kamu tetap bisa menyiapkan akun
          sekarang.
        </span>
      </p>
    </Bingkai>
  );
}

/** The ID card from the design, tilting under a finger. Decoration only. */
function KartuKtp() {
  const [m, setM] = useState({ x: 6, y: -10 });
  const miring = (event: PointerEvent<HTMLDivElement>) => {
    const r = event.currentTarget.getBoundingClientRect();
    setM({
      y: ((event.clientX - r.left) / r.width - 0.5) * 30,
      x: -((event.clientY - r.top) / r.height - 0.5) * 20,
    });
  };
  return (
    <div
      className="ktp-wadah"
      aria-hidden="true"
      onPointerMove={miring}
      onPointerLeave={() => setM({ x: 6, y: -10 })}
    >
      <div
        className="ktp"
        style={
          {
            transform: `rotateX(${m.x.toFixed(1)}deg) rotateY(${m.y.toFixed(1)}deg)`,
            "--kilau": `${(50 + m.y * 3).toFixed(0)}%`,
          } as React.CSSProperties
        }
      >
        <div className="ktp-atas">
          <b className="k">KARTU IDENTITAS</b>
          <span className="ktp-chip" />
        </div>
        <div className="ktp-badan">
          <span className="ktp-foto">
            <Ikon nama="orang" />
          </span>
          <div className="ktp-garis">
            <i />
            <i />
            <i />
          </div>
        </div>
      </div>
      <p className="kk redup">Gerakkan jari di atas kartu</p>
    </div>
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
  const gagal = status === "failed";
  const mulai = (
    <button
      type="button"
      className="button primary btn btn-lebar"
      disabled={busy !== null}
      onClick={onStart}
    >
      {busy === "identity"
        ? "Membuka…"
        : gagal
          ? "Ulangi cek identitas"
          : "Mulai cek identitas"}
    </button>
  );
  const isi = (
    <>
      {gagal ? (
        <div className="awas" role="alert">
          <Ikon nama="awas" />
          <div>
            <p className="b">Pengecekan belum berhasil</p>
            <p className="k">
              Foto KTP atau wajah belum terbaca. Foto ulang di tempat terang,
              tanpa pantulan cahaya.
            </p>
          </div>
        </div>
      ) : (
        <KartuKtp />
      )}
      <div className="kartu p">
        <Li
          ikon="dokumen"
          warna="l"
          judul="Foto KTP"
          ket="Pastikan tulisan terbaca jelas"
        />
        <Li
          ikon="orang"
          warna="d"
          judul="Foto wajah"
          ket="Ikuti petunjuk di layar, kurang dari 1 menit"
        />
      </div>
      <p className="info">
        <Ikon nama="tameng" />
        <span>
          Pemeriksaan dilakukan oleh penyedia cek identitas. Lokartha hanya
          menerima hasilnya: lolos atau tidak.
        </span>
      </p>
      <details className="kartu p lipat">
        <summary className="b">Kenapa perlu?</summary>
        <p className="k redup">
          {side === "lender"
            ? "Cek identitas memastikan setiap peminjam dan pendana orang yang nyata. Setelah lolos, kamu bisa mendanai."
            : "Pendana mendanai usahamu dengan uang mereka sendiri. Cek identitas memastikan setiap peminjam dan pendana orang yang nyata."}
        </p>
      </details>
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
          className="button btn btn-garis btn-lebar"
          disabled={busy !== null}
          onClick={onDemo}
        >
          {busy === "identity-demo" ? "Mengisi…" : "Pakai KTP contoh (demo)"}
        </button>
      ) : null}
    </>
  );
  if (side === "lender") {
    return (
      <section className="task isi-tumpuk rapat">
        <h2 className="j j3">Cek identitas</h2>
        <p className="redup">
          Supaya semua orang di Lokartha terbukti nyata, sebelum kamu bisa
          mendanai.
        </p>
        {isi}
        {mulai}
      </section>
    );
  }
  return (
    <Bingkai
      judul="Cek identitas"
      sub="Supaya pendana tahu peminjamnya orang nyata."
      langkah={1}
      aksi={mulai}
    >
      {isi}
    </Bingkai>
  );
}

/**
 * Step 3 of getting ready (design Onb-Telegram). Only the reminders the
 * system really sends are listed.
 */
export function PengingatLangkah({
  busy,
  onSambung,
  onLewati,
}: {
  busy: boolean;
  onSambung: () => void;
  onLewati: () => void;
}) {
  return (
    <Bingkai
      judul="Pengingat cicilan"
      sub="Dapat kabar kalau cicilan telat. Boleh dilewati."
      langkah={3}
      aksi={
        <>
          <button
            type="button"
            className="button primary btn btn-lebar"
            disabled={busy}
            onClick={onSambung}
          >
            <Ikon nama="telegram" />
            Sambungkan Telegram
          </button>
          <button
            type="button"
            className="button btn btn-garis btn-lebar"
            onClick={onLewati}
          >
            Lewati
          </button>
        </>
      }
    >
      <div className="langit tg-langit">
        <img className="awan" src="/d/awan-1.svg" alt="" />
        <div className="pesawat tg-pesawat" aria-hidden="true">
          <img src="/d/pesawat.svg" alt="" />
        </div>
        <div className="melayang tg-gelembung" aria-hidden="true">
          <p className="kk redup b">Lokartha · Telegram</p>
          <p className="k">
            Cicilan usahamu sudah telat 1 hari. Bayar dari aplikasi supaya denda
            berhenti bertambah.
          </p>
        </div>
      </div>
      <div className="kartu p rapat">
        <Li
          ikon="awas"
          warna="t"
          judul="Kalau cicilan telat"
          ket="Satu pesan tiap hari, selama 7 hari pertama"
        />
        <Li
          ikon="tameng"
          warna="r"
          judul="Hanya pengingat"
          ket="Bisa dimatikan kapan saja dari Akun"
        />
      </div>
      <p className="muted small">
        Telegram akan terbuka. Tekan Start di sana, lalu kembali ke halaman ini.
      </p>
    </Bingkai>
  );
}

/** What is read and what is not (design Onb-DataUsaha). */
function YangDibaca({ invoice }: { invoice: boolean }) {
  return (
    <div className="kisi2">
      <div className="kartu p kecil">
        <span className="chip c-r">Yang dibaca</span>
        <p className="k">
          Mutasi 6 bulan terakhir dan riwayat QRIS
          {invoice ? ", serta fakturmu" : ""}
        </p>
      </div>
      <div className="kartu p kecil">
        <span className="chip c-t">Tidak dibaca</span>
        <p className="k">
          Kata sandi, data di luar usaha, dan uangmu tidak bisa dipindah
        </p>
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
  sites,
  progress,
  portal,
}: {
  product: DirectLoan["product"];
  demo: boolean;
  connect: boolean;
  busy: string | null;
  onSimulate: (bank: string) => void;
  onConnect: (links: { bank: string; qris: string }) => void;
  onBack: () => void;
  /** Where the borrower copies the data links from; shown when `connect`. */
  sites?: { bank: string; qris: string } | null;
  /** Which of the two sources have arrived. */
  progress?: SumberData;
  /** The verification portal: the main way without links, a small option beside them. */
  portal?: {
    onOpen: (kind: keyof SumberData) => void;
    onCheck: () => void;
  };
}) {
  const [agreed, setAgreed] = useState(false);
  const [links, setLinks] = useState({ bank: "", qris: "" });
  const [sending, setSending] = useState<(keyof SumberData)[]>(["bank"]);
  const locked = busy !== null || !agreed;
  const ready = (sumber: keyof SumberData) =>
    links[sumber].trim() !== "" && progress?.[sumber] !== "received";
  const next: keyof SumberData =
    progress?.bank === "received" ? "qris" : "bank";
  if (connect && busy === "connect") return <MembacaLink kinds={sending} />;
  return (
    <Bingkai
      judul="Hubungkan data usahamu"
      sub="Rekening bank dan penjualan QRIS, satu per satu."
      langkah={2}
      {...(connect
        ? {
            aksi: (
              <button
                type="button"
                className="button primary btn btn-lebar"
                disabled={locked || !(ready("bank") || ready("qris"))}
                onClick={() => {
                  const kirim = (["bank", "qris"] as const).filter(ready);
                  setSending(kirim);
                  onConnect({
                    bank: ready("bank") ? links.bank.trim() : "",
                    qris: ready("qris") ? links.qris.trim() : "",
                  });
                  setLinks({ bank: "", qris: "" });
                }}
              >
                {busy === "connect"
                  ? "Membaca data…"
                  : ready("bank") && ready("qris")
                    ? "Baca kedua data"
                    : ready("bank")
                      ? progress?.qris === "received"
                        ? "Kirim link"
                        : "Hitung dengan rekening saja"
                      : "Kirim link QRIS"}
              </button>
            ),
          }
        : portal
          ? {
              aksi: (
                <button
                  type="button"
                  className="button primary btn btn-lebar"
                  disabled={locked}
                  onClick={() => portal.onOpen(next)}
                >
                  {busy === "connect" ? "Membuka…" : TOMBOL_SUMBER[next]}
                </button>
              ),
            }
          : {})}
    >
      <YangDibaca invoice={product === "invoice"} />
      <label className="cek">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        Saya setuju Lokartha membaca mutasi rekening 6 bulan, penjualan QRIS
        {product === "invoice" ? ", faktur," : ""} dan riwayat pinjaman saya,
        hanya untuk menilai pengajuan ini.
      </label>
      {connect ? (
        <>
          <TempelLink
            sites={sites ?? null}
            progress={progress ?? null}
            links={links}
            disabled={busy !== null}
            onLink={(sumber, nilai) =>
              setLinks((lama) => ({ ...lama, [sumber]: nilai }))
            }
          />
          {portal ? (
            <button
              type="button"
              className="link k redup"
              disabled={locked}
              onClick={() => portal.onOpen(next)}
            >
              Atau sambungkan lewat halaman {next === "bank" ? "bank" : "QRIS"}
            </button>
          ) : null}
        </>
      ) : portal ? (
        <div className="kartu p">
          <h2>Dua data yang dibaca</h2>
          <ul>
            {(["bank", "qris"] as const).map((sumber) => (
              <li key={sumber}>
                <b>{NAMA_SUMBER[sumber]}</b>:{" "}
                {STATUS_SUMBER[progress?.[sumber] ?? "none"]}
              </li>
            ))}
          </ul>
          <p className="k redup">
            Halaman bank terbuka di tab baru. Kata sandimu tidak pernah sampai
            ke kami. Setelah selesai, kembali ke sini.
          </p>
          <button
            type="button"
            className="link"
            disabled={busy !== null}
            onClick={portal.onCheck}
          >
            Periksa lagi
          </button>
        </div>
      ) : null}
      {connect || portal ? null : (
        <>
          <div className="bag">
            <h2>Pilih sumber data</h2>
          </div>
          <ul className="kartu daftar-bank">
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
                      <span>Rekening bank usaha</span>
                    </span>
                    <span className="chip c-d">Simulasi</span>
                  </button>
                ) : (
                  <span className="li mati">
                    <span className="ico" aria-hidden="true">
                      <Ikon nama="bank" />
                    </span>
                    <span className="t">
                      <b>{bank}</b>
                      <span>Belum tersedia</span>
                    </span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {demo && !connect && !portal ? (
        <p className="k redup">
          Pilihan bertanda simulasi membuka bank tiruan: kamu masuk di situs
          bank itu, mengatur datanya, lalu mengizinkan Lokartha membacanya.
        </p>
      ) : null}
      <p className="k redup">
        Persetujuan diminta setiap kali data dibaca. Kamu bisa memutus hubungan
        kapan saja dari Akun.
      </p>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onBack}
      >
        Kembali
      </button>
    </Bingkai>
  );
}

/** Where each source proven on the portal stands. */
export type SumberData = Record<
  "bank" | "qris",
  "none" | "waiting" | "received" | "failed"
>;

const NAMA_SUMBER = { bank: "Rekening bank", qris: "Penjualan QRIS" } as const;
const TOMBOL_SUMBER = {
  bank: "Hubungkan rekening bank",
  qris: "Hubungkan data QRIS",
} as const;
const STATUS_SUMBER = {
  none: "belum dihubungkan",
  waiting: "menunggu hasil",
  received: "sudah diterima",
  failed: "belum berhasil, coba lagi",
} as const;

/** The two links a borrower pastes: the bank statement and the QRIS sales. */
export interface DataLinks {
  link: string;
  qrisLink: string;
}

/** A pasted value that looks like a web link. */
const tampakLink = (nilai: string): boolean =>
  /^https:\/\/\S+$/i.test(nilai.trim());

/**
 * One card per data source: three short steps (open, copy, paste) and the
 * field to paste into. Both can be filled; they are read at the same time.
 */
function TempelLink({
  sites,
  progress,
  links,
  disabled,
  onLink,
}: {
  sites: { bank: string; qris: string } | null;
  progress: SumberData | null;
  links: Record<keyof SumberData, string>;
  disabled: boolean;
  onLink: (kind: keyof SumberData, link: string) => void;
}) {
  const tempel = async (sumber: keyof SumberData) => {
    try {
      onLink(sumber, (await navigator.clipboard.readText()).trim());
    } catch {
      document.getElementById(`tempel-${sumber}`)?.focus();
    }
  };
  return (
    <div className="tl">
      <p className="k redup">
        Tempel keduanya sekaligus supaya dibaca bersamaan. Link berlaku 15 menit
        sejak dibuat.
      </p>
      {(["bank", "qris"] as const).map((sumber) => {
        const site = sites?.[sumber];
        const masuk = progress?.[sumber] === "received";
        const nilai = links[sumber];
        const terisi = nilai.trim() !== "";
        const wajar = tampakLink(nilai);
        return (
          <section
            key={sumber}
            className={`kartu tl-kartu${masuk ? " tl-selesai" : ""}`}
            aria-labelledby={`tl-judul-${sumber}`}
          >
            <header className="tl-kepala">
              <span className={masuk ? "ico r" : "ico l"} aria-hidden="true">
                <Ikon nama={masuk ? "centang" : sumber} />
              </span>
              <span className="t">
                <b id={`tl-judul-${sumber}`}>{NAMA_SUMBER[sumber]}</b>
                <span>
                  {sumber === "bank"
                    ? "Mutasi rekening usahamu"
                    : "Penjualan lewat QRIS"}
                </span>
              </span>
              <span
                className={masuk ? "chip c-r" : wajar ? "chip c-l" : "chip"}
              >
                {masuk ? "Sudah masuk" : wajar ? "Siap dikirim" : "Belum diisi"}
              </span>
            </header>
            {masuk ? null : (
              <>
                <ol className="tl-langkah">
                  <li>
                    {site ? (
                      <a href={site} target="_blank" rel="noopener noreferrer">
                        Buka situs {sumber === "bank" ? "bank" : "QRIS"}
                      </a>
                    ) : (
                      "Buka situsnya"
                    )}{" "}
                    dan masuk
                  </li>
                  <li>Salin “Link untuk dibagikan”</li>
                  <li>Tempel di kolom ini</li>
                </ol>
                <div className="tl-isian">
                  <input
                    id={`tempel-${sumber}`}
                    className="inp s"
                    type="url"
                    inputMode="url"
                    autoComplete="off"
                    spellCheck={false}
                    aria-label={`Link data ${NAMA_SUMBER[sumber].toLowerCase()}`}
                    aria-invalid={terisi && !wajar}
                    placeholder="https://…"
                    value={nilai}
                    disabled={disabled}
                    onChange={(event) => onLink(sumber, event.target.value)}
                  />
                  <button
                    type="button"
                    className="tl-aksi"
                    disabled={disabled}
                    onClick={() =>
                      terisi ? onLink(sumber, "") : tempel(sumber)
                    }
                  >
                    <Ikon nama={terisi ? "tutup" : "salin"} />
                    {terisi ? "Hapus" : "Tempel"}
                  </button>
                </div>
                {terisi && !wajar ? (
                  <p className="bantu tl-salah" role="alert">
                    Ini belum terlihat seperti link. Linknya diawali https://
                  </p>
                ) : null}
              </>
            )}
          </section>
        );
      })}
    </div>
  );
}

/** Seconds since it first showed, ticking every second. */
function useDetik(): number {
  const [detik, setDetik] = useState(0);
  useEffect(() => {
    const mulai = Date.now();
    const id = window.setInterval(
      () => setDetik(Math.floor((Date.now() - mulai) / 1000)),
      1000,
    );
    return () => window.clearInterval(id);
  }, []);
  return detik;
}

/** The stops a pasted link goes through, with when each starts (seconds). */
function alurBaca(kind: keyof SumberData) {
  return [
    {
      dari: 0,
      ikon: kind === "bank" ? "bank" : "qris",
      simpul: "Situs",
      judul: "Link dibuka lewat sambungan terenkripsi",
      ket: "Pemeriksa independen membuka link-mu seperti browser, lewat HTTPS. Kata sandimu tidak ikut.",
    },
    {
      dari: 2,
      ikon: "tameng",
      simpul: "Pemeriksa",
      judul: "Dibaca di ruang tertutup",
      ket: "Pembacaan berjalan di perangkat khusus yang tidak bisa diutak-atik, jadi hasilnya tidak bisa dipalsukan.",
    },
    {
      dari: 5,
      ikon: "centang",
      simpul: "Bukti",
      judul: "Ditandatangani sebagai bukti",
      ket: "Pemeriksa menandatangani bahwa data ini asli dari situsnya dan tidak diubah di jalan.",
    },
    {
      dari: 8,
      ikon: "dokumen",
      simpul: "Lokartha",
      judul: "Bukti kami periksa",
      ket: "Kami cek tanda tangannya, bahwa bukti ini untuk pengajuanmu, dan masih baru.",
    },
    {
      dari: 11,
      ikon: "kirim",
      simpul: "Catatan",
      judul: "Hanya hasil penilaian yang disimpan",
      ket: "Data mentahmu dibuang. Saat kamu menerima tawaran, hanya sidik jari hasil penilaian yang dicatat di buku catatan publik yang tidak bisa diubah, tanpa data pribadi.",
    },
  ] as const;
}

/**
 * Shown while pasted links are read: how the link travels, step by step. The
 * server answers once, at the end, so the stops follow the clock; the
 * seconds are real. Several sources are read at the same time.
 */
function MembacaLink({ kinds }: { kinds: (keyof SumberData)[] }) {
  const detik = useDetik();
  const alur = alurBaca(kinds[0] ?? "bank");
  const aktif = alur.reduce((a, t, i) => (detik >= t.dari ? i : a), 0);
  const nama = kinds
    .map((sumber) => (sumber === "bank" ? "rekening" : "QRIS"))
    .join(" dan ");
  return (
    <Bingkai
      judul={`Membaca data ${nama}`}
      sub={`Sudah ${detik} detik. Biasanya 5 sampai 20 detik.`}
      langkah={2}
      aksi={
        <button type="button" className="button btn btn-lebar" disabled>
          Sedang membaca data…
        </button>
      }
    >
      <div className="kartu p zk" aria-live="polite" aria-busy="true">
        <ol className="zk-peta" aria-hidden="true">
          {alur.map((item, i) => (
            <li
              key={item.simpul}
              className={
                i < aktif
                  ? "zk-simpul sudah"
                  : i === aktif
                    ? "zk-simpul kini"
                    : "zk-simpul"
              }
            >
              <span className="zk-bulat">
                <Ikon nama={item.ikon} />
              </span>
              <span className="zk-nama">{item.simpul}</span>
            </li>
          ))}
        </ol>
        <ol className="zk-langkah">
          {alur.map((item, i) => (
            <li
              key={item.judul}
              className={i < aktif ? "sudah" : i === aktif ? "kini" : "nanti"}
            >
              <span className="zk-tanda" aria-hidden="true">
                {i < aktif ? (
                  <Ikon nama="centang" />
                ) : i === aktif ? (
                  <Putar />
                ) : (
                  i + 1
                )}
              </span>
              <span className="zk-isi">
                <b>{item.judul}</b>
                {i <= aktif ? <span>{item.ket}</span> : null}
              </span>
            </li>
          ))}
        </ol>
        {kinds.length > 1 ? (
          <p className="k redup">Kedua data dibaca bersamaan.</p>
        ) : null}
      </div>
      <p className="k redup">
        Jangan tutup halaman ini. Halaman berpindah sendiri begitu selesai, dan
        kalau gagal, alasannya ditampilkan di sini.
      </p>
    </Bingkai>
  );
}

export function ScoringCard({ invoice = false }: { invoice?: boolean }) {
  const tahap = invoice
    ? [
        "Membaca faktur",
        "Mengecek pembayaran dari pembeli",
        "Menghitung jumlah cair",
      ]
    : ["Membuka rekening", "Memverifikasi data", "Menghitung batas pinjaman"];
  return (
    <Bingkai
      judul={invoice ? "Memeriksa faktur" : "Membaca mutasi"}
      sub="Halaman ini berubah sendiri begitu selesai."
      langkah={2}
      aksi={
        <button type="button" className="button btn btn-lebar" disabled>
          Sedang membaca data
        </button>
      }
    >
      <div className="kartu p" aria-live="polite" aria-busy="true">
        {tahap.map((item) => (
          <Li
            key={item}
            ikon={<Putar />}
            warna="l"
            judul={item}
            ket="Sedang berjalan"
          />
        ))}
      </div>
      <p className="k redup">
        {invoice
          ? "Kami membaca faktur, mengecek pembayaran dari pembeli dan riwayat pinjamanmu, lalu menentukan jumlah cair dan biaya pinjam."
          : "Kami membaca mutasi 6 bulan terakhir, menghitung pemasukan dan pengeluaran, mengecek riwayat pinjaman, lalu menentukan biaya pinjam."}
      </p>
    </Bingkai>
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
    <Bingkai
      judul={invoice ? "Cek faktur dan pemasukan" : "Hubungkan rekening usaha"}
      sub={
        invoice
          ? "Hasilnya menentukan biaya pinjam dan jumlah yang bisa cair."
          : "Kami membaca mutasi untuk menghitung berapa yang bisa kamu pinjam."
      }
      langkah={2}
      {...(available
        ? {
            aksi: (
              <button
                type="button"
                className="button primary btn btn-lebar"
                disabled={busy !== null}
                onClick={onPickBank}
              >
                Pilih bank
              </button>
            ),
          }
        : {})}
    >
      <YangDibaca invoice={invoice} />
      <div className="bag">
        <h2>Yang terjadi</h2>
      </div>
      <div className="kartu p rapat">
        <Li
          ikon="bank"
          warna="l"
          judul="Rekening bank usaha"
          ket={
            invoice
              ? "Kami cek fakturmu di e-Faktur, mutasi rekening bank dan penjualan QRIS 6 bulan terakhir, serta riwayat pinjamanmu."
              : "Kami cek mutasi rekening bank dan penjualan QRIS 6 bulan terakhir serta riwayat pinjamanmu, lalu langsung menilai kelayakanmu."
          }
        />
        <Li
          ikon="tameng"
          warna="r"
          judul="Kata sandi bankmu tidak kami lihat"
          ket="Dan tidak kami simpan"
        />
        <Li
          ikon="mata"
          warna="d"
          judul="Yang dilihat pendana"
          ket={
            invoice
              ? "Ringkasan penilaian usahamu, nama pembeli, jumlah dan tanggal faktur."
              : "Hanya ringkasan penilaian dan rata-rata pemasukanmu."
          }
        />
      </div>
      {available ? null : (
        <div className="awas">
          <Ikon nama="info" />
          <p className="k">
            Pemeriksaan rekening bank belum tersedia saat ini. Coba lagi nanti;
            pengajuanmu aman tersimpan.
          </p>
        </div>
      )}
      {connect ? (
        <div className="followup">
          <p className="k redup">
            Sudah selesai di halaman bank? Halaman ini memeriksa sendiri.
          </p>
          <button
            type="button"
            className="button btn btn-garis btn-k"
            disabled={busy !== null}
            onClick={onRefresh}
          >
            {busy === "refresh" ? "Memeriksa…" : "Periksa lagi"}
          </button>
        </div>
      ) : null}
      <p className="k redup">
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
    </Bingkai>
  );
}

/* ------------------------------------------------------------ asking */

/** Two kinds of loan as two picture cards (design Peminjam-Ajukan). */
export function ChooseProduct({
  onLoan,
  onInvoice,
}: {
  onLoan: () => void;
  /** Left out while invoices cannot be checked. */
  onInvoice?: () => void;
}) {
  return (
    <Bingkai
      judul="Ajukan pinjaman"
      sub="Pilih yang paling pas dengan cara uang masuk ke usahamu."
    >
      <div className="pilih-jenis">
        <button type="button" className="kartu jenis" onClick={onLoan}>
          <span className="jenis-gambar langit-muda">
            <img className="jenis-awan ka" src="/d/awan-1.svg" alt="" />
            <img className="ilus" src="/d/ilus-warung.svg" alt="" />
          </span>
          <span className="jenis-isi">
            <span className="jenis-judul">
              <b className="j j4">Untuk kebutuhan usaha</b>
              <span className="panah" aria-hidden="true">
                <Ikon nama="kanan" />
              </span>
            </span>
            <span className="k redup">
              Pinjam sesuai penjualan, cicil tiap minggu dari omzet.
            </span>
            <span className="chip-baris">
              <span className="chip c-r">
                <Ikon nama="centang" /> Sampai {formatRupiah(AMOUNT.max)}
              </span>
              <span className="chip c-l">
                {WEEKS.min}–{WEEKS.max} minggu
              </span>
            </span>
          </span>
        </button>
        <button
          type="button"
          className="kartu jenis"
          disabled={!onInvoice}
          onClick={onInvoice}
        >
          <span className="jenis-gambar daisy-muda">
            <img className="jenis-awan ki" src="/d/awan-pink.svg" alt="" />
            <img className="ilus" src="/d/ilus-faktur.svg" alt="" />
          </span>
          <span className="jenis-isi">
            <span className="jenis-judul">
              <b className="j j4">Dari tagihan pembeli</b>
              <span className="panah" aria-hidden="true">
                <Ikon nama="kanan" />
              </span>
            </span>
            <span className="k redup">
              Faktur sudah ada tapi belum dibayar? Cairkan 70% dulu, Rp25 juta
              sampai Rp150 juta. Bayar sekaligus saat jatuh tempo.
            </span>
            <span className="chip-baris">
              {onInvoice ? (
                <span className="chip c-r">
                  <Ikon nama="centang" /> Bisa diajukan
                </span>
              ) : (
                <span className="chip">Belum tersedia</span>
              )}
              <span className="chip c-d">Pembeli harus konfirmasi</span>
            </span>
          </span>
        </button>
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          Syaratnya: usahamu sudah menerima pembayaran QRIS minimal{" "}
          {QRIS_MONTHS} bulan.
        </span>
      </p>
    </Bingkai>
  );
}

const PILIHAN_MINGGU = [4, 8, 12].filter(
  (w) => w >= WEEKS.min && w <= WEEKS.max,
);
const PILIHAN_JUMLAH = [2_000_000, 5_000_000, 10_000_000, 25_000_000].filter(
  (v) => v >= AMOUNT.min && v <= AMOUNT.max,
);
const angka = (n: number): string =>
  n.toLocaleString("id-ID", { maximumFractionDigits: 0 });

/** Step 1 of asking (design Peminjam-Penawaran, "Mau pinjam berapa?"). */
/** The shortest story of a business that is worth a lender reading. */
const TENTANG_MIN = 30;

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
  const [jenis, setJenis] = useState("");
  const [lama, setLama] = useState("");
  const [tentang, setTentang] = useState("");
  const [rencana, setRencana] = useState("");
  const [amount, setAmount] = useState(0);
  const [weeks, setWeeks] = useState(PILIHAN_MINGGU[0] ?? WEEKS.min);
  // What was typed on the landing page, if the visitor came from there.
  useEffect(() => {
    const carried = readCarried(window.location.search);
    if (!carried) return;
    setAmount(carried.amount);
    setWeeks(carried.weeks);
  }, []);
  const amountOk = amount >= AMOUNT.min && amount <= AMOUNT.max;
  const lengkap =
    amountOk &&
    businessName.trim() !== "" &&
    jenis !== "" &&
    lama !== "" &&
    tentang.trim().length >= TENTANG_MIN &&
    rencana.trim() !== "";
  // What still blocks the button, in the order it appears on the form.
  const kurang = [
    amountOk ? null : "jumlah pinjaman",
    businessName.trim() !== "" ? null : "nama usaha",
    jenis !== "" ? null : "jenis usaha",
    lama !== "" ? null : "lama usaha",
    tentang.trim().length >= TENTANG_MIN
      ? null
      : `cerita usaha (${tentang.trim().length} dari ${TENTANG_MIN} huruf)`,
    rencana.trim() !== "" ? null : "rencana pakai uang",
  ].filter((item): item is string => item !== null);
  const geser = Math.min(Math.max(amount, AMOUNT.min), AMOUNT.max);
  const quote = heroQuote(amount, weeks, todayIso());
  const pilihanMinggu = PILIHAN_MINGGU.includes(weeks)
    ? PILIHAN_MINGGU
    : [...PILIHAN_MINGGU, weeks].sort((a, b) => a - b);

  return (
    <Bingkai
      judul="Mau pinjam berapa?"
      sub={`Mulai ${formatRupiah(AMOUNT.min)}, paling banyak ${formatRupiah(AMOUNT.max)}.`}
      aksi={
        <>
          {kurang.length > 0 ? (
            <p className="kk redup" role="status">
              Masih perlu diisi: {kurang.join(", ")}.
            </p>
          ) : null}
          <button
            type="submit"
            form="form-ajukan"
            className="button primary btn btn-lebar"
            disabled={busy !== null || !lengkap}
          >
            {busy === "apply" ? "Mengirim…" : "Ajukan"}
          </button>
        </>
      }
    >
      <form
        id="form-ajukan"
        className="isi-tumpuk"
        onSubmit={(event) => {
          event.preventDefault();
          if (!lengkap) return;
          onSubmit({
            businessName: businessName.trim(),
            purpose: buatCerita({ jenis, lama, tentang, rencana }),
            amount,
            tenorDays: weeks * 7,
          });
        }}
      >
        <div className="kartu p">
          <label className="lbl" htmlFor="jml">
            Mau pinjam berapa?
          </label>
          <input
            id="jml"
            className="inp"
            inputMode="numeric"
            autoComplete="off"
            placeholder="Rp"
            value={amount ? `Rp${angka(amount)}` : ""}
            onChange={(e) =>
              setAmount(Number(e.target.value.replace(/\D/g, "")) || 0)
            }
            aria-invalid={amount > 0 && !amountOk}
            aria-describedby="jml-b"
          />
          <p
            className={amount > 0 && !amountOk ? "bantu salah" : "bantu"}
            id="jml-b"
          >
            Pinjaman mulai {formatRupiah(AMOUNT.min)} sampai{" "}
            {formatRupiah(AMOUNT.max)}.
          </p>
          <input
            type="range"
            className="geser"
            aria-label="Geser jumlah pinjaman"
            min={AMOUNT.min}
            max={AMOUNT.max}
            step={AMOUNT.step}
            value={geser}
            onChange={(e) => setAmount(Number(e.target.value))}
            style={
              {
                "--p": `${((geser - AMOUNT.min) / (AMOUNT.max - AMOUNT.min)) * 100}%`,
              } as React.CSSProperties
            }
          />
          <div className="kk redup ujung-geser">
            <span>Rp{AMOUNT.min / 1_000_000} jt</span>
            <span>Rp{AMOUNT.max / 1_000_000} jt</span>
          </div>
          <div className="chip-baris cepat">
            {PILIHAN_JUMLAH.map((v) => (
              <button
                key={v}
                type="button"
                className={v === amount ? "chip on" : "chip"}
                aria-pressed={v === amount}
                onClick={() => setAmount(v)}
              >
                {v / 1_000_000} juta
              </button>
            ))}
          </div>
        </div>
        <div className="kartu p">
          <span className="lbl" id="lbl-minggu">
            Berapa minggu?
          </span>
          <div className="pil">
            {pilihanMinggu.map((w) => (
              <button
                key={w}
                type="button"
                className={w === weeks ? "on" : undefined}
                aria-pressed={w === weeks}
                onClick={() => setWeeks(w)}
              >
                {w} minggu
              </button>
            ))}
          </div>
        </div>
        {quote ? (
          <div className="gelap-kartu perkiraan" aria-live="polite">
            <p className="k pudar">Perkiraan cicilan tiap minggu</p>
            <p className="n perkiraan-angka">
              {formatRupiah(quote.weekly)}
              <span className="perkiraan-per">/minggu</span>
            </p>
            <dl className="perkiraan-rinci">
              <div>
                <dt>Lama</dt>
                <dd>{weeks} minggu</dd>
              </div>
              <div>
                <dt>Biaya</dt>
                <dd>{formatRupiah(quote.cost)}</dd>
              </div>
              <div>
                <dt>Total dibayar</dt>
                <dd>{formatRupiah(quote.total)}</dd>
              </div>
            </dl>
            <p className="kk pudar perkiraan-catatan">
              Dihitung dengan biaya tertinggi; angkamu bisa lebih kecil.
            </p>
          </div>
        ) : null}
        <div className="kartu p isi-tumpuk rapat">
          <div>
            <label className="lbl" htmlFor="nama-usaha">
              Nama usaha
            </label>
            <input
              id="nama-usaha"
              className="inp s"
              required
              maxLength={120}
              value={businessName}
              onChange={(e) => setBusinessName(e.target.value)}
              placeholder="Warung Bu Sari"
            />
          </div>
          <fieldset className="kelompok">
            <legend className="lbl">Jenis usahamu</legend>
            <div className="chip-baris cepat">
              {JENIS_USAHA.map((nama) => (
                <button
                  key={nama}
                  type="button"
                  className={nama === jenis ? "chip on" : "chip"}
                  aria-pressed={nama === jenis}
                  onClick={() => setJenis(nama)}
                >
                  {nama}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className="kelompok">
            <legend className="lbl">Sudah berapa lama usaha berjalan?</legend>
            <div className="chip-baris cepat">
              {LAMA_USAHA.map((nama) => (
                <button
                  key={nama}
                  type="button"
                  className={nama === lama ? "chip on" : "chip"}
                  aria-pressed={nama === lama}
                  onClick={() => setLama(nama)}
                >
                  {nama}
                </button>
              ))}
            </div>
          </fieldset>
          <div>
            <label className="lbl" htmlFor="tentang-usaha">
              Ceritakan usahamu
            </label>
            <textarea
              id="tentang-usaha"
              className="inp s area"
              required
              rows={4}
              minLength={TENTANG_MIN}
              maxLength={500}
              value={tentang}
              onChange={(e) => setTentang(e.target.value)}
              placeholder="Apa yang dijual, siapa pelanggannya, dan seperti apa hari-harimu berjualan."
            />
            <p className="bantu">
              {tentang.trim().length < TENTANG_MIN
                ? `Tulis sedikitnya ${TENTANG_MIN} huruf. Dilihat pendana saat memilih.`
                : "Dilihat pendana saat memilih."}
            </p>
          </div>
          <div>
            <label className="lbl" htmlFor="rencana-dana">
              Uang pinjaman ini mau dipakai untuk apa?
            </label>
            <textarea
              id="rencana-dana"
              className="inp s area"
              required
              rows={3}
              maxLength={300}
              value={rencana}
              onChange={(e) => setRencana(e.target.value)}
              placeholder="Misalnya: beli stok beras dan minyak untuk dua bulan, supaya bisa melayani pesanan katering."
            />
            <p className="bantu">
              Sebut apa yang dibeli dan hasil yang kamu harapkan.
            </p>
          </div>
        </div>
      </form>
    </Bingkai>
  );
}

/** "?" that opens a short explanation above it (design `.tip`). */
function Tip({ label, children }: { label: string; children: string }) {
  const [buka, setBuka] = useState(false);
  return (
    <span className="tip">
      <button
        type="button"
        className="tanya tanya-kaca"
        aria-expanded={buka}
        aria-label={`Apa itu ${label}?`}
        onClick={() => setBuka(!buka)}
      >
        ?
      </button>
      {buka ? (
        <span className="tip-isi" role="tooltip">
          {children}
        </span>
      ) : null}
    </span>
  );
}

/** The late-day slider on the offer, with the real fee rules. */
function KalauTelat({ cicilan, pokok }: { cicilan: number; pokok: number }) {
  const [hari, setHari] = useState(0);
  const maks = Math.round((pokok * LATE_FEE.capBps) / 10_000);
  const denda = Math.min(
    Math.round((cicilan * LATE_FEE.perDayBps * hari) / 10_000),
    maks,
  );
  return (
    <div className="kartu p">
      <div className="bag">
        <label className="b" htmlFor="hari-telat">
          Kalau telat berapa hari?
        </label>
        <span className="chip c-t">
          {hari === 0 ? "Tepat waktu" : `${hari} hari`}
        </span>
      </div>
      <input
        id="hari-telat"
        className="geser"
        type="range"
        min={0}
        max={14}
        value={hari}
        onChange={(e) => setHari(Number(e.target.value))}
        style={{ "--p": `${(hari / 14) * 100}%` } as React.CSSProperties}
      />
      <div className="baris-angka">
        <span className="redup">Denda</span>
        <span className="b">{formatRupiah(denda)}</span>
      </div>
      <div className="baris-angka">
        <span className="redup">Cicilan jadi</span>
        <span className="b">{formatRupiah(cicilan + denda)}</span>
      </div>
      <p className="kk redup">
        Denda {formatBps(LATE_FEE.perDayBps)} per hari, paling banyak{" "}
        {percent(LATE_FEE.capBps)} dari pinjaman ({formatRupiah(maks)}).
      </p>
    </div>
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
  // The dates are fixed when the money is paid out, so the list shows the
  // order and the amounts, computed with the system's own schedule.
  const rows = loan.invoice
    ? []
    : buildSchedule({
        principal: loan.amount,
        aprBps: loan.aprBps,
        tenorDays: loan.tenorDays,
        repayment: "weekly",
        startDate: todayIso(),
      });
  const biaya = formatRupiah(loan.totalDue - loan.amount);
  return (
    <Bingkai
      judul="Penawaran untukmu"
      sub="Baca dulu sebelum setuju."
      aksi={
        <>
          <button
            type="button"
            className="button primary btn btn-lebar"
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
            className="button btn btn-garis btn-lebar"
            disabled={busy !== null}
            onClick={onDecline}
          >
            {busy === "cancel" ? "Membatalkan…" : "Tidak jadi"}
          </button>
        </>
      }
    >
      <div
        className="melayang gelap-kartu"
        style={{ "--r": "0deg" } as React.CSSProperties}
      >
        <img className="gelap-awan" src="/d/awan-1.svg" alt="" />
        <p className="k pudar">
          {loan.invoice ? "Uang yang kamu terima" : "Kamu terima"}
        </p>
        <p className="n besar">{formatRupiah(loan.amount)}</p>
        {loan.invoice ? (
          <div className="kisi2 tawaran-kisi">
            <div>
              <p className="kk pudar">Faktur</p>
              <p className="b">
                {formatRupiah(loan.invoice.amount)} ke {loan.invoice.buyerName}
              </p>
            </div>
            <div>
              <p className="kk pudar">Sekali bayar, jatuh tempo</p>
              <p className="b">{formatDay(loan.invoice.dueDate)}</p>
            </div>
            <div>
              <p className="kk pudar">Total kamu kembalikan</p>
              <p className="b">{formatRupiah(loan.totalDue)}</p>
            </div>
            <div>
              <p className="kk pudar">Biaya pinjam</p>
              <p className="b">{biaya}</p>
            </div>
          </div>
        ) : (
          <div className="kisi2 tawaran-kisi">
            <div>
              <p className="kk pudar">Cicilan tiap minggu</p>
              <p className="b">± {formatRupiah(weekly)}</p>
            </div>
            <div>
              <p className="kk pudar">Lama</p>
              <p className="b">{weeks} minggu</p>
            </div>
            <div>
              <p className="kk pudar">Total kamu kembalikan</p>
              <p className="b">{formatRupiah(loan.totalDue)}</p>
            </div>
            <div>
              <p className="kk pudar tip-baris">
                Biaya pinjam{" "}
                <Tip label="biaya pinjam">
                  Selisih antara total yang kamu bayar dan uang yang kamu
                  terima. Sudah termasuk bunga dan biaya layanan.
                </Tip>
              </p>
              <p className="b">{biaya}</p>
            </div>
          </div>
        )}
        {!loan.invoice && loan.monthlyIncome !== null ? (
          <p className="kk pudar tawaran-catatan">
            Dihitung dari pemasukan rata-rata {formatRupiah(loan.monthlyIncome)}{" "}
            per bulan. Transfer antar rekeningmu sendiri tidak dihitung.
          </p>
        ) : null}
      </div>
      {loan.amount < loan.requested ? (
        <p className="k redup">
          Kamu mengajukan {formatRupiah(loan.requested)}. Jumlahnya disesuaikan
          dengan pemasukan usahamu.
        </p>
      ) : null}
      {rows.length > 0 ? (
        <div className="berkas">
          <div className="isi">
            <div className="bag">
              <b>Jadwal cicilan</b>
              <span className="chip c-l">Tiap 7 hari</span>
            </div>
            <div className="slot-daftar">
              {rows.slice(0, 4).map((row) => (
                <div key={row.seq} className="slot">
                  <span className="bul">{row.seq}</span>
                  <span className="t">
                    <b>Cicilan {row.seq}</b>
                  </span>
                  <span className="v">{formatRupiah(row.amount)}</span>
                </div>
              ))}
            </div>
            <p className="k redup">
              {rows.length > 4
                ? `dan ${rows.length - 4} cicilan berikutnya, tiap 7 hari. `
                : ""}
              Tanggal pasti ditentukan saat dana cair.
            </p>
          </div>
        </div>
      ) : null}
      {loan.invoice ? null : (
        <KalauTelat cicilan={rows[0]?.amount ?? weekly} pokok={loan.amount} />
      )}
      <div className="awas">
        <Ikon nama="awas" />
        <p className="k b">
          Telat bayar kena denda {formatBps(LATE_FEE.perDayBps)} per hari dari
          jumlah yang telat, paling banyak {percent(LATE_FEE.capBps)} dari
          pinjaman. Pengajuan berikutnya ditunda sampai lunas. Lewat{" "}
          {DEFAULT_DAYS} hari, pinjaman ditandai macet dan pendana diberi tahu.
        </p>
      </div>
      <label className="cek">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        Aku paham denda dan akibat telat.
      </label>
    </Bingkai>
  );
}

/* ------------------------------------------------------------ invoices */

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
    <Bingkai
      daisy
      judul="Cairkan tagihan"
      sub="Untuk faktur yang jatuh tempo 30 sampai 180 hari lagi."
      aksi={
        <button
          type="submit"
          form="form-faktur"
          className="button primary btn btn-lebar"
          disabled={busy !== null || businessName.trim() === ""}
        >
          {busy === "apply" ? "Mengirim…" : "Lanjut cek faktur"}
        </button>
      }
    >
      <div className="faktur-kotak">
        <span className="ico d" aria-hidden="true">
          <Ikon nama="dokumen" />
        </span>
        <div>
          <b>Data faktur dibaca dari e-Faktur</b>
          <p className="kk redup">
            Kamu tidak perlu mengetik nomor atau nilainya.
          </p>
        </div>
      </div>
      <div className="kartu p rapat">
        <Li
          ikon="dompet"
          warna="d"
          judul="Cair 70% dari nilai faktur"
          ket="Paling banyak Rp150 juta"
        />
        <Li
          ikon="jam"
          warna="l"
          judul="Bayar sekaligus saat jatuh tempo"
          ket="Boleh lebih cepat"
        />
        <Li
          ikon="naik"
          warna="r"
          judul="Biaya pinjam 9–10,5% per tahun"
          ket="Sesuai hasil cek usahamu"
        />
      </div>
      <form
        id="form-faktur"
        className="kartu p isi-tumpuk rapat"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit({
            product: "invoice",
            businessName: businessName.trim(),
            purpose: purpose.trim(),
          });
        }}
      >
        <div>
          <label className="lbl" htmlFor="nama-usaha-f">
            Nama usaha
          </label>
          <input
            id="nama-usaha-f"
            className="inp s"
            required
            maxLength={120}
            value={businessName}
            onChange={(e) => setBusinessName(e.target.value)}
            placeholder="Kafe Senja"
          />
        </div>
        <div>
          <label className="lbl" htmlFor="untuk-apa-f">
            Untuk apa?
          </label>
          <input
            id="untuk-apa-f"
            className="inp s"
            required
            maxLength={300}
            value={purpose}
            onChange={(e) => setPurpose(e.target.value)}
          />
          <p className="bantu">Dilihat pendana saat memilih.</p>
        </div>
      </form>
    </Bingkai>
  );
}

/** What an invoice request is worth, as bars. */
function InvoiceFacts({ loan }: { loan: DirectLoan }) {
  const { invoice } = loan;
  if (!invoice) return null;
  return (
    <div className="kartu p bar-kartu">
      <Bar kiri="Cair" kanan={formatRupiah(loan.amount)} />
      <Bar
        kiri="Faktur"
        kanan={`${formatRupiah(invoice.amount)} ke ${invoice.buyerName}`}
      />
      <Bar
        kiri="Biaya pinjam"
        kanan={formatRupiah(loan.totalDue - loan.amount)}
      />
      <Bar
        kiri="Sekali bayar"
        kanan={`${formatRupiah(loan.totalDue)} pada ${formatDay(invoice.dueDate)}`}
      />
    </div>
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
  const pesan = `Mohon konfirmasi faktur dari ${loan.businessName} lewat tautan ini: ${link}`;
  return (
    <Bingkai
      daisy
      judul="Kirim ke pembeli"
      sub="Pembeli cukup menjawab benar atau tidak."
      aksi={
        <>
          <button
            type="button"
            className="button btn btn-garis btn-lebar"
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
        </>
      }
    >
      <div className="kartu p">
        <p className="k redup">Tautan khusus untuk {pembeli}</p>
        <div className="tautan-baris">
          <span className="k b">{link || "Menyiapkan tautan…"}</span>
          <button
            type="button"
            className="btn btn-k btn-putih"
            disabled={!link}
            onClick={() => {
              onCopy();
              toast("Tautan disalin");
            }}
          >
            <Ikon nama="salin" /> Salin
          </button>
        </div>
        <a
          className={
            link
              ? "button primary btn btn-lebar"
              : "button primary btn btn-lebar mati"
          }
          href={
            link
              ? `https://wa.me/?text=${encodeURIComponent(pesan)}`
              : undefined
          }
          target="_blank"
          rel="noopener noreferrer"
          aria-disabled={!link}
        >
          <Ikon nama="kirim" /> Kirim lewat WhatsApp
        </a>
      </div>
      <div className="kartu p rapat">
        <Li
          ikon="centang"
          warna="r"
          judul="Tautan dibuat"
          ket="Kirim lewat chat atau email"
        />
        <Li ikon="jam" judul="Dikonfirmasi pembeli" ket="Menunggu" />
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          Pengajuanmu dilihat pendana setelah {pembeli} membenarkan fakturnya.
          Saat jatuh tempo, mereka membayar ke nomor pembayaran khusus faktur
          ini.
        </span>
      </p>
    </Bingkai>
  );
}

/* ------------------------------------------------------------ collecting */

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
  const batal = (
    <button
      type="button"
      className="button btn btn-garis btn-lebar"
      disabled={busy !== null}
      onClick={onCancel}
    >
      {busy === "cancel" ? "Membatalkan…" : "Batalkan pengajuan"}
    </button>
  );
  if (loan.invoice && loan.tenorDays < INVOICE_CLOSES_DAYS) {
    return (
      <Bingkai
        judul="Pendanaan sudah ditutup"
        sub="Fakturnya hampir jatuh tempo."
        aksi={
          <button
            type="button"
            className="button primary btn btn-lebar"
            disabled={busy !== null}
            onClick={onCancel}
          >
            {busy === "cancel" ? "Membatalkan…" : "Batalkan pengajuan"}
          </button>
        }
      >
        <div className="kartu p kosong-kartu">
          <span className="ico" aria-hidden="true">
            <Ikon nama="jam" />
          </span>
          <h2 className="j j3">Tidak bisa didanai lagi</h2>
          <p className="redup">
            Batalkan pengajuan; uang pendana yang sempat masuk dikembalikan.
            Tidak ada biaya.
          </p>
        </div>
      </Bingkai>
    );
  }
  const sisa = loan.fundingEndsAt ? daysUntil(loan.fundingEndsAt) : null;
  const lewat =
    sisa === null
      ? 0
      : Math.max(0, Math.min(FUNDING_DAYS, FUNDING_DAYS - sisa));
  return (
    <Bingkai
      judul="Dana sedang dikumpulkan"
      sub="Dikumpulkan dari beberapa pendana sekaligus."
      aksi={batal}
    >
      <div
        className="melayang kartu p kumpul"
        style={{ "--r": "0deg" } as React.CSSProperties}
      >
        <div className="bag">
          <span className="k redup">Terkumpul</span>
          {sisa !== null ? (
            <span className="chip c-l">Sisa {sisa} hari</span>
          ) : null}
        </div>
        <p className="kumpul-angka">
          <span className="n">{formatRupiah(loan.funded)}</span>{" "}
          <span className="redup">dari {formatRupiah(loan.amount)}</span>
        </p>
        <div
          className="prog tebal"
          role="img"
          aria-label={`Terkumpul ${share}%`}
        >
          <i style={{ width: `${share}%` }} />
        </div>
        {sisa !== null ? (
          <div
            className="hari-kumpul"
            role="img"
            aria-label={`${lewat} dari ${FUNDING_DAYS} hari berlalu`}
          >
            {Array.from({ length: FUNDING_DAYS }, (_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: one pill per day, fixed.
              <span key={i} className={i < lewat ? "on" : undefined}>
                H{i + 1}
              </span>
            ))}
          </div>
        ) : null}
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          {loan.fundingEndsAt
            ? `Ditutup ${formatDay(loan.fundingEndsAt)}. `
            : ""}
          Kalau dalam {FUNDING_DAYS} hari belum penuh, pengajuan dibatalkan.
          Tidak ada biaya.
        </span>
      </p>
      <div className="bag">
        <h2>Pengajuanmu</h2>
      </div>
      {loan.invoice ? (
        <InvoiceFacts loan={loan} />
      ) : (
        <div className="kartu p bar-kartu">
          <Bar kiri="Pinjaman" kanan={formatRupiah(loan.amount)} />
          <Bar
            kiri="Biaya pinjam"
            kanan={formatRupiah(loan.totalDue - loan.amount)}
          />
          <Bar
            kiri="Cicilan"
            kanan={`± ${formatRupiah(weekly)} per minggu, ${weeks} minggu`}
          />
          {loan.monthlyIncome !== null ? (
            <Bar
              kiri="Pemasukan"
              kanan={`± ${formatRupiah(loan.monthlyIncome)} per bulan`}
            />
          ) : null}
        </div>
      )}
      {loan.invoice ? (
        <p className="k redup">
          Pendanaan ditutup {INVOICE_CLOSES_DAYS} hari sebelum jatuh tempo.
        </p>
      ) : null}
      {!loan.invoice && loan.amount < loan.requested ? (
        <p className="k redup">
          Kamu mengajukan {formatRupiah(loan.requested)}. Jumlahnya disesuaikan
          dengan pemasukan usahamu.
        </p>
      ) : null}
      <div className="bag">
        <h2>Berikutnya</h2>
      </div>
      <div className="kartu p rapat">
        <Li
          ikon="dompet"
          warna="r"
          judul="Begitu penuh, uang langsung cair ke saldo kamu"
        />
        <Li
          ikon="jam"
          warna="l"
          judul={
            loan.invoice
              ? `Bayar sekaligus ${formatRupiah(loan.totalDue)} pada ${formatDay(loan.invoice.dueDate)}`
              : `Cicilan pertama ± ${formatRupiah(weekly)}, 7 hari setelah cair`
          }
        />
      </div>
    </Bingkai>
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
    <Bingkai
      judul="Tidak terkumpul"
      sub="Tidak ada biaya yang ditarik."
      aksi={
        <button
          type="button"
          className="button primary btn btn-lebar"
          onClick={onNew}
        >
          Ajukan lagi
        </button>
      }
    >
      <div className="kartu p kosong-kartu">
        <span className="ico" aria-hidden="true">
          <Ikon nama="jam" />
        </span>
        <h2 className="j j3">Belum terkumpul dalam {FUNDING_DAYS} hari</h2>
        <p className="redup">
          Pengajuan {formatRupiah(loan.amount)} dibatalkan otomatis. Uang
          pendana sudah dikembalikan, tidak ada biaya, dan kamu bisa mengajukan
          lagi kapan saja.
        </p>
      </div>
    </Bingkai>
  );
}

/* ------------------------------------------------------------ paying */

/** Paying one installment, on a screen of its own (design Peminjam-Bayar). */
function BayarLayar({
  loan,
  seq,
  dueDate,
  suggested,
  balance,
  busy,
  run,
  payOnPage,
  onTutup,
}: {
  loan: DirectLoan;
  seq: number | null;
  dueDate: string;
  suggested: number;
  balance: number | null;
  busy: string | null;
  run: Run;
  payOnPage: () => void;
  onTutup: () => void;
}) {
  const call = useApi();
  const semua = loan.outstanding + loan.lateFee;
  const [amount, setAmount] = useState(suggested);
  const cukup = balance !== null && balance >= amount;
  const [cara, setCara] = useState<"saldo" | "halaman">(
    cukup ? "saldo" : "halaman",
  );
  const [lunas, setLunas] = useState(false);
  const invoice = loan.invoice !== null;
  const nama = invoice ? "Tagihan" : seq ? `Cicilan ${seq}` : "Cicilan";

  if (lunas) {
    const berikut = loan.installments
      .filter((row) => row.status === "due" && row.seq !== seq)
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0];
    return (
      <Bingkai
        judul="Pembayaran masuk"
        sub="Terima kasih sudah membayar."
        onKembali={onTutup}
        hias="awan"
        polos
        aksi={
          <button
            type="button"
            className="button primary btn btn-lebar"
            onClick={onTutup}
          >
            Kembali ke Rak
          </button>
        }
      >
        <div className="kartu p bayar-sukses">
          <span className="cincin-sukses bayar-cincin" aria-hidden="true">
            <Ikon nama="centang" />
          </span>
          <h2 className="j j3">{nama} lunas</h2>
          <p className="redup">
            Terima kasih.
            {berikut ? ` Berikutnya ${formatHari(berikut.dueDate)}.` : ""}
          </p>
        </div>
        <div className="slot lunas">
          <span className="bul">
            <Ikon nama="centang" />
          </span>
          <span className="t">
            <b>{formatHari(dueDate)}</b>
            <span>Dibayar hari ini</span>
          </span>
          <span className="v">{formatRupiah(amount)}</span>
        </div>
      </Bingkai>
    );
  }

  return (
    <Bingkai
      judul={invoice ? "Bayar tagihan" : `Bayar ${nama.toLowerCase()}`}
      sub={`Jatuh tempo ${formatHari(dueDate)}`}
      onKembali={onTutup}
      hias="awan"
      kanan={<span className="chip c-kaca">{nama}</span>}
      polos
      aksi={
        cara === "saldo" ? (
          <button
            type="button"
            className="button primary btn btn-lebar"
            disabled={busy !== null || amount <= 0 || !cukup}
            onClick={() =>
              run("pay", async () => {
                await call(`/direct-loans/${loan.id}/payments`, {
                  body: { amount },
                });
                setLunas(true);
              })
            }
          >
            {busy === "pay" ? (
              <>
                <span className="putar-muat" aria-hidden="true" />
                Mencocokkan pembayaran
              </>
            ) : (
              `Bayar ${formatRupiah(amount)} dari saldo`
            )}
          </button>
        ) : (
          <button
            type="button"
            className="button primary btn btn-lebar"
            disabled={busy !== null}
            onClick={payOnPage}
          >
            {busy === "page" ? "Membuka…" : "Buka halaman pembayaran"}
          </button>
        )
      }
    >
      <div className="kartu p bayar-jumlah">
        <p className="k redup">Yang dibayar</p>
        <p className="n">
          {formatRupiah(cara === "saldo" ? amount : suggested)}
        </p>
        <p className="kk redup">
          {loan.lateFee > 0
            ? `Termasuk denda ${formatRupiah(loan.lateFee)}.`
            : "Sudah termasuk semua biaya."}
        </p>
        {cara === "saldo" && semua !== suggested ? (
          <button
            type="button"
            className="link"
            onClick={() => setAmount(amount === semua ? suggested : semua)}
          >
            {amount === semua
              ? `Bayar ${nama.toLowerCase()} saja (${formatRupiah(suggested)})`
              : `Lunasi semua (${formatRupiah(semua)})`}
          </button>
        ) : null}
      </div>
      <div className="pil">
        <button
          type="button"
          className={cara === "saldo" ? "on" : undefined}
          aria-pressed={cara === "saldo"}
          onClick={() => setCara("saldo")}
        >
          Dari saldo
        </button>
        <button
          type="button"
          className={cara === "halaman" ? "on" : undefined}
          aria-pressed={cara === "halaman"}
          onClick={() => setCara("halaman")}
        >
          Bank atau dompet digital
        </button>
      </div>
      {cara === "saldo" ? (
        <div className="kartu p">
          <Bar
            kiri="Saldo kamu"
            kanan={balance === null ? "–" : formatRupiah(balance)}
          />
          <Bar
            kiri="Sisa saldo setelah bayar"
            kanan={
              balance === null
                ? "–"
                : formatRupiah(Math.max(0, balance - amount))
            }
          />
          {!cukup ? (
            <p className="bantu salah">
              Saldo belum cukup. Pilih bank atau dompet digital.
            </p>
          ) : null}
        </div>
      ) : (
        <div className="info">
          <Ikon nama="info" />
          <span>{CARA_BAYAR}</span>
        </div>
      )}
    </Bingkai>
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
  const [amount, setAmount] = useState(suggested);
  return (
    <form
      className="kartu p pay"
      onSubmit={(event) => {
        event.preventDefault();
        run("pay", async () => {
          await call(`/direct-loans/${loan.id}/payments`, {
            body: { amount },
          });
          onDone();
        });
      }}
    >
      <label className="lbl" htmlFor="jumlah-bayar">
        Jumlah bayar dari saldo
      </label>
      <input
        id="jumlah-bayar"
        className="inp"
        inputMode="numeric"
        value={amount ? `Rp${angka(amount)}` : ""}
        onChange={(e) =>
          setAmount(Number(e.target.value.replace(/\D/g, "")) || 0)
        }
      />
      <button
        type="button"
        className="link"
        onClick={() => setAmount(loan.outstanding + loan.lateFee)}
      >
        Lunasi semua ({formatRupiah(loan.outstanding + loan.lateFee)})
      </button>
      <button
        type="submit"
        className="button primary btn btn-lebar"
        disabled={busy !== null || amount <= 0}
      >
        {busy === "pay" ? "Membayar…" : `Bayar ${formatRupiah(amount)}`}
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

const KET_SLOT: Record<KeadaanSekat, string> = {
  lunas: "Sudah dibayar",
  telat: "Telat, kena denda harian",
  ini: "Jatuh tempo berikutnya",
  belum: "Belum jatuh tempo",
};

/**
 * The installments still to pay as a deck of cards: tap the front one to
 * see the next (design Peminjam-Rak).
 */
function TumpukCicilan({ rows }: { rows: Installment[] }) {
  const [idx, setIdx] = useState(0);
  const n = rows.length;
  if (n === 0) return null;
  return (
    <section
      className="tumpuk"
      aria-label="Tumpukan cicilan. Ketuk kartu depan untuk melihat berikutnya."
    >
      {rows.map((row, i) => {
        const p = (i - idx + n) % n;
        const depan = p === 0;
        return (
          <button
            key={row.seq}
            type="button"
            className="tumpuk-kartu"
            tabIndex={depan ? 0 : -1}
            aria-hidden={!depan}
            onClick={() => setIdx((idx + 1) % n)}
            style={{
              transform: `translateY(${p * -13}px) scale(${1 - p * 0.05}) rotateX(${p * 4}deg)`,
              zIndex: 10 - p,
              opacity: p > 3 ? 0 : 1,
              background: depan ? "var(--kartu)" : "var(--krem)",
            }}
          >
            <span
              className="tumpuk-tab"
              style={{ background: i === 0 ? "#407ADD" : "#C9D3E6" }}
            />
            <span className="tumpuk-atas">
              <b>Cicilan {row.seq}</b>
              <span className={i === 0 ? "chip c-l" : "chip"}>
                {i === 0 ? "Berikutnya" : "Nanti"}
              </span>
            </span>
            <span className="n tumpuk-angka">
              {formatRupiah(sisaCicilan(row))}
            </span>
            <span className="k redup">
              {formatHari(row.dueDate)}
              {n > 1 ? " · ketuk untuk berikutnya" : ""}
            </span>
          </button>
        );
      })}
    </section>
  );
}

/** The design's folder page, opened from the shelf: turn it, tap a slot. */
function PetaPinjaman({ loan }: { loan: DirectLoan }) {
  const [pilih, setPilih] = useState<number | null>(null);
  const today = todayIso();
  const rows = barisMap(loan.installments, today);
  const dipilih = pilih !== null ? rows[pilih] : undefined;
  const dibayar = loan.installments.reduce((sum, row) => sum + row.paid, 0);
  return (
    <section className="isi-tumpuk" aria-label="Map pinjaman">
      <div className="peta-wadah">
        <Map3D
          judul={loan.businessName}
          rows={rows}
          pilih={pilih}
          onPilih={setPilih}
        />
      </div>
      <div className="chip-baris tengah">
        <span className="chip c-p">Geser untuk memutar</span>
        <span className="chip c-p">Ketuk tab angka</span>
      </div>
      <LegendaMap />
      {dipilih ? (
        <div className="kartu p">
          <div className="bag">
            <b className="j4">Cicilan {dipilih.seq}</b>
            <button
              type="button"
              className="tanya"
              aria-label="Tutup"
              onClick={() => setPilih(null)}
            >
              <Ikon nama="tutup" />
            </button>
          </div>
          <Bar kiri="Jatuh tempo" kanan={dipilih.tanggal} />
          <Bar kiri="Status" kanan={KET_SLOT[dipilih.keadaan]} />
          <Bar kiri="Nominal" kanan={formatRupiah(dipilih.jumlah)} />
        </div>
      ) : null}
      <div className="kisi2">
        <div className="kartu p kecil">
          <p className="kk redup">Sudah dibayar</p>
          <p className="n hijau">{formatRupiah(dibayar)}</p>
        </div>
        <div className="kartu p kecil">
          <p className="kk redup">Sisa</p>
          <p className="n">{formatRupiah(loan.outstanding)}</p>
        </div>
      </div>
      <div className="berkas">
        <div className="isi">
          <div className="bag">
            <b>Semua sekat</b>
            <span className="kk redup">Ketuk untuk detail</span>
          </div>
          <div className="slot-daftar">
            {rows.map((row, i) => (
              <button
                key={row.seq}
                type="button"
                className={
                  row.keadaan === "belum" ? "slot" : `slot ${row.keadaan}`
                }
                onClick={() => setPilih(i)}
              >
                <span className="bul">
                  {row.keadaan === "lunas" ? <Ikon nama="centang" /> : row.seq}
                </span>
                <span className="t">
                  <b>{row.tanggal}</b>
                  <span>{KET_SLOT[row.keadaan]}</span>
                </span>
                <span className="v">
                  {row.keadaan === "lunas" ? "Lunas" : formatRupiah(row.jumlah)}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}

/** How a payment is made: from saldo on the page, or on the payment page. */
function usePembayaran(
  loan: DirectLoan,
  run: Run,
  balance: number | null,
): {
  next: ReturnType<typeof nextInstallment>;
  suggested: number;
  short: boolean;
  payOnPage: () => void;
} {
  const call = useApi();
  const next = nextInstallment(loan.installments);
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
  return { next, suggested, short, payOnPage };
}

const CARA_BAYAR =
  "Di halaman pembayaran kamu pilih sendiri caranya: QRIS, transfer bank, dompet digital, atau gerai.";

function SisaBaris({ loan }: { loan: DirectLoan }) {
  return (
    <p className="k redup">
      Sisa yang harus dibayar, sudah termasuk biaya pinjam:{" "}
      <b className="tinta">{formatRupiah(loan.outstanding)}</b>
    </p>
  );
}

/** The two links at the bottom of the shelf (design Peminjam-Rak). */
function UbinRak() {
  return (
    <div className="kisi2">
      <Link className="kartu p ubin" href="/riwayat">
        <span className="ico l" aria-hidden="true">
          <Ikon nama="jam" />
        </span>
        <b>Riwayat bayar</b>
      </Link>
      <Link className="kartu p ubin" href="/akun">
        <span className="ico r" aria-hidden="true">
          <Ikon nama="lonceng" />
        </span>
        <b>Pengingat Telegram</b>
      </Link>
    </div>
  );
}

/**
 * A late or failed loan (design Peminjam-Telat): what it costs now, the
 * slots involved, what keeps happening, and the button to pay.
 */
function TelatIsi({
  loan,
  busy,
  run,
  balance,
  onTopUp,
  macet,
}: {
  loan: DirectLoan;
  busy: string | null;
  run: Run;
  balance: number | null;
  onTopUp?: () => void;
  macet: boolean;
}) {
  const [paying, setPaying] = useState(false);
  const { next, suggested, short, payOnPage } = usePembayaran(
    loan,
    run,
    balance,
  );
  const invoice = loan.invoice;
  const due = loan.installments
    .filter((row) => row.status === "due")
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const telatRow = due[0];
  const nextRow = due[1];
  const judul = invoice
    ? macet
      ? "Pinjaman macet"
      : "Pembayaran telat"
    : macet
      ? "Pinjaman macet"
      : `Cicilan ${telatRow?.seq ?? ""} telat`;
  const tombolHalaman = (
    <button
      type="button"
      className={
        short
          ? "button primary btn btn-lebar"
          : "button btn btn-garis btn-lebar"
      }
      disabled={busy !== null}
      onClick={payOnPage}
    >
      {busy === "page"
        ? "Membuka…"
        : short
          ? `Bayar sekarang · ${formatRupiah(suggested)}`
          : "Bayar dari bank atau dompet digital"}
    </button>
  );
  return (
    <Bingkai
      judul={judul}
      sub={next ? `Jatuh tempo ${formatHari(next.dueDate)}` : undefined}
      aksi={
        paying ? undefined : short ? (
          <>
            {tombolHalaman}
            <button type="button" className="link" onClick={onTopUp}>
              Isi saldo dulu
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="button primary btn btn-lebar"
              onClick={() => setPaying(true)}
            >
              {`${invoice ? "Bayar tagihan" : "Bayar cicilan"} · ${formatRupiah(suggested)}`}
            </button>
            {tombolHalaman}
          </>
        )
      }
    >
      {macet ? <span className="chip c-t">Macet</span> : null}
      <div className="awas telat-awas" role="status">
        <Ikon nama="awas" />
        <div>
          <p className="b">
            {loan.daysLate > 0
              ? `${macet ? `${invoice ? "Pembayaran" : "Cicilan"} sudah lewat` : "Telat"} ${loan.daysLate} hari`
              : invoice
                ? "Pembayaran belum masuk"
                : "Cicilan belum masuk"}
            .{" "}
            {macet
              ? "Pinjaman ini ditandai macet."
              : "Denda bertambah tiap hari sampai kamu bayar."}
          </p>
          <p className="k">
            {macet
              ? "Pengajuan baru belum bisa diterima sampai sisa pinjaman dilunasi."
              : `Bayar hari ini supaya dendanya berhenti di ${formatRupiah(loan.lateFee)}.`}
          </p>
        </div>
      </div>
      {next ? (
        <div className="kartu p bar-kartu">
          <Bar
            kiri={invoice ? "Tagihan" : `Cicilan ${telatRow?.seq ?? ""}`}
            kanan={formatRupiah(next.amount)}
          />
          <Bar
            kiri="Denda sampai hari ini"
            kanan={<span className="merah">{formatRupiah(loan.lateFee)}</span>}
          />
          <div className="bar">
            <span className="b tinta">Total dibayar</span>
            <span className="n sedang">{formatRupiah(suggested)}</span>
          </div>
        </div>
      ) : null}
      {balance !== null ? (
        <p className="k redup">
          Saldo kamu {formatRupiah(balance)}
          {short ? " · belum cukup untuk pembayaran ini" : ""}.
        </p>
      ) : null}
      {paying ? (
        <PayForm
          key={suggested}
          loan={loan}
          suggested={suggested}
          busy={busy}
          run={run}
          onDone={() => setPaying(false)}
        />
      ) : null}
      {telatRow && !invoice ? (
        <div className="berkas">
          <div className="isi slot-daftar">
            <div className="slot telat">
              <span className="bul">!</span>
              <span className="t">
                <b>{formatHari(telatRow.dueDate)}</b>
                <span>
                  {loan.daysLate > 0
                    ? `Telat ${loan.daysLate} hari`
                    : "Belum dibayar"}
                </span>
              </span>
              <span className="v">{formatRupiah(suggested)}</span>
            </div>
            {nextRow ? (
              <div className="slot">
                <span className="bul">{nextRow.seq}</span>
                <span className="t">
                  <b>{formatHari(nextRow.dueDate)}</b>
                </span>
                <span className="v">{formatRupiah(sisaCicilan(nextRow))}</span>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="kartu p">
        <p className="b">Kalau terus telat</p>
        <Li
          ikon="naik"
          warna="t"
          judul={`Denda naik ${formatBps(LATE_FEE.perDayBps)} per hari`}
          ket={`Paling banyak ${percent(LATE_FEE.capBps)} dari pinjaman`}
        />
        <Li
          ikon="jam"
          judul="Pengajuan baru ditunda"
          ket="Sampai sisa pinjaman lunas"
        />
        <Li
          ikon="awas"
          warna="t"
          judul={`Lewat ${DEFAULT_DAYS} hari ditandai macet`}
          ket="Pendana diberi tahu"
        />
      </div>
      <p className="kk redup">{CARA_BAYAR}</p>
      <SisaBaris loan={loan} />
    </Bingkai>
  );
}

export function RepayingCard({
  loan,
  busy,
  run,
  balance = null,
  onTopUp,
  kepala,
}: {
  loan: DirectLoan;
  busy: string | null;
  run: Run;
  balance?: number | null;
  onTopUp?: () => void;
  /** Another title for the main screen, e.g. on the Bayar tab. */
  kepala?: { judul: string; sub: string };
}) {
  const [paying, setPaying] = useState(false);
  const [peta, setPeta] = useState(false);
  const { next, suggested, short, payOnPage } = usePembayaran(
    loan,
    run,
    balance,
  );
  const late =
    loan.daysLate > 0 || (next !== null && next.dueDate < todayIso());
  if (late) {
    return (
      <TelatIsi
        loan={loan}
        busy={busy}
        run={run}
        balance={balance}
        {...(onTopUp ? { onTopUp } : {})}
        macet={false}
      />
    );
  }
  // Before the first payment, say where the money went, whatever is left of it.
  const justPaidOut =
    balance !== null && loan.installments.every((row) => row.paid === 0);
  const invoice = loan.invoice;
  const due = loan.installments
    .filter((row) => row.status === "due")
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate));
  const nextRow = due[0];
  if (peta && !invoice) {
    const hari = nextRow
      ? new Date(
          `${nextRow.dueDate.slice(0, 10)}T00:00:00Z`,
        ).toLocaleDateString("id-ID", { weekday: "long", timeZone: "UTC" })
      : null;
    return (
      <Bingkai
        judul="Modal usaha"
        sub={`${formatRupiah(loan.amount)} · ${Math.round(loan.tenorDays / 7)} minggu${hari ? ` · tiap ${hari}` : ""}`}
        onKembali={() => setPeta(false)}
        hias="awan"
        kanan={<span className="chip c-kaca">Berjalan</span>}
        polos
        aksi={
          next ? (
            <button
              type="button"
              className="button primary btn btn-lebar"
              onClick={() => {
                setPeta(false);
                setPaying(true);
              }}
            >
              Bayar cicilan {nextRow?.seq ?? ""} · {formatRupiah(suggested)}
            </button>
          ) : undefined
        }
      >
        <PetaPinjaman loan={loan} />
      </Bingkai>
    );
  }
  if (paying && next) {
    return (
      <BayarLayar
        loan={loan}
        seq={nextRow?.seq ?? null}
        dueDate={next.dueDate}
        suggested={suggested}
        balance={balance}
        busy={busy}
        run={run}
        payOnPage={payOnPage}
        onTutup={() => setPaying(false)}
      />
    );
  }
  return (
    <Bingkai
      judul={kepala?.judul ?? `Halo, ${loan.businessName}`}
      sub={
        kepala?.sub ??
        (invoice
          ? `Tagihan ke ${invoice.buyerName}`
          : `Pinjaman ${formatRupiah(loan.amount)}`)
      }
    >
      {justPaidOut ? (
        <div className="kartu cair-kartu">
          <div className="langit cair-langit">
            <img className="awan" src="/d/awan-1.svg" alt="" />
            <div className="pesawat cair-pesawat" aria-hidden="true">
              <img src="/d/pesawat.svg" alt="" />
            </div>
          </div>
          <div className="cair-isi">
            <span className="chip c-r">Berjalan</span>
            <p className="k">
              Dana {formatRupiah(loan.amount)} sudah cair ke saldo kamu. Bayar
              supplier atau tarik ke rekeningmu di bagian saldo di bawah.
            </p>
          </div>
        </div>
      ) : null}
      {next ? (
        <div
          className="melayang inv rak-utama"
          style={{ "--r": "0deg" } as React.CSSProperties}
        >
          <img className="rak-awan" src="/d/awan-1.svg" alt="" />
          <div className="rak-utama-atas">
            <span className="chip c-kaca">
              {invoice ? "Tagihan" : "Cicilan terdekat"}
            </span>
            <span className="k pudar">{formatHari(next.dueDate)}</span>
          </div>
          <p className="n rak-angka">{formatRupiah(suggested)}</p>
          <p className="k pudar">
            {invoice
              ? `Sekali bayar · ${loan.businessName}`
              : `Cicilan ${nextRow?.seq ?? 1} dari ${loan.installments.length} · ${loan.businessName}`}
          </p>
          {balance !== null ? (
            <p className="kk pudar">
              Saldo kamu {formatRupiah(balance)}
              {short ? " · belum cukup untuk pembayaran ini" : ""}.
            </p>
          ) : null}
          {short ? (
            <button
              type="button"
              className="button primary btn btn-krem btn-lebar"
              disabled={busy !== null}
              onClick={payOnPage}
            >
              {busy === "page" ? "Membuka…" : "Bayar sekarang"}
            </button>
          ) : (
            <button
              type="button"
              className="button primary btn btn-krem btn-lebar"
              onClick={() => setPaying(true)}
            >
              {invoice ? "Bayar tagihan" : "Bayar cicilan"}
            </button>
          )}
        </div>
      ) : null}
      {short ? (
        <button type="button" className="link" onClick={onTopUp}>
          Isi saldo dulu
        </button>
      ) : (
        <button
          type="button"
          className="button btn btn-garis btn-lebar"
          disabled={busy !== null}
          onClick={payOnPage}
        >
          {busy === "page" ? "Membuka…" : "Bayar dari bank atau dompet digital"}
        </button>
      )}
      <p className="kk redup">{CARA_BAYAR}</p>
      <SisaBaris loan={loan} />
      {invoice ? (
        <>
          <InvoiceFacts loan={loan} />
          <p className="k redup">
            Setelah {invoice.buyerName} membayar fakturmu, lunasi di sini. Boleh
            lebih cepat dari jatuh tempo.
          </p>
        </>
      ) : (
        <>
          <div className="bag">
            <h2>Cicilan berikutnya</h2>
            <button
              type="button"
              className="tautan"
              onClick={() => setPeta(true)}
            >
              Buka map
            </button>
          </div>
          <TumpukCicilan rows={due} />
        </>
      )}
      <UbinRak />
    </Bingkai>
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
    <TelatIsi
      loan={loan}
      busy={busy}
      run={run}
      balance={balance}
      {...(onTopUp ? { onTopUp } : {})}
      macet
    />
  );
}

/** A loan paid off (designs Peminjam-Lunas and Bukti-Lunas). */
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
    <Bingkai
      judul="Pinjaman lunas."
      sub={
        invoice
          ? "Tagihan sudah dibayar penuh."
          : hitung
            ? `Semua ${n} cicilan sudah dibayar.`
            : "Pinjaman sudah dibayar penuh."
      }
      aksi={
        <button
          type="button"
          className="button primary btn btn-lebar"
          onClick={onNew}
        >
          Ajukan lagi
        </button>
      }
    >
      <div
        className="berkas r melayang lunas-map"
        style={{ "--r": "-2deg" } as React.CSSProperties}
      >
        <div className="isi">
          <div className="bag">
            <b className="lunas-judul">{loan.businessName}</b>
            <span className="stempel kapital">Lunas</span>
          </div>
          {hitung ? (
            <div className="seg8" aria-hidden="true">
              {loan.installments.map((row) => (
                <i key={row.seq} className="l" />
              ))}
            </div>
          ) : null}
          <div className="lunas-bar">
            <Bar kiri="Pokok" kanan={formatRupiah(loan.amount)} />
            <Bar kiri="Total dibayar" kanan={formatRupiah(loan.totalDue)} />
            {hitung ? <Bar kiri="Cicilan" kanan={`${n} dari ${n}`} /> : null}
            <Bar kiri="Mulai" kanan={formatDay(loan.createdAt)} />
            <Bar kiri="Nomor bukti" kanan={loan.id.slice(0, 8).toUpperCase()} />
          </div>
        </div>
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          Kamu sudah mengembalikan {formatRupiah(loan.totalDue)} untuk pinjaman{" "}
          {formatRupiah(loan.amount)}. Ringkasannya tetap ada di Riwayat.
        </span>
      </p>
    </Bingkai>
  );
}

/** Loans that are over, kept on the shelf as closed folders. */
export function RakSelesai({ loans }: { loans: DirectLoan[] }) {
  const done = loans.filter((loan) => loan.status === "repaid");
  if (done.length === 0) return null;
  return (
    <section className="isi-tumpuk rapat" aria-labelledby="selesai">
      <div className="bag">
        <h2 id="selesai">Selesai</h2>
      </div>
      {done.map((loan) => (
        <div key={loan.id} className="berkas r">
          <div className="isi">
            <div className="bag">
              <b>{loan.businessName}</b>
              <span className="chip c-r">Lunas</span>
            </div>
            <p className="k redup">
              Kamu mengembalikan {formatRupiah(loan.totalDue)} untuk pinjaman{" "}
              {formatRupiah(loan.amount)}. Diajukan {formatDay(loan.createdAt)}.
            </p>
          </div>
        </div>
      ))}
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
    <Bingkai
      judul="Belum bisa disetujui"
      sub="Tidak ada biaya apa pun."
      aksi={
        <button
          type="button"
          className="button primary btn btn-lebar"
          onClick={onNew}
        >
          Ajukan lagi
        </button>
      }
    >
      <div className="kartu p kosong-kartu">
        <span className="ico" aria-hidden="true">
          <Ikon nama="info" />
        </span>
        <h2 className="j j3">Alasannya</h2>
        <p className="redup">
          {(loan.product === "invoice" && loan.rejectReason
            ? INVOICE_REFUSAL[loan.rejectReason]
            : undefined) ?? REFUSAL[loan.rejectReason ?? "GRADE_D"]}
        </p>
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          {loan.product === "invoice"
            ? "Kamu bisa mengajukan lagi dengan faktur lain. Tidak ada biaya apa pun."
            : "Kamu bisa mengajukan lagi setelah pemasukan usahamu lebih stabil. Tidak ada biaya apa pun."}
        </span>
      </p>
    </Bingkai>
  );
}
