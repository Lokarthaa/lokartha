"use client";

import {
  BORROWER_MAX_APR_BPS,
  ICS_RULES_V1,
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
  useRef,
  useState,
} from "react";
import { type Terjemah, useBahasa, useT } from "@/components/d/bahasa";
import { TransaksiBerhasil } from "@/components/d/berhasil";
import { Ikon, type NamaIkon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
import {
  type BarisMap,
  type KeadaanSekat,
  LegendaMap,
  Map3D,
} from "@/components/d/map-3d";
import { useToast } from "@/components/d/toast";
import { useBayarCicilan } from "@/components/saldo-wallet-bind";
import { ApiError } from "@/lib/api";
import { type Bahasa, LOKAL, type Teks } from "@/lib/bahasa";
import { nextInstallment } from "@/lib/borrower";
import { borrowerErrorMessage } from "@/lib/borrower-copy";
import {
  buatCerita,
  JENIS_USAHA,
  LAMA_USAHA,
  namaPilihan,
} from "@/lib/cerita-usaha";
import {
  AMOUNT,
  type DirectLoan,
  INVOICE_CLOSES_DAYS,
  installmentCount,
  lamaPinjam,
  type MatchPreview,
  perCicilan,
  planSchedule,
  TENOR_DAYS,
  tiapCicilan,
  WEEKS,
} from "@/lib/direct";
import {
  DEFAULT_DAYS,
  FUNDING_DAYS,
  HARI_PER,
  heroQuote,
  LATE_FEE,
  lamaDari,
  NAMA_SATUAN,
  QRIS_MONTHS,
  readCarried,
  SATUAN,
  type Satuan,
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
  A: { id: "Sangat baik", en: "Very good" },
  B: { id: "Baik", en: "Good" },
  C: { id: "Cukup", en: "Fair" },
  D: { id: "Belum memenuhi", en: "Not yet eligible" },
} as const;

/** The rating in words, for lenders. Borrowers never see it. */
export function GradeBadge({ grade }: { grade: keyof typeof GRADE_WORD }) {
  const t = useT();
  return (
    <span className="grade-line">
      {t("Penilaian usaha", "Business rating")}: {t(GRADE_WORD[grade])}
    </span>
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
  rail,
  chip,
  aksiAtas,
  namaLangkah,
  fokus,
  children,
}: {
  /** A task step: plain title and no sky on a desktop. */
  fokus?: boolean;
  judul: ReactNode;
  sub?: ReactNode;
  langkah?: 1 | 2 | 3;
  /** The desktop's right column (on a phone it follows the page). */
  rail?: ReactNode;
  /** A small label over the title in the desktop banner. */
  chip?: ReactNode;
  /** Buttons on the right of the desktop banner. */
  aksiAtas?: ReactNode;
  namaLangkah?: [string, string, string];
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
  const t = useT();
  const ctx = useContext(BingkaiCtx);
  const atas = ctx.atas;
  const bawah = polos ? null : (ctx.bawah ?? null);
  // The shared saldo and notices go beside the page on a desktop.
  const kanan2 =
    rail || bawah ? (
      <>
        {rail}
        {bawah}
      </>
    ) : undefined;
  return (
    <Layar
      peran="peminjam"
      judul={judul}
      sub={sub}
      {...(kanan2 ? { rail: kanan2 } : {})}
      {...(chip ? { chip } : {})}
      {...(aksiAtas ? { aksiAtas } : {})}
      {...(fokus !== undefined ? { fokus } : {})}
      {...(langkah
        ? {
            namaLangkah:
              namaLangkah ??
              ([
                t("Cek identitas", "ID check"),
                t("Data usaha", "Business data"),
                t("Pengingat", "Reminders"),
              ] as [string, string, string]),
          }
        : {})}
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
  const t = useT();
  const lolos = identitas === "verified";
  const langkah = [
    {
      kunci: "identitas" as const,
      judul: t("Cek identitas", "ID check"),
      ket: lolos
        ? t("Sudah lolos", "Passed")
        : identitas === "failed"
          ? t("Perlu diulang", "Needs another try")
          : t("KTP dan foto wajah", "ID card and a selfie"),
      selesai: lolos,
      bisa: !lolos,
    },
    {
      kunci: "rekening" as const,
      judul: t("Hubungkan rekening usaha", "Connect your business account"),
      ket: lolos
        ? t("Saat kamu mengajukan", "When you apply")
        : t("Setelah cek identitas", "After the ID check"),
      selesai: false,
      bisa: lolos,
    },
    ...(pengingat === null
      ? []
      : [
          {
            kunci: "pengingat" as const,
            judul: t("Sambungkan pengingat", "Turn on reminders"),
            ket: pengingat
              ? t("Sudah tersambung", "Connected")
              : t("Opsional", "Optional"),
            selesai: pengingat,
            bisa: !pengingat,
          },
        ]),
  ];
  const n = langkah.length;
  const selesai = langkah.filter((l) => l.selesai).length;
  return (
    <Bingkai
      judul={t("Selamat datang", "Welcome")}
      sub={t(
        `${n - selesai === 1 ? "Satu" : n - selesai === 2 ? "Dua" : "Tiga"} langkah lagi sebelum bisa mengajukan.`,
        `${n - selesai === 1 ? "One more step" : `${n - selesai} more steps`} before you can apply.`,
      )}
    >
      <div className="kartu baru-kartu">
        <div className="langit baru-langit">
          <img className="awan" src="/d/awan-1.svg" alt="" />
          <img className="ilus" src="/d/ilus-warung.svg" alt="" />
        </div>
        <div className="baru-isi">
          <h2 className="j j3">
            {t("Rakmu masih kosong", "Your shelf is empty")}
          </h2>
          <p className="redup">
            {t(
              "Begitu pinjaman pertama cair, map cicilannya muncul di sini.",
              "Once your first loan is paid out, its payment folder shows up here.",
            )}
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
              {l.selesai
                ? t("Selesai", "Done")
                : l.bisa
                  ? t("Mulai", "Start")
                  : t("Nanti", "Later")}
            </span>
          </button>
        ))}
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          {t(
            <>
              Belum punya QRIS {QRIS_MONTHS} bulan? Kamu tetap bisa menyiapkan
              akun sekarang.
            </>,
            <>
              Haven't had QRIS for {QRIS_MONTHS} months yet? You can still set
              up your account now.
            </>,
          )}
        </span>
      </p>
    </Bingkai>
  );
}

/** The ID card from the design, tilting under a finger. Decoration only. */
/** Three clicks within {@link KETUK_JEDA} ms count as the hidden demo gesture. */
export const KETUK_JEDA = 600;
export const KETUK_PERLU = 3;

/** Advances the tap counter; `pukul` is true on the third quick tap. */
export function hitungKetuk(
  lalu: { n: number; t: number },
  now: number,
): { next: { n: number; t: number }; pukul: boolean } {
  const n = now - lalu.t < KETUK_JEDA ? lalu.n + 1 : 1;
  if (n >= KETUK_PERLU) return { next: { n: 0, t: 0 }, pukul: true };
  return { next: { n, t: now }, pukul: false };
}

function KartuKtp({ onDemo }: { onDemo?: () => void }) {
  const t = useT();
  const [m, setM] = useState({ x: 6, y: -10 });
  // A demo skip hides here: three quick clicks on the card run it, so a
  // presenter never shows a "skip" button. Does nothing without onDemo.
  const ketuk = useRef<{ n: number; t: number }>({ n: 0, t: 0 });
  const coba = () => {
    if (!onDemo) return;
    const { next, pukul } = hitungKetuk(ketuk.current, Date.now());
    ketuk.current = next;
    if (pukul) onDemo();
  };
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
      onClick={coba}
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
          <b className="k">{t("KARTU IDENTITAS", "ID CARD")}</b>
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
      <p className="kk redup">
        {t("Gerakkan jari di atas kartu", "Move your finger over the card")}
      </p>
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
  peringatan,
}: {
  side?: "borrower" | "lender";
  status: "pending" | "verified" | "failed";
  busy: string | null;
  onStart: () => void;
  onRefresh: () => void;
  onDemo?: () => void;
  /** The lender screen's error notice; the borrower's comes with Bingkai. */
  peringatan?: ReactNode;
}) {
  const t = useT();
  const gagal = status === "failed";
  const mulai = (
    <button
      type="button"
      className="button primary btn btn-lebar"
      disabled={busy !== null}
      onClick={onStart}
    >
      {busy === "identity"
        ? t("Membuka…", "Opening…")
        : gagal
          ? t("Ulangi cek identitas", "Try the ID check again")
          : t("Mulai cek identitas", "Start the ID check")}
    </button>
  );
  // The ID card art: a demo can skip the whole check without a provider. A
  // lender gets a visible button; a borrower triple-clicks (or triple-taps) the
  // card, or uses the hidden button below it, so no "skip" is shown to the room.
  const visual = gagal ? (
    <div className="awas kyc-awas" role="alert">
      <Ikon nama="awas" />
      <div>
        <p className="b">
          {t("Pengecekan belum berhasil", "The check didn't go through")}
        </p>
        <p className="k">
          {t(
            "Foto KTP atau wajah belum terbaca. Foto ulang di tempat terang, tanpa pantulan cahaya.",
            "We couldn't read the ID card or the selfie. Take them again somewhere bright, without glare.",
          )}
        </p>
      </div>
    </div>
  ) : (
    <div className="kyc-visual">
      <KartuKtp onDemo={onDemo && busy === null ? onDemo : undefined} />
      {onDemo && side === "borrower" ? (
        <button
          type="button"
          className="lewati-demo"
          tabIndex={-1}
          aria-hidden="true"
          disabled={busy !== null}
          onClick={onDemo}
        >
          {busy === "identity-demo" ? "…" : "·"}
        </button>
      ) : null}
    </div>
  );
  const rincian = (
    <>
      <div className="kartu p">
        <Li
          ikon="dokumen"
          warna="l"
          judul={t("Foto KTP", "Photo of your ID card")}
          ket={t(
            "Pastikan tulisan terbaca jelas",
            "Make sure the text is easy to read",
          )}
        />
        <Li
          ikon="orang"
          warna="d"
          judul={t("Foto wajah", "A selfie")}
          ket={t(
            "Ikuti petunjuk di layar, kurang dari 1 menit",
            "Follow the steps on screen, under a minute",
          )}
        />
      </div>
      <p className="info">
        <Ikon nama="tameng" />
        <span>
          {t(
            "Pemeriksaan dilakukan oleh penyedia cek identitas. Lokartha hanya menerima hasilnya: lolos atau tidak.",
            "An ID verification provider does the check. Lokartha only gets the result: passed or not.",
          )}
        </span>
      </p>
      <details className="kartu p lipat">
        <summary className="b">
          {t("Kenapa perlu?", "Why is this needed?")}
        </summary>
        <p className="k redup">
          {side === "lender"
            ? t(
                "Cek identitas memastikan setiap peminjam dan pendana orang yang nyata. Setelah lolos, kamu bisa mendanai.",
                "The ID check makes sure every borrower and lender is a real person. Once you pass, you can start funding.",
              )
            : t(
                "Pendana mendanai usahamu dengan uang mereka sendiri. Cek identitas memastikan setiap peminjam dan pendana orang yang nyata.",
                "Lenders fund your business with their own money. The ID check makes sure every borrower and lender is a real person.",
              )}
        </p>
      </details>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onRefresh}
      >
        {t("Sudah selesai? Periksa lagi", "Done? Check again")}
      </button>
    </>
  );
  if (side === "lender") {
    return (
      <Layar
        peran="pendana"
        judul={t("Cek identitas", "ID check")}
        sub={t(
          "Supaya semua orang di Lokartha terbukti nyata, sebelum kamu bisa mendanai.",
          "So everyone on Lokartha is a proven real person, before you can fund.",
        )}
        rail={<div className="kyc-rincian">{rincian}</div>}
        aksi={
          <>
            {mulai}
            {onDemo ? (
              <button
                type="button"
                className="button btn btn-garis btn-lebar"
                disabled={busy !== null}
                onClick={onDemo}
              >
                {busy === "identity-demo"
                  ? t("Memeriksa…", "Checking…")
                  : t("Pakai KTP demo", "Use a demo ID")}
              </button>
            ) : null}
          </>
        }
      >
        <div className="isi-tumpuk">
          {peringatan}
          <div className="kyc-utama">{visual}</div>
        </div>
      </Layar>
    );
  }
  return (
    <Bingkai
      judul={t("Cek identitas", "ID check")}
      sub={t(
        "Supaya pendana tahu peminjamnya orang nyata.",
        "So lenders know the borrower is a real person.",
      )}
      langkah={1}
      rail={<div className="kyc-rincian">{rincian}</div>}
      aksi={mulai}
    >
      <div className="kyc-utama">{visual}</div>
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
  const t = useT();
  return (
    <Bingkai
      judul={t("Pengingat cicilan", "Payment reminders")}
      sub={t(
        "Dapat kabar kalau cicilan telat. Boleh dilewati.",
        "Get a message if a payment is late. You can skip this.",
      )}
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
            {t("Sambungkan Telegram", "Connect Telegram")}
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
            {t(
              "Cicilan usahamu sudah telat 1 hari. Bayar dari aplikasi supaya denda berhenti bertambah.",
              "Your business payment is 1 day late. Pay in the app so the late fee stops growing.",
            )}
          </p>
        </div>
      </div>
      <div className="kartu p rapat">
        <Li
          ikon="awas"
          warna="t"
          judul={t("Kalau cicilan telat", "If a payment is late")}
          ket={t(
            "Satu pesan tiap hari, selama 7 hari pertama",
            "One message a day, for the first 7 days",
          )}
        />
        <Li
          ikon="tameng"
          warna="r"
          judul={t("Hanya pengingat", "Reminders only")}
          ket={t(
            "Bisa dimatikan kapan saja dari Akun",
            "Turn it off any time in Account",
          )}
        />
      </div>
      <p className="muted small">
        {t(
          "Telegram akan terbuka. Tekan Start di sana, lalu kembali ke halaman ini.",
          "Telegram will open. Tap Start there, then come back to this page.",
        )}
      </p>
    </Bingkai>
  );
}

/** What is read and what is not (design Onb-DataUsaha). */
function YangDibaca({ invoice }: { invoice: boolean }) {
  const t = useT();
  return (
    <div className="kisi2">
      <div className="kartu p kecil">
        <span className="chip c-r">{t("Yang dibaca", "What we read")}</span>
        <p className="k">
          {t(
            "Mutasi 6 bulan terakhir dan riwayat QRIS",
            "The last 6 months of statements and QRIS history",
          )}
          {invoice ? t(", serta fakturmu", ", and your invoice") : ""}
        </p>
      </div>
      <div className="kartu p kecil">
        <span className="chip c-t">
          {t("Tidak dibaca", "What we don't read")}
        </span>
        <p className="k">
          {t(
            "Kata sandi, data di luar usaha, dan uangmu tidak bisa dipindah",
            "Your password, anything outside the business, and we can't move your money",
          )}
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
  busy,
  onSimulate,
  onBack,
  progress,
  portal,
}: {
  product: DirectLoan["product"];
  demo: boolean;
  busy: string | null;
  onSimulate: (bank: string) => void;
  onBack: () => void;
  /** Which of the two sources have arrived. */
  progress?: SumberData;
  /** The verification portal: the main way without links, a small option beside them. */
  portal?: {
    onOpen: (kind: keyof SumberData) => void;
    onCheck: () => void;
  };
}) {
  const t = useT();
  const [agreed, setAgreed] = useState(false);
  const locked = busy !== null || !agreed;
  // The second source: QRIS sales, or the invoice for an invoice request.
  const kedua: "qris" | "invoice" = product === "invoice" ? "invoice" : "qris";
  const next: keyof SumberData = progress?.bank === "received" ? kedua : "bank";
  return (
    <Bingkai
      judul={t("Hubungkan data usahamu", "Connect your business data")}
      sub={
        product === "invoice"
          ? t(
              "Rekening bank dan faktur dari e-Faktur, satu per satu.",
              "Your bank account and your e-Faktur invoice, one at a time.",
            )
          : t(
              "Rekening bank dan penjualan QRIS, satu per satu.",
              "Your bank account and QRIS sales, one at a time.",
            )
      }
      langkah={2}
      {...(portal
        ? {
            aksi: (
              <button
                type="button"
                className="button primary btn btn-lebar"
                disabled={locked}
                onClick={() => portal.onOpen(next)}
              >
                {busy === "connect"
                  ? t("Membuka…", "Opening…")
                  : t(TOMBOL_SUMBER[next])}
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
        {t(
          <>
            Saya setuju Lokartha membaca mutasi rekening 6 bulan, penjualan QRIS
            {product === "invoice" ? ", faktur," : ""} dan riwayat pinjaman
            saya, hanya untuk menilai pengajuan ini.
          </>,
          <>
            I agree that Lokartha may read 6 months of bank statements, QRIS
            sales{product === "invoice" ? ", the invoice," : ""} and my loan
            history, only to assess this application.
          </>,
        )}
      </label>
      {portal ? (
        <div className="kartu p">
          <h2>{t("Dua data yang dibaca", "The two things we read")}</h2>
          <ul>
            {(["bank", kedua] as const).map((sumber) => (
              <li key={sumber}>
                <b>{t(NAMA_SUMBER[sumber])}</b>:{" "}
                {t(STATUS_SUMBER[progress?.[sumber] ?? "none"])}
              </li>
            ))}
          </ul>
          <p className="k redup">
            {product === "invoice"
              ? t(
                  "Halaman bank atau e-Faktur terbuka di tab baru. Kata sandimu tidak pernah sampai ke kami. Setelah selesai, kembali ke sini.",
                  "Your bank's or e-Faktur's page opens in a new tab. Your password never reaches us. When you're done, come back here.",
                )
              : t(
                  "Halaman bank terbuka di tab baru. Kata sandimu tidak pernah sampai ke kami. Setelah selesai, kembali ke sini.",
                  "Your bank's page opens in a new tab. Your password never reaches us. When you're done, come back here.",
                )}
          </p>
          <button
            type="button"
            className="link"
            disabled={busy !== null}
            onClick={portal.onCheck}
          >
            {t("Periksa lagi", "Check again")}
          </button>
        </div>
      ) : null}
      {portal ? null : (
        <>
          <div className="bag">
            <h2>{t("Pilih sumber data", "Choose a data source")}</h2>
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
                      <span>
                        {t("Rekening bank usaha", "Business bank account")}
                      </span>
                    </span>
                    <span className="chip c-d">
                      {t("Simulasi", "Simulation")}
                    </span>
                  </button>
                ) : (
                  <span className="li mati">
                    <span className="ico" aria-hidden="true">
                      <Ikon nama="bank" />
                    </span>
                    <span className="t">
                      <b>{bank}</b>
                      <span>{t("Belum tersedia", "Not available yet")}</span>
                    </span>
                  </span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
      {demo && !portal ? (
        <p className="k redup">
          {t(
            "Pilihan bertanda simulasi membuka bank tiruan: kamu masuk di situs bank itu, mengatur datanya, lalu mengizinkan Lokartha membacanya.",
            "Options marked simulation open a practice bank: you sign in on that bank's site, set up its data, then let Lokartha read it.",
          )}
        </p>
      ) : null}
      <p className="k redup">
        {t(
          "Persetujuan diminta setiap kali data dibaca. Kamu bisa memutus hubungan kapan saja dari Akun.",
          "We ask for your permission every time we read your data. You can disconnect any time in Account.",
        )}
      </p>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onBack}
      >
        {t("Kembali", "Back")}
      </button>
    </Bingkai>
  );
}

/** The sources a borrower can paste a link for. */
type SumberLink = "bank" | "qris" | "payroll" | "ideb";
const SUMBER_LINK: readonly SumberLink[] = ["bank", "qris", "ideb", "payroll"];

/** Where the borrower copies each data link from; null when links are off. */
export type SitusSumber = Partial<
  Record<SumberLink | "invoice", string>
> | null;

/** The five data sources, in the order they are shown. */
const SUMBER_LIMA = [
  {
    kind: "bank",
    ikon: "bank",
    nama: { id: "Rekening bank", en: "Bank account" },
    isi: {
      id: "Mutasi rekening usaha 6 bulan",
      en: "6 months of business account statements",
    },
    situs: { id: "situs bank", en: "bank site" },
  },
  {
    kind: "qris",
    ikon: "qris",
    nama: { id: "Penjualan QRIS", en: "QRIS sales" },
    isi: {
      id: "Uang masuk lewat QRIS tiap hari",
      en: "Money in through QRIS each day",
    },
    situs: { id: "situs merchant QRIS", en: "QRIS merchant site" },
  },
  {
    kind: "ideb",
    ikon: "dokumen",
    nama: { id: "Riwayat pinjaman", en: "Loan history" },
    isi: {
      id: "Pinjaman di tempat lain dan apakah lancar",
      en: "Loans elsewhere and whether they're paid on time",
    },
    situs: { id: "situs laporan kredit", en: "credit report site" },
  },
  {
    kind: "payroll",
    ikon: "orang",
    nama: { id: "Slip gaji", en: "Pay slips" },
    isi: {
      id: "Kalau kamu juga menerima gaji",
      en: "If you also earn a salary",
    },
    situs: { id: "situs HR", en: "HR site" },
  },
] as const satisfies ReadonlyArray<{
  kind: SumberLink;
  ikon: NamaIkon;
  nama: Teks;
  isi: Teks;
  situs: Teks;
}>;

/**
 * Step 2 with data links (design Peminjam-Hubungkan): every source the demo
 * sites offer. Bank and QRIS are needed; the credit history is read into the
 * score when sent with them; pay slips are extra evidence. The invoice site
 * belongs to the invoice product and is only pointed at here.
 */
export function HubungkanSumber({
  busy,
  sites,
  progress,
  portal,
  onSend,
  onPortal,
  onBack,
}: {
  busy: string | null;
  sites: SitusSumber;
  progress: SumberData | null;
  /** Which sources can also be connected on a verification page. */
  portal: Partial<Record<SumberLink, boolean>>;
  /** Sends the filled links; `tanpaQris` scores from the bank alone. */
  onSend: (
    links: Partial<Record<SumberLink, string>>,
    tanpaQris: boolean,
  ) => void;
  onPortal: (kind: SumberLink) => void;
  onBack: () => void;
}) {
  const t = useT();
  const { bahasa: bhs } = useBahasa();
  const [agreed, setAgreed] = useState(false);
  const [links, setLinks] = useState<Record<SumberLink, string>>({
    bank: "",
    qris: "",
    ideb: "",
    payroll: "",
  });
  const [sending, setSending] = useState<SumberLink[]>([]);
  const masuk = (kind: SumberLink) => progress?.[kind] === "received";
  const siap = (kind: SumberLink) => tampakLink(links[kind]) && !masuk(kind);
  const akanDikirim = SUMBER_LIMA.map((s) => s.kind).filter(siap);
  const bankAda = masuk("bank") || siap("bank");
  const qrisAda = masuk("qris") || siap("qris");
  // The score needs the bank; QRIS can be skipped on purpose.
  const bisa = agreed && busy === null && akanDikirim.length > 0;
  const tanpaQris = bankAda && !qrisAda;
  // The server's word decides: a read goes on when the page is left and
  // opened again.
  const dibaca = sedangDibaca(progress);
  if (dibaca.length > 0) {
    return (
      <MembacaLink kinds={dibaca} sejak={progress?.readingSince as string} />
    );
  }
  if (busy === "connect" && sending.length > 0) {
    return <MembacaLink kinds={sending} />;
  }
  const tempel = async (kind: SumberLink) => {
    try {
      const isi = (await navigator.clipboard.readText()).trim();
      setLinks((lama) => ({ ...lama, [kind]: isi }));
    } catch {
      document.getElementById(`tempel-${kind}`)?.focus();
    }
  };
  return (
    <Bingkai
      judul={t("Hubungkan data usahamu", "Connect your business data")}
      sub={t(
        "Rekening bank dan QRIS dipakai untuk menilai. Riwayat pinjaman dan slip gaji boleh ditambah.",
        "Your bank account and QRIS are used for the assessment. You may add your loan history and pay slips.",
      )}
      langkah={2}
      aksi={
        <>
          {akanDikirim.length > 0 && !bankAda ? (
            <p className="kk redup" role="status">
              {t(
                "Data tambahan disimpan dulu, lalu dibaca bersama rekening bank.",
                "Extra data is kept first, then read together with your bank account.",
              )}
            </p>
          ) : null}
          <button
            type="button"
            className="button primary btn btn-lebar"
            disabled={!bisa}
            onClick={() => {
              const kirim = Object.fromEntries(
                akanDikirim.map((kind) => [kind, links[kind].trim()]),
              ) as Partial<Record<SumberLink, string>>;
              setSending(akanDikirim);
              onSend(kirim, tanpaQris && siap("bank"));
              setLinks({ bank: "", qris: "", ideb: "", payroll: "" });
            }}
          >
            {busy === "connect"
              ? t("Membaca data…", "Reading your data…")
              : akanDikirim.length === 0
                ? t("Tempel link dulu", "Paste a link first")
                : tanpaQris && siap("bank")
                  ? t(
                      `Kirim ${akanDikirim.length} data, tanpa QRIS`,
                      `Send ${akanDikirim.length}, without QRIS`,
                    )
                  : t(
                      `Kirim ${akanDikirim.length} data`,
                      `Send ${akanDikirim.length}`,
                    )}
          </button>
        </>
      }
    >
      {progress?.failure ? (
        <p className="notice error" role="alert">
          {borrowerErrorMessage(new ApiError(422, progress.failure), bhs)}{" "}
          {t("Kirim ulang link-nya.", "Send the links again.")}
        </p>
      ) : null}
      <YangDibaca invoice={false} />
      <label className="cek">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        {t(
          "Saya setuju Lokartha membaca data yang saya kirim di bawah ini, hanya untuk menilai pengajuan ini.",
          "I agree that Lokartha may read the data I send below, only to assess this application.",
        )}
      </label>
      <p className="k redup">
        {t(
          "Buka situsnya, masuk, salin “Link untuk dibagikan”, lalu tempel di kotaknya. Link berlaku 15 menit. Kirim beberapa sekaligus supaya dibaca bersamaan.",
          "Open the site, sign in, copy the “Share link”, then paste it in its box. A link works for 15 minutes. Send several at once so they're read together.",
        )}
      </p>
      <div className="tl">
        {SUMBER_LIMA.map((sumber) => {
          const kind = sumber.kind;
          const selesai = masuk(kind);
          const nilai = links[kind];
          const terisi = nilai.trim() !== "";
          const wajar = tampakLink(nilai);
          const wajib = kind === "bank" || kind === "qris";
          const situs = sites?.[kind];
          const gagal = progress?.[kind] === "failed";
          return (
            <section
              key={kind}
              className={`kartu tl-kartu${selesai ? " tl-selesai" : ""}`}
              aria-labelledby={`tl-judul-${kind}`}
            >
              <header className="tl-kepala">
                <span
                  className={selesai ? "ico r" : "ico l"}
                  aria-hidden="true"
                >
                  <Ikon nama={selesai ? "centang" : sumber.ikon} />
                </span>
                <span className="t">
                  <b id={`tl-judul-${kind}`}>{t(sumber.nama)}</b>
                  <span>{t(sumber.isi)}</span>
                </span>
                <span
                  className={
                    selesai
                      ? "chip c-r"
                      : wajar
                        ? "chip c-l"
                        : wajib
                          ? "chip c-p"
                          : "chip"
                  }
                >
                  {selesai
                    ? t("Sudah masuk", "Received")
                    : wajar
                      ? t("Siap dikirim", "Ready to send")
                      : gagal
                        ? t("Coba lagi", "Try again")
                        : wajib
                          ? t("Perlu", "Needed")
                          : t("Tambahan", "Optional")}
                </span>
              </header>
              {selesai ? null : (
                <>
                  <ol className="tl-langkah">
                    <li>
                      {situs ? (
                        <a
                          href={situs}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {t(
                            `Buka ${sumber.situs.id}`,
                            `Open the ${sumber.situs.en}`,
                          )}
                        </a>
                      ) : (
                        t("Buka situsnya", "Open the site")
                      )}{" "}
                      {t("dan masuk", "and sign in")}
                    </li>
                    <li>
                      {t(
                        "Salin “Link untuk dibagikan”",
                        "Copy the “Share link”",
                      )}
                    </li>
                    <li>{t("Tempel di kotak ini", "Paste it in this box")}</li>
                  </ol>
                  <div className="tl-isian">
                    <input
                      id={`tempel-${kind}`}
                      className="inp s"
                      type="url"
                      inputMode="url"
                      autoComplete="off"
                      spellCheck={false}
                      aria-label={t(
                        `Link data ${sumber.nama.id.toLowerCase()}`,
                        `${sumber.nama.en} link`,
                      )}
                      aria-invalid={terisi && !wajar}
                      placeholder="https://…"
                      value={nilai}
                      disabled={busy !== null}
                      onChange={(event) =>
                        setLinks((lama) => ({
                          ...lama,
                          [kind]: event.target.value,
                        }))
                      }
                    />
                    <button
                      type="button"
                      className="tl-aksi"
                      disabled={busy !== null}
                      onClick={() =>
                        terisi
                          ? setLinks((lama) => ({ ...lama, [kind]: "" }))
                          : tempel(kind)
                      }
                    >
                      <Ikon nama={terisi ? "tutup" : "salin"} />
                      {terisi ? t("Hapus", "Remove") : t("Tempel", "Paste")}
                    </button>
                  </div>
                  {terisi && !wajar ? (
                    <p className="bantu tl-salah" role="alert">
                      {t(
                        "Ini belum terlihat seperti link. Linknya diawali https://",
                        "That doesn't look like a link yet. Links start with https://",
                      )}
                    </p>
                  ) : null}
                  {portal[kind] ? (
                    <button
                      type="button"
                      className="link k redup"
                      disabled={busy !== null || !agreed}
                      onClick={() => onPortal(kind)}
                    >
                      {t(
                        "Atau sambungkan lewat halaman verifikasi",
                        "Or connect on the verification page",
                      )}
                    </button>
                  ) : null}
                </>
              )}
            </section>
          );
        })}
      </div>
      <p className="k redup">
        {t(
          "Persetujuan diminta setiap kali data dibaca. Kamu bisa memutus hubungan kapan saja dari Akun.",
          "We ask for your permission every time we read your data. You can disconnect any time in Account.",
        )}
      </p>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onBack}
      >
        {t("Kembali", "Back")}
      </button>
    </Bingkai>
  );
}

/** Where each source proven on the portal stands. */
type Kemajuan = "none" | "waiting" | "reading" | "received" | "failed";
export type SumberData = Record<"bank" | "qris" | "invoice", Kemajuan> &
  Partial<Record<"payroll" | "ideb", Kemajuan>> & {
    /** When the background read under way started. */
    readingSince?: string;
    /** Why the last background read failed. */
    failure?: string;
  };

/** The pasted sources being read in the background right now. */
export const sedangDibaca = (progress: SumberData | null): SumberLink[] =>
  progress?.readingSince
    ? SUMBER_LINK.filter((kind) => progress[kind] === "reading")
    : [];

const NAMA_SUMBER = {
  bank: { id: "Rekening bank", en: "Bank account" },
  qris: { id: "Penjualan QRIS", en: "QRIS sales" },
  invoice: { id: "Faktur e-Faktur", en: "e-Faktur invoice" },
} as const;
const TOMBOL_SUMBER = {
  bank: { id: "Hubungkan rekening bank", en: "Connect your bank account" },
  qris: { id: "Hubungkan data QRIS", en: "Connect your QRIS sales" },
  invoice: {
    id: "Hubungkan faktur dari e-Faktur",
    en: "Connect your invoice from e-Faktur",
  },
} as const;
const STATUS_SUMBER = {
  none: { id: "belum dihubungkan", en: "not connected yet" },
  waiting: { id: "menunggu hasil", en: "waiting for the result" },
  reading: { id: "sedang dibaca", en: "being read" },
  received: { id: "sudah diterima", en: "received" },
  failed: {
    id: "belum berhasil, coba lagi",
    en: "didn't go through, try again",
  },
} as const;

/** The two links a borrower pastes: the bank statement and the QRIS sales. */
export interface DataLinks {
  link: string;
  qrisLink: string;
}

/** A pasted value that looks like a web link. */
const tampakLink = (nilai: string): boolean =>
  /^https:\/\/\S+$/i.test(nilai.trim());

/** Seconds since `sejak` (or since it first showed), ticking every second. */
function useDetik(sejak?: string): number {
  const [mulai] = useState(() => Date.now());
  const awal = sejak ? Date.parse(sejak) : mulai;
  const hitung = () => Math.max(0, Math.floor((Date.now() - awal) / 1000));
  const [detik, setDetik] = useState(hitung);
  // biome-ignore lint/correctness/useExhaustiveDependencies: hitung only reads awal
  useEffect(() => {
    setDetik(hitung());
    const id = window.setInterval(() => setDetik(hitung()), 1000);
    return () => window.clearInterval(id);
  }, [awal]);
  return detik;
}

/** The stops a pasted link goes through, with when each starts (seconds). */
function alurBaca(kind: SumberLink, t: Terjemah) {
  return [
    {
      dari: 0,
      ikon: kind === "bank" ? "bank" : kind === "qris" ? "qris" : "dokumen",
      simpul: t("Situs", "Site"),
      judul: t(
        "Link dibuka lewat sambungan terenkripsi",
        "The link is opened over an encrypted connection",
      ),
      ket: t(
        "Pemeriksa independen membuka link-mu seperti browser, lewat HTTPS. Kata sandimu tidak ikut.",
        "An independent checker opens your link like a browser would, over HTTPS. Your password isn't sent.",
      ),
    },
    {
      dari: 2,
      ikon: "tameng",
      simpul: t("Pemeriksa", "Checker"),
      judul: t("Dibaca di ruang tertutup", "Read in a sealed room"),
      ket: t(
        "Pembacaan berjalan di perangkat khusus yang tidak bisa diutak-atik, jadi hasilnya tidak bisa dipalsukan.",
        "It's read on special hardware that can't be tampered with, so the result can't be faked.",
      ),
    },
    {
      dari: 5,
      ikon: "centang",
      simpul: t("Bukti", "Proof"),
      judul: t("Ditandatangani sebagai bukti", "Signed as proof"),
      ket: t(
        "Pemeriksa menandatangani bahwa data ini asli dari situsnya dan tidak diubah di jalan.",
        "The checker signs that this data really came from the site and wasn't changed on the way.",
      ),
    },
    {
      dari: 8,
      ikon: "dokumen",
      simpul: "Lokartha",
      judul: t("Bukti kami periksa", "We check the proof"),
      ket: t(
        "Kami cek tanda tangannya, bahwa bukti ini untuk pengajuanmu, dan masih baru.",
        "We check the signature, that the proof is for your application, and that it's fresh.",
      ),
    },
    {
      dari: 11,
      ikon: "kirim",
      simpul: t("Catatan", "Record"),
      judul: t(
        "Hanya hasil penilaian yang disimpan",
        "Only the result is kept",
      ),
      ket: t(
        "Data mentahmu dibuang. Saat kamu menerima tawaran, hanya sidik jari hasil penilaian yang dicatat di buku catatan publik yang tidak bisa diubah, tanpa data pribadi.",
        "Your raw data is thrown away. When you accept an offer, only a fingerprint of the result goes into a public record that can't be changed, with no personal data.",
      ),
    },
  ] as const;
}

/**
 * Shown while pasted links are read: how the link travels, step by step. The
 * server answers once, at the end, so the stops follow the clock; the
 * seconds are real. Several sources are read at the same time.
 */
export function MembacaLink({
  kinds,
  sejak,
}: {
  kinds: SumberLink[];
  /** When the read started on the server, so a page opened later counts right. */
  sejak?: string;
}) {
  const t = useT();
  const detik = useDetik(sejak);
  const alur = alurBaca(kinds[0] ?? "bank", t);
  const aktif = alur.reduce((a, s, i) => (detik >= s.dari ? i : a), 0);
  const nama = kinds
    .map((sumber) =>
      sumber === "bank"
        ? t("rekening", "bank statement")
        : sumber === "qris"
          ? "QRIS"
          : sumber === "ideb"
            ? t("riwayat pinjaman", "loan history")
            : t("slip gaji", "pay slips"),
    )
    .join(", ");
  return (
    <Bingkai
      judul={t(`Membaca data ${nama}`, `Reading your ${nama}`)}
      sub={
        detik < 20
          ? t(
              `Sudah ${detik} detik. Biasanya 5 sampai 20 detik.`,
              `${detik} seconds so far. It usually takes 5 to 20 seconds.`,
            )
          : t(
              `Sudah ${detik} detik. Kali ini lebih lama dari biasanya, tunggu saja. Halaman ini boleh ditinggal.`,
              `${detik} seconds so far. It's taking longer than usual; just wait. You can leave this page.`,
            )
      }
      langkah={2}
      aksi={
        <button type="button" className="button btn btn-lebar" disabled>
          {t("Sedang membaca data…", "Reading your data…")}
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
          <p className="k redup">
            {t("Kedua data dibaca bersamaan.", "Both are read together.")}
          </p>
        ) : null}
      </div>
      <div className="kartu p rapat">
        <p className="k">
          {t(
            "Pengecekan berjalan di belakang, jadi halaman ini boleh ditinggal atau ditutup. Begitu hasilnya keluar, kamu langsung dibawa ke penawaran dan dapat pemberitahuan. Kalau gagal, alasannya ditampilkan di sini.",
            "The check runs in the background, so you can leave or close this page. When the result is out you're taken straight to the offer and get a notification. If it fails, the reason shows here.",
          )}
        </p>
      </div>
    </Bingkai>
  );
}

export function ScoringCard({ invoice = false }: { invoice?: boolean }) {
  const t = useT();
  const tahap = invoice
    ? [
        t("Membaca faktur", "Reading the invoice"),
        t(
          "Mengecek pembayaran dari pembeli",
          "Checking payments from the buyer",
        ),
        t("Menghitung jumlah cair", "Working out the payout"),
      ]
    : [
        t("Membuka rekening", "Opening the account"),
        t("Memverifikasi data", "Verifying the data"),
        t("Menghitung batas pinjaman", "Working out your loan limit"),
      ];
  return (
    <Bingkai
      judul={
        invoice
          ? t("Memeriksa faktur", "Checking the invoice")
          : t("Membaca mutasi", "Reading the statement")
      }
      sub={t(
        "Halaman ini berubah sendiri begitu selesai.",
        "This page updates by itself when it's done.",
      )}
      langkah={2}
      aksi={
        <button type="button" className="button btn btn-lebar" disabled>
          {t("Sedang membaca data", "Reading your data")}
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
            ket={t("Sedang berjalan", "In progress")}
          />
        ))}
      </div>
      <p className="k redup">
        {invoice
          ? t(
              "Kami membaca faktur, mengecek pembayaran dari pembeli dan riwayat pinjamanmu, lalu menentukan jumlah cair dan biaya pinjam.",
              "We read the invoice, check the buyer's payments and your loan history, then set the payout and the borrowing cost.",
            )
          : t(
              "Kami membaca mutasi 6 bulan terakhir, menghitung pemasukan dan pengeluaran, mengecek riwayat pinjaman, lalu menentukan biaya pinjam.",
              "We read the last 6 months of statements, add up money in and out, check your loan history, then set the borrowing cost.",
            )}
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
  const t = useT();
  const invoice = loan.product === "invoice";
  return (
    <Bingkai
      judul={
        invoice
          ? t("Cek faktur dan pemasukan", "Invoice and income check")
          : t("Hubungkan rekening usaha", "Connect your business account")
      }
      sub={
        invoice
          ? t(
              "Hasilnya menentukan biaya pinjam dan jumlah yang bisa cair.",
              "The result sets the borrowing cost and how much can be paid out.",
            )
          : t(
              "Kami membaca mutasi untuk menghitung berapa yang bisa kamu pinjam.",
              "We read your statement to work out how much you can borrow.",
            )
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
                {t("Pilih bank", "Choose your bank")}
              </button>
            ),
          }
        : {})}
    >
      <YangDibaca invoice={invoice} />
      <div className="bag">
        <h2>{t("Yang terjadi", "What happens")}</h2>
      </div>
      <div className="kartu p rapat">
        <Li
          ikon="bank"
          warna="l"
          judul={t("Rekening bank usaha", "Business bank account")}
          ket={
            invoice
              ? t(
                  "Kami cek fakturmu di e-Faktur, mutasi rekening bank dan penjualan QRIS 6 bulan terakhir, serta riwayat pinjamanmu.",
                  "We check your invoice on e-Faktur, the last 6 months of bank statements and QRIS sales, and your loan history.",
                )
              : t(
                  "Kami cek mutasi rekening bank dan penjualan QRIS 6 bulan terakhir serta riwayat pinjamanmu, lalu langsung menilai kelayakanmu.",
                  "We check the last 6 months of bank statements and QRIS sales and your loan history, then assess you right away.",
                )
          }
        />
        <Li
          ikon="tameng"
          warna="r"
          judul={t(
            "Kata sandi bankmu tidak kami lihat",
            "We never see your bank password",
          )}
          ket={t("Dan tidak kami simpan", "And we don't keep it")}
        />
        <Li
          ikon="mata"
          warna="d"
          judul={t("Yang dilihat pendana", "What lenders see")}
          ket={
            invoice
              ? t(
                  "Ringkasan penilaian usahamu, nama pembeli, jumlah dan tanggal faktur.",
                  "A summary of your business check, the buyer's name, and the invoice amount and date.",
                )
              : t(
                  "Hanya ringkasan penilaian dan rata-rata pemasukanmu.",
                  "Only a summary of the check and your average income.",
                )
          }
        />
      </div>
      {available ? null : (
        <div className="awas">
          <Ikon nama="info" />
          <p className="k">
            {t(
              "Pemeriksaan rekening bank belum tersedia saat ini. Coba lagi nanti; pengajuanmu aman tersimpan.",
              "Bank account checks aren't available right now. Try again later; your application is saved.",
            )}
          </p>
        </div>
      )}
      {connect ? (
        <div className="followup">
          <p className="k redup">
            {t(
              "Sudah selesai di halaman bank? Halaman ini memeriksa sendiri.",
              "Done on the bank's page? This page checks by itself.",
            )}
          </p>
          <button
            type="button"
            className="button btn btn-garis btn-k"
            disabled={busy !== null}
            onClick={onRefresh}
          >
            {busy === "refresh"
              ? t("Memeriksa…", "Checking…")
              : t("Periksa lagi", "Check again")}
          </button>
        </div>
      ) : null}
      <p className="k redup">
        {t(
          <>
            Pengajuan {loan.businessName}
            {invoice ? "" : ` ${formatRupiah(loan.amount)}`} belum dilihat
            pendana sampai langkah ini selesai.
          </>,
          <>
            Lenders won't see the {loan.businessName}
            {invoice ? "" : ` ${formatRupiah(loan.amount)}`} application until
            this step is done.
          </>,
        )}
      </p>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onCancel}
      >
        {busy === "cancel"
          ? t("Membatalkan…", "Cancelling…")
          : t("Batalkan pengajuan", "Cancel the application")}
      </button>
    </Bingkai>
  );
}

/* ------------------------------------------------------------ asking */

/** Two kinds of loan as two picture cards (design Peminjam-Ajukan). */
export function ChooseProduct({
  onLoan,
  onInvoice,
  loans = [],
}: {
  onLoan: () => void;
  /** Earlier requests, so a repeat is visible as one. */
  loans?: DirectLoan[];
  /** Left out while invoices cannot be checked. */
  onInvoice?: () => void;
}) {
  const t = useT();
  return (
    <Bingkai
      judul={t("Ajukan pinjaman", "Apply for a loan")}
      sub={t(
        "Pilih yang paling pas dengan cara uang masuk ke usahamu.",
        "Pick the one that fits how money comes into your business.",
      )}
    >
      <CatatanPernah loans={loans} />
      <div className="pilih-jenis">
        <button type="button" className="kartu jenis" onClick={onLoan}>
          <span className="jenis-gambar langit-muda">
            <img className="jenis-awan ka" src="/d/awan-1.svg" alt="" />
            <img className="ilus" src="/d/ilus-warung.svg" alt="" />
          </span>
          <span className="jenis-isi">
            <span className="jenis-judul">
              <b className="j j4">
                {t("Untuk kebutuhan usaha", "For running your business")}
              </b>
              <span className="panah" aria-hidden="true">
                <Ikon nama="kanan" />
              </span>
            </span>
            <span className="k redup">
              {t(
                "Pinjam sesuai penjualan, cicil tiap minggu dari omzet.",
                "Borrow in line with your sales, and pay back weekly from what you sell.",
              )}
            </span>
            <span className="chip-baris">
              <span className="chip c-r">
                <Ikon nama="centang" /> {t("Sampai", "Up to")}{" "}
                {formatRupiah(AMOUNT.max)}
              </span>
              <span className="chip c-l">
                {t(
                  `Mulai ${TENOR_DAYS.min} hari, lamanya bebas`,
                  `From ${TENOR_DAYS.min} days, any length`,
                )}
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
              <b className="j j4">
                {t("Dari tagihan pembeli", "From a buyer's invoice")}
              </b>
              <span className="panah" aria-hidden="true">
                <Ikon nama="kanan" />
              </span>
            </span>
            <span className="k redup">
              {t(
                "Faktur sudah ada tapi belum dibayar? Cairkan 70% dulu, Rp25 juta sampai Rp150 juta. Bayar sekaligus saat jatuh tempo.",
                "Have an invoice that isn't paid yet? Get 70% now, Rp25 million to Rp150 million. Pay it back in one go when it's due.",
              )}
            </span>
            <span className="chip-baris">
              {onInvoice ? (
                <span className="chip c-r">
                  <Ikon nama="centang" /> {t("Bisa diajukan", "You can apply")}
                </span>
              ) : (
                <span className="chip">
                  {t("Belum tersedia", "Not available yet")}
                </span>
              )}
              <span className="chip c-d">
                {t("Pembeli harus konfirmasi", "The buyer must confirm")}
              </span>
            </span>
          </span>
        </button>
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          {t(
            `Syaratnya: usahamu sudah menerima pembayaran QRIS minimal ${QRIS_MONTHS} bulan.`,
            `To apply, your business must have taken QRIS payments for at least ${QRIS_MONTHS} months.`,
          )}
        </span>
      </p>
    </Bingkai>
  );
}

/** The units a term or a payment spacing is typed in; a month counts as 30 days. */

const PILIHAN_MINGGU = [4, 8, 12].filter(
  (w) => w >= WEEKS.min && w <= WEEKS.max,
);
const PILIHAN_JUMLAH = [2_000_000, 5_000_000, 10_000_000, 25_000_000].filter(
  (v) => v >= AMOUNT.min && v <= AMOUNT.max,
);
const angka = (n: number): string =>
  n.toLocaleString("id-ID", { maximumFractionDigits: 0 });

/** Step 1 of asking (design Peminjam-Penawaran, t("Mau pinjam berapa?", "How much do you need?")). */
/** The shortest story of a business that is worth a lender reading. */
const TENTANG_MIN = 30;

export function ApplyForm({
  busy,
  onSubmit,
  onKembali,
}: {
  busy: string | null;
  /** Back to choosing what to apply for, without sending anything. */
  onKembali?: () => void;
  onSubmit: (body: {
    businessName: string;
    purpose: string;
    amount: number;
    tenorDays: number;
    everyDays: number;
    maxAprBps: number;
  }) => void;
}) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const [businessName, setBusinessName] = useState("");
  const [jenis, setJenis] = useState("");
  const [lama, setLama] = useState("");
  const [tentang, setTentang] = useState("");
  const [rencana, setRencana] = useState("");
  const [amount, setAmount] = useState(0);
  /** The term as typed: a number and its unit. */
  const [lamaAngka, setLamaAngka] = useState(
    String(PILIHAN_MINGGU[0] ?? WEEKS.min),
  );
  const [lamaSatuan, setLamaSatuan] = useState<Satuan>("minggu");
  /** How often to pay: every N units, or once at the end. */
  const [tiapAngka, setTiapAngka] = useState("1");
  const [tiapSatuan, setTiapSatuan] = useState<Satuan | "akhir">("minggu");
  /** The highest yearly rate they can pay, as typed in percent. */
  const [batasTeks, setBatasTeks] = useState(
    String(BORROWER_MAX_APR_BPS.default / 100),
  );
  const batas = Math.round(Number(batasTeks.replace(",", ".")) * 100);
  const batasOk =
    Number.isFinite(batas) &&
    batas >= BORROWER_MAX_APR_BPS.min &&
    batas <= BORROWER_MAX_APR_BPS.max;
  // What was typed on the landing page, if the visitor came from there.
  useEffect(() => {
    const carried = readCarried(window.location.search);
    if (!carried) return;
    setAmount(carried.amount);
    const lamaBawaan = lamaDari(carried.tenorDays);
    setLamaAngka(String(lamaBawaan.angka));
    setLamaSatuan(lamaBawaan.satuan);
  }, []);
  const tenorDays = (Number(lamaAngka) || 0) * HARI_PER[lamaSatuan];
  const weeks = Math.max(1, Math.round(tenorDays / 7));
  const tenorOk = tenorDays >= TENOR_DAYS.min && tenorDays <= TENOR_DAYS.max;
  // The spacing actually sent: one payment at the end is the whole term.
  const tiap =
    tiapSatuan === "akhir"
      ? tenorDays
      : (Number(tiapAngka) || 0) * HARI_PER[tiapSatuan];
  const tiapOk = tiap >= 1 && tiap <= tenorDays;
  const amountOk = amount >= AMOUNT.min && amount <= AMOUNT.max;
  const lengkap =
    amountOk &&
    tenorOk &&
    tiapOk &&
    batasOk &&
    businessName.trim() !== "" &&
    jenis !== "" &&
    lama !== "" &&
    tentang.trim().length >= TENTANG_MIN &&
    rencana.trim() !== "";
  // What still blocks the button, in the order it appears on the form.
  const kurang = [
    amountOk ? null : t("jumlah pinjaman", "loan amount"),
    tenorOk ? null : t("lama pinjam", "loan term"),
    tiapOk ? null : t("jadwal cicilan", "payment schedule"),
    batasOk ? null : t("bunga paling tinggi", "highest rate"),
    businessName.trim() !== "" ? null : t("nama usaha", "business name"),
    jenis !== "" ? null : t("jenis usaha", "type of business"),
    lama !== "" ? null : t("lama usaha", "how long it's been running"),
    tentang.trim().length >= TENTANG_MIN
      ? null
      : t(
          `cerita usaha (${tentang.trim().length} dari ${TENTANG_MIN} huruf)`,
          `about your business (${tentang.trim().length} of ${TENTANG_MIN} characters)`,
        ),
    rencana.trim() !== ""
      ? null
      : t("rencana pakai uang", "what the money is for"),
  ].filter((item): item is string => item !== null);
  const geser = Math.min(Math.max(amount, AMOUNT.min), AMOUNT.max);
  const quote =
    tenorOk && tiapOk
      ? heroQuote(amount, weeks, todayIso(), {
          tenorDays,
          everyDays: tiap,
          ...(batasOk ? { aprBps: batas } : {}),
        })
      : null;
  const satuCicilan = quote?.rows.length === 1;
  const judulPerkiraan = satuCicilan
    ? t("Perkiraan yang dibayar di akhir", "Estimated payment at the end")
    : t(
        `Perkiraan cicilan ${tiapCicilan(tiap, tenorDays).id}`,
        `Estimated payment ${tiapCicilan(tiap, tenorDays).en}`,
      );

  const perkiraan = quote ? (
    <div className="gelap-kartu perkiraan" aria-live="polite">
      <p className="k pudar">{judulPerkiraan}</p>
      <p className="n perkiraan-angka">
        {formatRupiah(quote.weekly)}
        <span className="perkiraan-per">{t(perCicilan(tiap, tenorDays))}</span>
      </p>
      <dl className="perkiraan-rinci">
        <div>
          <dt>{t("Lama", "Term")}</dt>
          <dd>{t(lamaPinjam(tenorDays))}</dd>
        </div>
        <div>
          <dt>{t("Berapa kali bayar", "Payments")}</dt>
          <dd>
            {quote.rows.length}
            {t("×", "×")}
          </dd>
        </div>
        <div>
          <dt>{t("Biaya", "Cost")}</dt>
          <dd>{formatRupiah(quote.cost)}</dd>
        </div>
        <div>
          <dt>{t("Total dibayar", "Total to pay")}</dt>
          <dd>{formatRupiah(quote.total)}</dd>
        </div>
      </dl>
      <p className="kk pudar perkiraan-catatan">
        {t(
          "Dihitung dengan bunga paling tinggi yang kamu pilih; angkamu bisa lebih kecil.",
          "Worked out at the highest rate you chose; yours may be lower.",
        )}
      </p>
    </div>
  ) : null;
  return (
    <Bingkai
      {...(onKembali ? { onKembali } : {})}
      judul={t("Mau pinjam berapa?", "How much do you need?")}
      sub={t(
        `Mulai ${formatRupiah(AMOUNT.min)}, paling banyak ${formatRupiah(AMOUNT.max)}.`,
        `From ${formatRupiah(AMOUNT.min)} up to ${formatRupiah(AMOUNT.max)}.`,
      )}
      fokus
      rail={
        <div className="dk-saja">
          {perkiraan ?? (
            <div className="gelap-kartu perkiraan">
              <p className="k pudar">{judulPerkiraan}</p>
              <p className="k">
                {t(
                  "Isi jumlah pinjaman untuk melihat hitungannya.",
                  "Enter an amount to see the numbers.",
                )}
              </p>
            </div>
          )}
        </div>
      }
      aksi={
        <>
          {kurang.length > 0 ? (
            <p className="kk redup" role="status">
              {t("Masih perlu diisi", "Still needed")}: {kurang.join(", ")}.
            </p>
          ) : null}
          <button
            type="submit"
            form="form-ajukan"
            className="button primary btn btn-lebar"
            disabled={busy !== null || !lengkap}
          >
            {busy === "apply"
              ? t("Mengirim…", "Sending…")
              : t("Ajukan", "Apply")}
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
            tenorDays,
            everyDays: tiap,
            maxAprBps: batas,
          });
        }}
      >
        <div className="kartu p">
          <label className="lbl" htmlFor="jml">
            {t("Mau pinjam berapa?", "How much do you need?")}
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
            {t(
              <>
                Pinjaman mulai {formatRupiah(AMOUNT.min)} sampai{" "}
                {formatRupiah(AMOUNT.max)}.
              </>,
              <>
                Loans from {formatRupiah(AMOUNT.min)} to{" "}
                {formatRupiah(AMOUNT.max)}.
              </>,
            )}
          </p>
          <input
            type="range"
            className="geser"
            aria-label={t("Geser jumlah pinjaman", "Slide to set the amount")}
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
        <div className="kartu p isi-tumpuk rapat">
          <fieldset className="kelompok">
            <legend className="lbl">
              {t("Mau pinjam berapa lama?", "How long do you need it?")}
            </legend>
            <div className="isian-satuan">
              <input
                className="inp"
                inputMode="numeric"
                aria-label={t("Lama pinjam", "Loan term")}
                aria-invalid={!tenorOk}
                value={lamaAngka}
                onChange={(e) =>
                  setLamaAngka(e.target.value.replace(/\D/g, "").slice(0, 3))
                }
              />
              <select
                className="inp"
                aria-label={t("Satuan lama pinjam", "Term unit")}
                value={lamaSatuan}
                onChange={(e) => setLamaSatuan(e.target.value as Satuan)}
              >
                {SATUAN.map((satuan) => (
                  <option key={satuan} value={satuan}>
                    {t(NAMA_SATUAN[satuan])}
                  </option>
                ))}
              </select>
            </div>
            <p className={tenorOk ? "bantu" : "bantu salah"}>
              {t(
                `Paling sebentar ${TENOR_DAYS.min} hari.`,
                `At least ${TENOR_DAYS.min} days.`,
              )}
              {tenorOk && lamaSatuan !== "hari"
                ? t(
                    ` Sama dengan ${tenorDays} hari.`,
                    ` That's ${tenorDays} days.`,
                  )
                : ""}
            </p>
          </fieldset>
          <fieldset className="kelompok">
            <legend className="lbl">
              {t("Bayar cicilannya kapan?", "How often do you pay?")}
            </legend>
            <div className="isian-satuan">
              {tiapSatuan === "akhir" ? null : (
                <>
                  <span>{t("Tiap", "Every")}</span>
                  <input
                    className="inp"
                    inputMode="numeric"
                    aria-label={t(
                      "Jarak antar cicilan",
                      "Time between payments",
                    )}
                    aria-invalid={!tiapOk}
                    value={tiapAngka}
                    onChange={(e) =>
                      setTiapAngka(
                        e.target.value.replace(/\D/g, "").slice(0, 3),
                      )
                    }
                  />
                </>
              )}
              <select
                className="inp"
                aria-label={t("Satuan jarak cicilan", "Payment spacing unit")}
                value={tiapSatuan}
                onChange={(e) =>
                  setTiapSatuan(e.target.value as Satuan | "akhir")
                }
              >
                {SATUAN.map((satuan) => (
                  <option key={satuan} value={satuan}>
                    {t(NAMA_SATUAN[satuan])}
                  </option>
                ))}
                <option value="akhir">
                  {t("Sekali di akhir", "Once at the end")}
                </option>
              </select>
            </div>
            {tiapOk ? null : (
              <p className="bantu salah">
                {t(
                  `Jarak cicilan paling lama ${lamaPinjam(tenorDays).id}, sama dengan lama pinjam.`,
                  `Payments can be at most ${lamaPinjam(tenorDays).en} apart, the length of the loan.`,
                )}
              </p>
            )}
            {quote ? (
              <p className="bantu">
                {satuCicilan
                  ? t(
                      `Dibayar sekali, ${lamaPinjam(tenorDays).id} setelah dana cair.`,
                      `Paid once, ${lamaPinjam(tenorDays).en} after the payout.`,
                    )
                  : t(
                      `${quote.rows.length} kali bayar, ${tiapCicilan(tiap, tenorDays).id}. Cicilan pertama ${tiap} hari setelah dana cair.`,
                      `${quote.rows.length} payments, ${tiapCicilan(tiap, tenorDays).en}. The first is due ${tiap} days after the payout.`,
                    )}
              </p>
            ) : null}
          </fieldset>
          <fieldset className="kelompok">
            <legend className="lbl">
              {t(
                "Bunga paling tinggi yang sanggup kamu bayar",
                "The highest rate you can pay",
              )}
            </legend>
            <div className="isian-satuan">
              <input
                className="inp"
                inputMode="decimal"
                aria-label={t("Bunga paling tinggi", "Highest rate")}
                aria-invalid={!batasOk}
                value={batasTeks}
                onChange={(e) =>
                  setBatasTeks(
                    e.target.value.replace(/[^\d.,]/g, "").slice(0, 5),
                  )
                }
              />
              <span>{t("% per tahun", "% a year")}</span>
            </div>
            <div className="chip-baris cepat">
              {[800, 900, 1_000, 1_200].map((bps) => (
                <button
                  key={bps}
                  type="button"
                  className={batas === bps ? "chip on" : "chip"}
                  aria-pressed={batas === bps}
                  onClick={() => setBatasTeks(String(bps / 100))}
                >
                  {formatBps(bps)}
                </button>
              ))}
            </div>
            <p className={batasOk ? "bantu" : "bantu salah"}>
              {batasOk
                ? t(
                    "Sudah termasuk semua biaya. Kami carikan pendana dengan bunga serendah mungkin, dan tidak akan lebih dari angka ini.",
                    "All costs included. We find lenders at the lowest rate we can, and never above this.",
                  )
                : t(
                    `Isi antara ${formatBps(BORROWER_MAX_APR_BPS.min)} dan ${formatBps(BORROWER_MAX_APR_BPS.max)}.`,
                    `Enter between ${formatBps(BORROWER_MAX_APR_BPS.min)} and ${formatBps(BORROWER_MAX_APR_BPS.max)}.`,
                  )}
            </p>
          </fieldset>
        </div>
        {perkiraan ? <div className="hp-saja">{perkiraan}</div> : null}
        {quote ? (
          <PratinjauMap
            rows={quote.rows}
            tiap={tiap}
            tenorDays={tenorDays}
            judul={businessName.trim() || t("Modal usaha", "Working capital")}
            catatan={t(
              "Perkiraan. Tanggal pasti ditentukan saat dana cair.",
              "An estimate. The exact dates are set when the money is paid out.",
            )}
          />
        ) : null}
        <div className="kartu p isi-tumpuk rapat">
          <div>
            <label className="lbl" htmlFor="nama-usaha">
              {t("Nama usaha", "Business name")}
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
            <legend className="lbl">
              {t("Jenis usahamu", "Type of business")}
            </legend>
            <div className="chip-baris cepat">
              {JENIS_USAHA.map((nama) => (
                <button
                  key={nama}
                  type="button"
                  className={nama === jenis ? "chip on" : "chip"}
                  aria-pressed={nama === jenis}
                  onClick={() => setJenis(nama)}
                >
                  {namaPilihan(nama, bhs)}
                </button>
              ))}
            </div>
          </fieldset>
          <fieldset className="kelompok">
            <legend className="lbl">
              {t(
                "Sudah berapa lama usaha berjalan?",
                "How long has the business been running?",
              )}
            </legend>
            <div className="chip-baris cepat">
              {LAMA_USAHA.map((nama) => (
                <button
                  key={nama}
                  type="button"
                  className={nama === lama ? "chip on" : "chip"}
                  aria-pressed={nama === lama}
                  onClick={() => setLama(nama)}
                >
                  {namaPilihan(nama, bhs)}
                </button>
              ))}
            </div>
          </fieldset>
          <div>
            <label className="lbl" htmlFor="tentang-usaha">
              {t("Ceritakan usahamu", "Tell us about your business")}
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
              placeholder={t(
                "Apa yang dijual, siapa pelanggannya, dan seperti apa hari-harimu berjualan.",
                "What you sell, who your customers are, and what a usual day of selling looks like.",
              )}
            />
            <p className="bantu">
              {tentang.trim().length < TENTANG_MIN
                ? t(
                    `Tulis sedikitnya ${TENTANG_MIN} huruf. Dilihat pendana saat memilih.`,
                    `Write at least ${TENTANG_MIN} characters. Lenders read this when they choose.`,
                  )
                : t(
                    "Dilihat pendana saat memilih.",
                    "Lenders read this when they choose.",
                  )}
            </p>
          </div>
          <div>
            <label className="lbl" htmlFor="rencana-dana">
              {t(
                "Uang pinjaman ini mau dipakai untuk apa?",
                "What will you use the money for?",
              )}
            </label>
            <textarea
              id="rencana-dana"
              className="inp s area"
              required
              rows={3}
              maxLength={300}
              value={rencana}
              onChange={(e) => setRencana(e.target.value)}
              placeholder={t(
                "Misalnya: beli stok beras dan minyak untuk dua bulan, supaya bisa melayani pesanan katering.",
                "For example: buy two months of rice and cooking oil so you can take catering orders.",
              )}
            />
            <p className="bantu">
              {t(
                "Sebut apa yang dibeli dan hasil yang kamu harapkan.",
                "Say what you'll buy and what you hope it brings.",
              )}
            </p>
          </div>
        </div>
      </form>
    </Bingkai>
  );
}

/** "?" that opens a short explanation above it (design `.tip`). */
function Tip({ label, children }: { label: string; children: string }) {
  const t = useT();
  const [buka, setBuka] = useState(false);
  return (
    <span className="tip">
      <button
        type="button"
        className="tanya tanya-kaca"
        aria-expanded={buka}
        aria-label={t(`Apa itu ${label}?`, `What is ${label}?`)}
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
  const t = useT();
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
          {t("Kalau telat berapa hari?", "What if it's a few days late?")}
        </label>
        <span className="chip c-t">
          {hari === 0
            ? t("Tepat waktu", "On time")
            : t(`${hari} hari`, `${hari} ${hari === 1 ? "day" : "days"}`)}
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
        <span className="redup">{t("Denda", "Late fee")}</span>
        <span className="b">{formatRupiah(denda)}</span>
      </div>
      <div className="baris-angka">
        <span className="redup">{t("Cicilan jadi", "Payment becomes")}</span>
        <span className="b">{formatRupiah(cicilan + denda)}</span>
      </div>
      <p className="kk redup">
        {t(
          <>
            Denda {formatBps(LATE_FEE.perDayBps)} per hari, paling banyak{" "}
            {percent(LATE_FEE.capBps)} dari pinjaman ({formatRupiah(maks)}).
          </>,
          <>
            A fee of {formatBps(LATE_FEE.perDayBps)} a day, capped at{" "}
            {percent(LATE_FEE.capBps)} of the loan ({formatRupiah(maks)}).
          </>,
        )}
      </p>
    </div>
  );
}

/** The terms the borrower is offered; nothing is listed until agreed. */
/** Where each rating starts, as the system itself sets it (PRD §4.2). */
const MULAI_NILAI = ICS_RULES_V1.grades;
const PERINGKAT = ["A", "B", "C", "D"] as const;
const RENTANG: Record<(typeof PERINGKAT)[number], string> = {
  A: `${MULAI_NILAI.A}–100`,
  B: `${MULAI_NILAI.B}–${MULAI_NILAI.A - 1}`,
  C: `${MULAI_NILAI.C}–${MULAI_NILAI.B - 1}`,
  D: `< ${MULAI_NILAI.C}`,
};

/**
 * The step between reading the data and the offer (PRD §6.1, step 4): the
 * score out of 100, the rating A to D with what it sets, and where this
 * business stands among the four.
 */
function HasilNilai({ loan }: { loan: DirectLoan }) {
  const t = useT();
  if (loan.score === null || loan.grade === null) return null;
  const skor = Math.max(0, Math.min(100, Math.round(loan.score)));
  const persen: number | undefined =
    loan.grade === "D"
      ? undefined
      : ICS_RULES_V1.limit.percentOfMonthlyLowerByGrade[loan.grade];
  return (
    <section
      className="kartu p hasil-nilai"
      aria-labelledby="hasil-nilai-judul"
    >
      <h2 id="hasil-nilai-judul" className="k">
        {t("Hasil penilaian usahamu", "Your business check result")}
      </h2>
      <div className="hasil-nilai-atas">
        <span
          className={`hasil-nilai-huruf hasil-nilai-${loan.grade}`}
          aria-hidden="true"
        >
          {loan.grade}
        </span>
        <p className="hasil-nilai-angka">
          <b>{skor}</b>
          <span> / 100</span>
        </p>
        <span className="chip c-r hasil-nilai-kata">
          {t(
            `Peringkat ${loan.grade}: ${GRADE_WORD[loan.grade].id}`,
            `Rating ${loan.grade}: ${GRADE_WORD[loan.grade].en}`,
          )}
        </span>
      </div>
      <div
        className="hasil-nilai-bar"
        role="img"
        aria-label={t(`Nilai ${skor} dari 100`, `Score ${skor} out of 100`)}
      >
        <span style={{ width: `${skor}%` }} />
      </div>
      <ol className="hasil-nilai-tangga">
        {PERINGKAT.map((huruf) => (
          <li
            key={huruf}
            aria-current={huruf === loan.grade ? "true" : undefined}
          >
            <b>{huruf}</b>
            <span>{RENTANG[huruf]}</span>
            <span>
              {huruf === "D"
                ? t("belum bisa", "not yet")
                : t(
                    `s.d. ${ICS_RULES_V1.limit.percentOfMonthlyLowerByGrade[huruf]}%`,
                    `up to ${ICS_RULES_V1.limit.percentOfMonthlyLowerByGrade[huruf]}%`,
                  )}
            </span>
          </li>
        ))}
      </ol>
      <p className="k redup">
        {persen === undefined
          ? t(
              "Peringkat ini belum bisa mendapat pinjaman.",
              "This rating can't get a loan yet.",
            )
          : t(
              `Dihitung dari pemasukan, kestabilan, dan kebiasaan usahamu. Peringkat ${loan.grade} boleh meminjam sampai ${persen}% dari rata-rata pemasukan sebulan. Bunganya dari pendana yang cocok, tidak lebih dari batasmu.`,
              `Worked out from your income, how steady it is, and your business habits. Rating ${loan.grade} may borrow up to ${persen}% of your average monthly income. The rate comes from lenders who fit, never above your limit.`,
            )}
      </p>
    </section>
  );
}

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
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const call = useApi();
  const [agreed, setAgreed] = useState(false);
  // The rate matching would set now, read for this offer.
  const [cocok, setCocok] = useState<MatchPreview | null>(null);
  useEffect(() => {
    if (loan.invoice) return;
    let batal = false;
    call<MatchPreview>(`/direct-loans/${loan.id}/match-preview`)
      .then((preview) => {
        if (!batal) setCocok(preview);
      })
      .catch(() => {});
    return () => {
      batal = true;
    };
  }, [call, loan.id, loan.invoice]);
  // No rate until a lender sets one: show the most it can be.
  const pasti = cocok?.aprBps ?? loan.aprBps ?? null;
  const bunga = pasti ?? loan.maxAprBps ?? BORROWER_MAX_APR_BPS.max;
  const tiap = loan.everyDays ?? 7;
  // The dates are fixed when the money is paid out, so the list shows the
  // order and the amounts, computed with the system's own schedule.
  const rows = loan.invoice
    ? []
    : planSchedule({
        principal: loan.amount,
        aprBps: bunga,
        tenorDays: loan.tenorDays,
        everyDays: tiap,
        startDate: todayIso(),
      });
  const kali = Math.max(1, rows.length);
  // Repriced at the matched rate once it is read; the server's figure until then.
  const totalDue =
    loan.invoice || cocok === null
      ? loan.totalDue
      : rows.reduce((total, row) => total + row.amount, 0);
  const weekly = rows[0]?.amount ?? Math.round(totalDue / kali);
  const biaya = formatRupiah(totalDue - loan.amount);
  return (
    <Bingkai
      judul={t("Penawaran untukmu", "Your offer")}
      sub={t("Baca dulu sebelum setuju.", "Read this before you agree.")}
      aksi={
        <>
          <button
            type="button"
            className="button primary btn btn-lebar"
            disabled={busy !== null || !agreed}
            onClick={onAccept}
          >
            {busy === "accept"
              ? t("Mengirim…", "Sending…")
              : loan.invoice
                ? t(
                    "Setuju, minta konfirmasi pembeli",
                    "Agree and ask the buyer to confirm",
                  )
                : t("Setuju dan ajukan", "Agree and apply")}
          </button>
          <button
            type="button"
            className="button btn btn-garis btn-lebar"
            disabled={busy !== null}
            onClick={onDecline}
          >
            {busy === "cancel"
              ? t("Membatalkan…", "Cancelling…")
              : t("Tidak jadi", "Never mind")}
          </button>
        </>
      }
    >
      <HasilNilai loan={loan} />
      <div
        className="melayang gelap-kartu"
        style={{ "--r": "0deg" } as React.CSSProperties}
      >
        <img className="gelap-awan" src="/d/awan-1.svg" alt="" />
        <p className="k pudar">
          {loan.invoice
            ? t("Uang yang kamu terima", "Money you receive")
            : t("Kamu terima", "You receive")}
        </p>
        <p className="n besar">{formatRupiah(loan.amount)}</p>
        {loan.invoice ? (
          <div className="kisi2 tawaran-kisi">
            <div>
              <p className="kk pudar">{t("Faktur", "Invoice")}</p>
              <p className="b">
                {formatRupiah(loan.invoice.amount)} {t("ke", "to")}{" "}
                {loan.invoice.buyerName}
              </p>
            </div>
            <div>
              <p className="kk pudar">
                {t("Sekali bayar, jatuh tempo", "One payment, due")}
              </p>
              <p className="b">{formatDay(loan.invoice.dueDate, bhs)}</p>
            </div>
            <div>
              <p className="kk pudar">
                {t("Total kamu kembalikan", "Total you pay back")}
              </p>
              <p className="b">{formatRupiah(loan.totalDue)}</p>
            </div>
            <div>
              <p className="kk pudar">{t("Biaya pinjam", "Borrowing cost")}</p>
              <p className="b">{biaya}</p>
            </div>
          </div>
        ) : (
          <div className="kisi2 tawaran-kisi">
            <div>
              <p className="kk pudar">
                {kali === 1
                  ? t("Dibayar sekali", "Paid once")
                  : t(
                      `Cicilan ${tiapCicilan(tiap, loan.tenorDays).id}`,
                      `Payment ${tiapCicilan(tiap, loan.tenorDays).en}`,
                    )}
              </p>
              <p className="b">± {formatRupiah(weekly)}</p>
            </div>
            <div>
              <p className="kk pudar">{t("Lama", "Term")}</p>
              <p className="b">
                {t(lamaPinjam(loan.tenorDays))} · {kali}×
              </p>
            </div>
            <div>
              <p className="kk pudar">
                {t("Total kamu kembalikan", "Total you pay back")}
              </p>
              <p className="b">{formatRupiah(totalDue)}</p>
            </div>
            <div>
              <p className="kk pudar tip-baris">
                {t("Biaya pinjam", "Borrowing cost")}{" "}
                <Tip label={t("biaya pinjam", "borrowing cost")}>
                  {t(
                    "Selisih antara total yang kamu bayar dan uang yang kamu terima. Sudah termasuk bunga dan biaya layanan.",
                    "The difference between what you pay back and what you receive. It includes interest and the service fee.",
                  )}
                </Tip>
              </p>
              <p className="b">{biaya}</p>
            </div>
          </div>
        )}
        {!loan.invoice && loan.monthlyIncome !== null ? (
          <p className="kk pudar tawaran-catatan">
            {t(
              <>
                Dihitung dari pemasukan rata-rata{" "}
                {formatRupiah(loan.monthlyIncome)} per bulan. Transfer antar
                rekeningmu sendiri tidak dihitung.
              </>,
              <>
                Based on average income of {formatRupiah(loan.monthlyIncome)} a
                month. Transfers between your own accounts don't count.
              </>,
            )}
          </p>
        ) : null}
      </div>
      {loan.invoice ? null : (
        <div className="kartu p isi-tumpuk rapat bunga-cocok">
          <p className="kk redup">{t("Bunga", "Interest")}</p>
          <p className="b">
            {pasti === null
              ? t(
                  `Paling tinggi ${formatBps(bunga)} per tahun`,
                  `At most ${formatBps(bunga)} a year`,
                )
              : t(
                  `${formatBps(bunga)} per tahun`,
                  `${formatBps(bunga)} a year`,
                )}
            {pasti !== null && loan.maxAprBps ? (
              <span className="kk redup">
                {" "}
                ·{" "}
                {t(
                  `batasmu ${formatBps(loan.maxAprBps)}`,
                  `your limit ${formatBps(loan.maxAprBps)}`,
                )}
              </span>
            ) : null}
          </p>
          <p className="kk redup">
            {cocok === null
              ? t("Mencari pendana yang cocok…", "Finding lenders who fit…")
              : cocok.lenders > 0
                ? t(
                    `${cocok.lenders} pendana cocok dan siap mendanai ${formatRupiah(Math.min(cocok.filled, loan.amount))} begitu kamu setuju. Semua pendana dapat bunga yang sama, dan kamu bayar satu angka ini saja.`,
                    `${cocok.lenders} lender${cocok.lenders === 1 ? "" : "s"} fit and will fund ${formatRupiah(Math.min(cocok.filled, loan.amount))} as soon as you agree. Every lender gets the same rate, and you pay this one number.`,
                  )
                : t(
                    "Belum ada pendana yang cocok sekarang. Pengajuanmu tetap ditawarkan ke pendana selama 7 hari. Bunganya ditentukan pendana pertama, tidak lebih dari angka ini.",
                    "No lender fits right now. Your application stays open to lenders for 7 days. The first lender sets the rate, never above this number.",
                  )}
          </p>
        </div>
      )}
      {loan.amount < loan.requested ? (
        <p className="k redup">
          {t(
            `Kamu mengajukan ${formatRupiah(loan.requested)}. Jumlahnya disesuaikan dengan pemasukan usahamu.`,
            `You asked for ${formatRupiah(loan.requested)}. The amount was matched to your business income.`,
          )}
        </p>
      ) : null}
      <PratinjauMap
        rows={rows}
        tiap={tiap}
        tenorDays={loan.tenorDays}
        judul={loan.businessName}
        catatan={t(
          "Tanggal pasti ditentukan saat dana cair.",
          "The exact dates are set when the money is paid out.",
        )}
      />
      {loan.invoice ? null : (
        <KalauTelat cicilan={rows[0]?.amount ?? weekly} pokok={loan.amount} />
      )}
      <div className="awas">
        <Ikon nama="awas" />
        <p className="k b">
          {t(
            <>
              Telat bayar kena denda {formatBps(LATE_FEE.perDayBps)} per hari
              dari jumlah yang telat, paling banyak {percent(LATE_FEE.capBps)}{" "}
              dari pinjaman. Pengajuan berikutnya ditunda sampai lunas. Lewat{" "}
              {DEFAULT_DAYS} hari, pinjaman ditandai macet dan pendana diberi
              tahu.
            </>,
            <>
              A late payment is charged {formatBps(LATE_FEE.perDayBps)} a day on
              the late amount, capped at {percent(LATE_FEE.capBps)} of the loan.
              New applications wait until it's paid off. After {DEFAULT_DAYS}{" "}
              days, the loan is marked as defaulted and lenders are told.
            </>,
          )}
        </p>
      </div>
      <label className="cek">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        {t(
          "Aku paham denda dan akibat telat.",
          "I understand the late fees and what happens if I pay late.",
        )}
      </label>
    </Bingkai>
  );
}

/* ------------------------------------------------------------ invoices */

export function InvoiceApplyForm({
  busy,
  onSubmit,
  onKembali,
}: {
  busy: string | null;
  /** Back to choosing what to apply for, without sending anything. */
  onKembali?: () => void;
  onSubmit: (body: {
    product: "invoice";
    businessName: string;
    purpose: string;
  }) => void;
}) {
  const t = useT();
  const [businessName, setBusinessName] = useState("");
  const [purpose, setPurpose] = useState(
    t("Beli bahan baku", "Buy raw materials"),
  );
  return (
    <Bingkai
      {...(onKembali ? { onKembali } : {})}
      daisy
      judul={t("Cairkan tagihan", "Fund an invoice")}
      sub={t(
        "Untuk faktur yang jatuh tempo 30 sampai 180 hari lagi.",
        "For invoices due in 30 to 180 days.",
      )}
      aksi={
        <button
          type="submit"
          form="form-faktur"
          className="button primary btn btn-lebar"
          disabled={busy !== null || businessName.trim() === ""}
        >
          {busy === "apply"
            ? t("Mengirim…", "Sending…")
            : t("Lanjut cek faktur", "Continue to the invoice check")}
        </button>
      }
    >
      <div className="faktur-kotak">
        <span className="ico d" aria-hidden="true">
          <Ikon nama="dokumen" />
        </span>
        <div>
          <b>
            {t(
              "Data faktur dibaca dari e-Faktur",
              "Invoice details are read from e-Faktur",
            )}
          </b>
          <p className="kk redup">
            {t(
              "Kamu tidak perlu mengetik nomor atau nilainya.",
              "You don't need to type the number or the amount.",
            )}
          </p>
        </div>
      </div>
      <div className="kartu p rapat">
        <Li
          ikon="dompet"
          warna="d"
          judul={t(
            "Cair 70% dari nilai faktur",
            "Get 70% of the invoice value",
          )}
          ket={t("Paling banyak Rp150 juta", "Up to Rp150 million")}
        />
        <Li
          ikon="jam"
          warna="l"
          judul={t(
            "Bayar sekaligus saat jatuh tempo",
            "Pay it all back when it's due",
          )}
          ket={t("Boleh lebih cepat", "Earlier is fine")}
        />
        <Li
          ikon="naik"
          warna="r"
          judul={t(
            "Biaya pinjam 9–10,5% per tahun",
            "Borrowing cost 9–10.5% a year",
          )}
          ket={t("Sesuai hasil cek usahamu", "Based on your business check")}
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
            {t("Nama usaha", "Business name")}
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
            {t("Untuk apa?", "What is it for?")}
          </label>
          <input
            id="untuk-apa-f"
            className="inp s"
            required
            maxLength={300}
            value={purpose}
            onChange={(e) => setPurpose(e.target.value)}
          />
          <p className="bantu">
            {t(
              "Dilihat pendana saat memilih.",
              "Lenders read this when they choose.",
            )}
          </p>
        </div>
      </form>
    </Bingkai>
  );
}

/** What an invoice request is worth, as bars. */
function InvoiceFacts({ loan }: { loan: DirectLoan }) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const { invoice } = loan;
  if (!invoice) return null;
  return (
    <div className="kartu p bar-kartu">
      <Bar kiri={t("Cair", "Paid out")} kanan={formatRupiah(loan.amount)} />
      <Bar
        kiri={t("Faktur", "Invoice")}
        kanan={t(
          `${formatRupiah(invoice.amount)} ke ${invoice.buyerName}`,
          `${formatRupiah(invoice.amount)} to ${invoice.buyerName}`,
        )}
      />
      <Bar
        kiri={t("Biaya pinjam", "Borrowing cost")}
        kanan={formatRupiah(loan.totalDue - loan.amount)}
      />
      <Bar
        kiri={t("Sekali bayar", "One payment")}
        kanan={`${formatRupiah(loan.totalDue)} pada ${formatDay(invoice.dueDate, bhs)}`}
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
  const t = useT();
  const toast = useToast();
  const pembeli = loan.invoice?.buyerName ?? "pembeli";
  const pesan = t(
    `Mohon konfirmasi faktur dari ${loan.businessName} lewat tautan ini: ${link}`,
    `Please confirm the invoice from ${loan.businessName} at this link: ${link}`,
  );
  return (
    <Bingkai
      daisy
      judul={t("Kirim ke pembeli", "Send to the buyer")}
      sub={t(
        "Pembeli cukup menjawab benar atau tidak.",
        "The buyer only answers yes or no.",
      )}
      aksi={
        <>
          <button
            type="button"
            className="button btn btn-garis btn-lebar"
            disabled={busy !== null}
            onClick={onRefresh}
          >
            {busy === "refresh"
              ? t("Memeriksa…", "Checking…")
              : t("Sudah dikonfirmasi? Periksa", "Confirmed? Check")}
          </button>
          <button
            type="button"
            className="link"
            disabled={busy !== null}
            onClick={onCancel}
          >
            {busy === "cancel"
              ? t("Membatalkan…", "Cancelling…")
              : t("Batalkan pengajuan", "Cancel the application")}
          </button>
        </>
      }
    >
      <div className="kartu p">
        <p className="k redup">
          {t("Tautan khusus untuk", "A link just for")} {pembeli}
        </p>
        <div className="tautan-baris">
          <span className="k b">
            {link || t("Menyiapkan tautan…", "Preparing the link…")}
          </span>
          <button
            type="button"
            className="btn btn-k btn-putih"
            disabled={!link}
            onClick={() => {
              onCopy();
              toast(t("Tautan disalin", "Link copied"));
            }}
          >
            <Ikon nama="salin" /> {t("Salin", "Copy")}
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
          <Ikon nama="kirim" /> {t("Kirim lewat WhatsApp", "Send on WhatsApp")}
        </a>
      </div>
      <div className="kartu p rapat">
        <Li
          ikon="centang"
          warna="r"
          judul={t("Tautan dibuat", "Link created")}
          ket={t("Kirim lewat chat atau email", "Send it by chat or email")}
        />
        <Li
          ikon="jam"
          judul={t("Dikonfirmasi pembeli", "Confirmed by the buyer")}
          ket={t("Menunggu", "Waiting")}
        />
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          {t(
            <>
              Pengajuanmu dilihat pendana setelah {pembeli} membenarkan
              fakturnya. Saat jatuh tempo, mereka membayar ke nomor pembayaran
              khusus faktur ini.
            </>,
            <>
              Lenders see your application once {pembeli} confirms the invoice.
              When it's due, they pay into a payment number made for this
              invoice.
            </>,
          )}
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
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const tiap = loan.everyDays ?? 7;
  const kali = installmentCount(loan.tenorDays, tiap);
  const weekly = loan.amount > 0 ? Math.round(loan.totalDue / kali) : 0;
  const share =
    loan.amount > 0 ? Math.round((loan.funded / loan.amount) * 100) : 0;
  const batal = (
    <button
      type="button"
      className="button btn btn-garis btn-lebar"
      disabled={busy !== null}
      onClick={onCancel}
    >
      {busy === "cancel"
        ? t("Membatalkan…", "Cancelling…")
        : t("Batalkan pengajuan", "Cancel the application")}
    </button>
  );
  if (loan.invoice && loan.tenorDays < INVOICE_CLOSES_DAYS) {
    return (
      <Bingkai
        judul={t("Pendanaan sudah ditutup", "Funding is closed")}
        sub={t("Fakturnya hampir jatuh tempo.", "The invoice is almost due.")}
        aksi={
          <button
            type="button"
            className="button primary btn btn-lebar"
            disabled={busy !== null}
            onClick={onCancel}
          >
            {busy === "cancel"
              ? t("Membatalkan…", "Cancelling…")
              : t("Batalkan pengajuan", "Cancel the application")}
          </button>
        }
      >
        <div className="kartu p kosong-kartu">
          <span className="ico" aria-hidden="true">
            <Ikon nama="jam" />
          </span>
          <h2 className="j j3">
            {t("Tidak bisa didanai lagi", "It can't be funded anymore")}
          </h2>
          <p className="redup">
            {t(
              "Batalkan pengajuan; uang pendana yang sempat masuk dikembalikan. Tidak ada biaya.",
              "Cancel the application; any money lenders put in goes back to them. There's no charge.",
            )}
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
      judul={t("Dana sedang dikumpulkan", "Raising the money")}
      sub={t(
        "Dikumpulkan dari beberapa pendana sekaligus.",
        "Raised from several lenders at once.",
      )}
      aksi={batal}
    >
      <div
        className="melayang kartu p kumpul"
        style={{ "--r": "0deg" } as React.CSSProperties}
      >
        <div className="bag">
          <span className="k redup">{t("Terkumpul", "Raised")}</span>
          {sisa !== null ? (
            <span className="chip c-l">
              {t(
                `Sisa ${sisa} hari`,
                `${sisa} ${sisa === 1 ? "day" : "days"} left`,
              )}
            </span>
          ) : null}
        </div>
        <p className="kumpul-angka">
          <span className="n">{formatRupiah(loan.funded)}</span>{" "}
          <span className="redup">
            {t("dari", "of")} {formatRupiah(loan.amount)}
          </span>
        </p>
        <div
          className="prog tebal"
          role="img"
          aria-label={t(`Terkumpul ${share}%`, `${share}% raised`)}
        >
          <i style={{ width: `${share}%` }} />
        </div>
        {sisa !== null ? (
          <div
            className="hari-kumpul"
            role="img"
            aria-label={t(
              `${lewat} dari ${FUNDING_DAYS} hari berlalu`,
              `${lewat} of ${FUNDING_DAYS} days gone`,
            )}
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
            ? t(
                `Ditutup ${formatDay(loan.fundingEndsAt, bhs)}. `,
                `Closes ${formatDay(loan.fundingEndsAt, "en")}. `,
              )
            : ""}
          {t(
            <>
              Kalau dalam {FUNDING_DAYS} hari belum penuh, pengajuan dibatalkan.
              Tidak ada biaya.
            </>,
            <>
              If it isn't full within {FUNDING_DAYS} days, the application is
              cancelled. There's no charge.
            </>,
          )}
        </span>
      </p>
      <div className="bag">
        <h2>{t("Pengajuanmu", "Your application")}</h2>
      </div>
      {loan.invoice ? (
        <InvoiceFacts loan={loan} />
      ) : (
        <div className="kartu p bar-kartu">
          <Bar kiri={t("Pinjaman", "Loan")} kanan={formatRupiah(loan.amount)} />
          <Bar
            kiri={t("Biaya pinjam", "Borrowing cost")}
            kanan={formatRupiah(loan.totalDue - loan.amount)}
          />
          <Bar
            kiri={t("Cicilan", "Payment")}
            kanan={t(
              `± ${formatRupiah(weekly)} ${tiapCicilan(tiap, loan.tenorDays).id}, ${kali} kali, selama ${lamaPinjam(loan.tenorDays).id}`,
              `± ${formatRupiah(weekly)} ${tiapCicilan(tiap, loan.tenorDays).en}, ${kali} payments over ${lamaPinjam(loan.tenorDays).en}`,
            )}
          />
          {loan.monthlyIncome !== null ? (
            <Bar
              kiri={t("Pemasukan", "Income")}
              kanan={t(
                `± ${formatRupiah(loan.monthlyIncome)} per bulan`,
                `± ${formatRupiah(loan.monthlyIncome)} a month`,
              )}
            />
          ) : null}
        </div>
      )}
      {loan.invoice ? (
        <p className="k redup">
          {t(
            <>
              Pendanaan ditutup {INVOICE_CLOSES_DAYS} hari sebelum jatuh tempo.
            </>,
            <>Funding closes {INVOICE_CLOSES_DAYS} days before the due date.</>,
          )}
        </p>
      ) : null}
      {!loan.invoice && loan.amount < loan.requested ? (
        <p className="k redup">
          {t(
            `Kamu mengajukan ${formatRupiah(loan.requested)}. Jumlahnya disesuaikan dengan pemasukan usahamu.`,
            `You asked for ${formatRupiah(loan.requested)}. The amount was matched to your business income.`,
          )}
        </p>
      ) : null}
      <div className="bag">
        <h2>{t("Berikutnya", "Next")}</h2>
      </div>
      <div className="kartu p rapat">
        <Li
          ikon="dompet"
          warna="r"
          judul={t(
            "Begitu penuh, uang langsung cair ke saldo kamu",
            "Once it's full, the money goes straight to your balance",
          )}
        />
        <Li
          ikon="jam"
          warna="l"
          judul={
            loan.invoice
              ? t(
                  `Bayar sekaligus ${formatRupiah(loan.totalDue)} pada ${formatDay(loan.invoice.dueDate, bhs)}`,
                  `Pay ${formatRupiah(loan.totalDue)} in one go on ${formatDay(loan.invoice.dueDate, "en")}`,
                )
              : t(
                  `Cicilan pertama ± ${formatRupiah(weekly)}, ${Math.min(tiap, loan.tenorDays)} hari setelah cair`,
                  `First payment ± ${formatRupiah(weekly)}, ${Math.min(tiap, loan.tenorDays)} days after payout`,
                )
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
  const t = useT();
  return (
    <Bingkai
      judul={t("Tidak terkumpul", "Not fully funded")}
      sub={t("Tidak ada biaya yang ditarik.", "Nothing was charged.")}
      aksi={
        <button
          type="button"
          className="button primary btn btn-lebar"
          onClick={onNew}
        >
          {t("Ajukan lagi", "Apply again")}
        </button>
      }
    >
      <div className="kartu p kosong-kartu">
        <span className="ico" aria-hidden="true">
          <Ikon nama="jam" />
        </span>
        <h2 className="j j3">
          {t(
            `Belum terkumpul dalam ${FUNDING_DAYS} hari`,
            `Not fully funded in ${FUNDING_DAYS} days`,
          )}
        </h2>
        <p className="redup">
          {t(
            <>
              Pengajuan {formatRupiah(loan.amount)} dibatalkan otomatis. Uang
              pendana sudah dikembalikan, tidak ada biaya, dan kamu bisa
              mengajukan lagi kapan saja.
            </>,
            <>
              The {formatRupiah(loan.amount)} application was cancelled
              automatically. Lenders got their money back, there's no charge,
              and you can apply again any time.
            </>,
          )}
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
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const call = useApi();
  const bayarCicilan = useBayarCicilan();
  const semua = loan.outstanding + loan.lateFee;
  const [amount, setAmount] = useState(suggested);
  const cukup = balance !== null && balance >= amount;
  const [cara, setCara] = useState<"saldo" | "halaman">(
    cukup ? "saldo" : "halaman",
  );
  const [lunas, setLunas] = useState(false);
  const [bukti, setBukti] = useState(false);
  const invoice = loan.invoice !== null;
  const nama = invoice
    ? t("Tagihan", "Invoice")
    : seq
      ? t(`Cicilan ${seq}`, `Payment ${seq}`)
      : t("Cicilan", "Payment");

  if (lunas) {
    const berikut = loan.installments
      .filter((row) => row.status === "due" && row.seq !== seq)
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0];
    return (
      <Bingkai
        judul={t("Pembayaran masuk", "Payment received")}
        sub={t("Terima kasih sudah membayar.", "Thanks for paying.")}
        onKembali={onTutup}
        hias="awan"
        polos
        aksi={
          <button
            type="button"
            className="button primary btn btn-lebar"
            onClick={onTutup}
          >
            {t("Kembali ke Rak", "Back to Home")}
          </button>
        }
      >
        {bukti ? (
          <TransaksiBerhasil
            judul={t("Pembayaran berhasil", "Payment successful")}
            jumlah={amount}
            pesan={t(
              "Terima kasih. Uangnya sudah diteruskan ke pendanamu.",
              "Thank you. The money has gone on to your lenders.",
            )}
            rincian={[
              [t("Jenis", "Type"), nama],
              [t("Usaha", "Business"), loan.businessName],
              [t("Dari", "From"), t("Saldo Lokartha", "Lokartha balance")],
            ]}
            nomor={loan.id}
            tombol={t("Selesai", "Done")}
            onTutup={() => setBukti(false)}
          />
        ) : null}
        <div className="kartu p bayar-sukses">
          <span className="cincin-sukses bayar-cincin" aria-hidden="true">
            <Ikon nama="centang" />
          </span>
          <h2 className="j j3">{nama} lunas</h2>
          <p className="redup">
            {t("Terima kasih.", "Thank you.")}
            {berikut ? ` Berikutnya ${formatHari(berikut.dueDate, bhs)}.` : ""}
          </p>
        </div>
        <div className="slot lunas">
          <span className="bul">
            <Ikon nama="centang" />
          </span>
          <span className="t">
            <b>{formatHari(dueDate, bhs)}</b>
            <span>{t("Dibayar hari ini", "Paid today")}</span>
          </span>
          <span className="v">{formatRupiah(amount)}</span>
        </div>
      </Bingkai>
    );
  }

  const kartuJumlah = (
    <div className="kartu p bayar-jumlah">
      <p className="k redup">{t("Yang dibayar", "Amount paid")}</p>
      <p className="n">{formatRupiah(cara === "saldo" ? amount : suggested)}</p>
      <p className="kk redup">
        {loan.lateFee > 0
          ? t(
              `Termasuk denda ${formatRupiah(loan.lateFee)}.`,
              `Includes a late fee of ${formatRupiah(loan.lateFee)}.`,
            )
          : t("Sudah termasuk semua biaya.", "All costs included.")}
      </p>
      {cara === "saldo" && semua !== suggested ? (
        <button
          type="button"
          className="link"
          onClick={() => setAmount(amount === semua ? suggested : semua)}
        >
          {amount === semua
            ? `Bayar ${nama.toLowerCase()} saja (${formatRupiah(suggested)})`
            : t(
                `Lunasi semua (${formatRupiah(semua)})`,
                `Pay off everything (${formatRupiah(semua)})`,
              )}
        </button>
      ) : null}
    </div>
  );
  return (
    <Bingkai
      judul={
        invoice
          ? t("Bayar tagihan", "Pay the invoice")
          : `Bayar ${nama.toLowerCase()}`
      }
      fokus
      rail={
        <div className="dk-saja isi-tumpuk">
          {kartuJumlah}
          <div className="kartu p">
            <Bar
              kiri={t("Pinjaman", "Loan")}
              kanan={
                invoice
                  ? t("Tagihan", "Invoice")
                  : t("Modal usaha", "Working capital")
              }
            />
            {seq ? (
              <Bar
                kiri={t("Cicilan", "Payment")}
                kanan={`${seq} dari ${loan.installments.length}`}
              />
            ) : null}
            <Bar
              kiri={t("Jatuh tempo", "Due")}
              kanan={formatHari(dueDate, bhs)}
            />
          </div>
        </div>
      }
      sub={t(
        `Jatuh tempo ${formatHari(dueDate, bhs)}`,
        `Due ${formatHari(dueDate, "en")}`,
      )}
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
                await bayarCicilan(loan.id, amount);
                setLunas(true);
                setBukti(true);
              })
            }
          >
            {busy === "pay" ? (
              <>
                <span className="putar-muat" aria-hidden="true" />
                {t("Mencocokkan pembayaran", "Matching your payment")}
              </>
            ) : (
              t(
                `Bayar ${formatRupiah(amount)} dari saldo`,
                `Pay ${formatRupiah(amount)} from balance`,
              )
            )}
          </button>
        ) : (
          <button
            type="button"
            className="button primary btn btn-lebar"
            disabled={busy !== null}
            onClick={payOnPage}
          >
            {busy === "page"
              ? t("Membuka…", "Opening…")
              : t("Buka halaman pembayaran", "Open the payment page")}
          </button>
        )
      }
    >
      <div className="hp-saja">{kartuJumlah}</div>
      <div className="pil">
        <button
          type="button"
          className={cara === "saldo" ? "on" : undefined}
          aria-pressed={cara === "saldo"}
          onClick={() => setCara("saldo")}
        >
          {t("Dari saldo", "From balance")}
        </button>
        <button
          type="button"
          className={cara === "halaman" ? "on" : undefined}
          aria-pressed={cara === "halaman"}
          onClick={() => setCara("halaman")}
        >
          {t("Bank atau dompet digital", "Bank or e-wallet")}
        </button>
      </div>
      {cara === "saldo" ? (
        <div className="kartu p">
          <Bar
            kiri={t("Saldo kamu", "Your balance")}
            kanan={balance === null ? "–" : formatRupiah(balance)}
          />
          <Bar
            kiri={t("Sisa saldo setelah bayar", "Balance after paying")}
            kanan={
              balance === null
                ? "–"
                : formatRupiah(Math.max(0, balance - amount))
            }
          />
          {!cukup ? (
            <p className="bantu salah">
              {t(
                "Saldo belum cukup. Pilih bank atau dompet digital.",
                "Your balance isn't enough. Choose a bank or e-wallet.",
              )}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="info">
          <Ikon nama="info" />
          <span>{t(CARA_BAYAR)}</span>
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
  const t = useT();
  const call = useApi();
  const bayarCicilan = useBayarCicilan();
  const [amount, setAmount] = useState(suggested);
  const [dibayar, setDibayar] = useState<number | null>(null);
  return (
    <form
      className="kartu p pay"
      onSubmit={(event) => {
        event.preventDefault();
        run("pay", async () => {
          await bayarCicilan(loan.id, amount);
          setDibayar(amount);
        });
      }}
    >
      {dibayar !== null ? (
        <TransaksiBerhasil
          judul={t("Pembayaran berhasil", "Payment successful")}
          jumlah={dibayar}
          pesan={t(
            "Terima kasih. Uangnya sudah diteruskan ke pendanamu.",
            "Thank you. The money has gone on to your lenders.",
          )}
          rincian={[
            [t("Usaha", "Business"), loan.businessName],
            [t("Dari", "From"), t("Saldo Lokartha", "Lokartha balance")],
          ]}
          nomor={loan.id}
          tombol={t("Selesai", "Done")}
          onTutup={() => {
            setDibayar(null);
            onDone();
          }}
        />
      ) : null}
      <label className="lbl" htmlFor="jumlah-bayar">
        {t("Jumlah bayar dari saldo", "Amount to pay from balance")}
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
        {busy === "pay"
          ? t("Membayar…", "Paying…")
          : `Bayar ${formatRupiah(amount)}`}
      </button>
    </form>
  );
}

type Installment = DirectLoan["installments"][number];

const sisaCicilan = (row: Installment): number =>
  row.principal + row.interest - row.paid;

/** The installments as folder slots, colored and worded by their state. */
/**
 * The planned payments as the design's folder, before any money moves: one
 * slot per week, the first marked as next. Dates are estimates until payout.
 */
function PratinjauMap({
  rows,
  judul,
  catatan,
  tiap = 7,
  tenorDays,
}: {
  /** Days between installments, for the label. */
  tiap?: number;
  tenorDays?: number;
  rows: Array<{
    seq: number;
    dueDate: string;
    principal: number;
    interest: number;
  }>;
  judul: string;
  catatan: ReactNode;
}) {
  const t = useT();
  const { bahasa: bhs } = useBahasa();
  const [pilih, setPilih] = useState<number | null>(null);
  if (rows.length === 0) return null;
  return (
    <div className="kartu p peta-kartu pratinjau-map">
      <div className="bag">
        <b>{t("Jadwal cicilan", "Payment schedule")}</b>
        <span className="chip c-l">
          {rows.length === 1
            ? t("Sekali bayar", "One payment")
            : t(tiapCicilan(tiap, tenorDays ?? tiap * rows.length))}
        </span>
      </div>
      <div className="peta-wadah">
        <Map3D
          judul={judul}
          pilih={pilih}
          onPilih={setPilih}
          rows={rows.map((row, i) => ({
            seq: row.seq,
            tanggal: formatHari(row.dueDate, bhs),
            jumlah: row.principal + row.interest,
            keadaan: i === 0 ? "ini" : "belum",
          }))}
        />
      </div>
      <div className="chip-baris tengah">
        <span className="chip c-p">
          <Ikon nama="putar" />
          {t("Geser untuk memutar", "Drag to rotate")}
        </span>
        <span className="chip c-p">
          {t("Ketuk tab angka", "Tap a numbered tab")}
        </span>
      </div>
      <p className="k redup">{catatan}</p>
    </div>
  );
}

function barisMap(rows: Installment[], today: string, bhs: Bahasa): BarisMap[] {
  const sorted = [...rows].sort((a, b) => a.seq - b.seq);
  const pertama = sorted.find((row) => row.status === "due");
  return sorted.map((row) => {
    let keadaan: KeadaanSekat = "belum";
    if (row.status === "paid") keadaan = "lunas";
    else if (row.dueDate < today) keadaan = "telat";
    else if (row === pertama) keadaan = "ini";
    return {
      seq: row.seq,
      tanggal: formatHari(row.dueDate, bhs),
      jumlah: row.principal + row.interest,
      keadaan,
    };
  });
}

const KET_SLOT: Record<KeadaanSekat, Teks> = {
  lunas: { id: "Sudah dibayar", en: "Already paid" },
  telat: { id: "Telat, kena denda harian", en: "Late, a daily fee applies" },
  ini: { id: "Jatuh tempo berikutnya", en: "Due next" },
  belum: { id: "Belum jatuh tempo", en: "Not due yet" },
};

/**
 * The installments still to pay as a deck of cards: tap the front one to
 * see the next (design Peminjam-Rak).
 */
function TumpukCicilan({ rows }: { rows: Installment[] }) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const [idx, setIdx] = useState(0);
  const n = rows.length;
  if (n === 0) return null;
  return (
    <section
      className="tumpuk"
      aria-label={t(
        "Tumpukan cicilan. Ketuk kartu depan untuk melihat berikutnya.",
        "Stack of payments. Tap the front card to see the next one.",
      )}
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
              <b>
                {t("Cicilan", "Payment")} {row.seq}
              </b>
              <span className={i === 0 ? "chip c-l" : "chip"}>
                {i === 0 ? t("Berikutnya", "Next") : t("Nanti", "Later")}
              </span>
            </span>
            <span className="n tumpuk-angka">
              {formatRupiah(sisaCicilan(row))}
            </span>
            <span className="k redup">
              {formatHari(row.dueDate, bhs)}
              {n > 1
                ? t(" · ketuk untuk berikutnya", " · tap for the next one")
                : ""}
            </span>
          </button>
        );
      })}
    </section>
  );
}

/**
 * The design's folder page, opened from the shelf: turn it, tap a slot. The
 * folder is the page; what is paid and every slot ride in the side column
 * on desktop, and follow the folder on a phone.
 */
function PetaPinjaman({
  loan,
  bingkai,
}: {
  loan: DirectLoan;
  bingkai: (isi: { kolom: ReactNode; rail: ReactNode }) => ReactNode;
}) {
  const t = useT();
  const [pilih, setPilih] = useState<number | null>(null);
  const [putarKe, setPutarKe] = useState(0);
  const today = todayIso();
  const { bahasa: bhs } = useBahasa();
  const rows = barisMap(loan.installments, today, bhs);
  const dipilih = pilih !== null ? rows[pilih] : undefined;
  const dibayar = loan.installments.reduce((sum, row) => sum + row.paid, 0);
  const kolom = (
    <section
      className="isi-tumpuk"
      aria-label={t("Map pinjaman", "Loan folder")}
    >
      <div className="peta-kartu">
        <div className="peta-wadah">
          <Map3D
            key={putarKe}
            judul={loan.businessName}
            rows={rows}
            pilih={pilih}
            onPilih={setPilih}
          />
        </div>
        <div className="chip-baris tengah">
          <span className="chip c-p lk-saran">
            <Ikon nama="putar" />
            {t("Geser untuk memutar", "Drag to rotate")}
          </span>
          <span className="chip c-p">
            {t("Ketuk tab angka", "Tap a numbered tab")}
          </span>
          <button
            type="button"
            className="chip peta-ulang dk-saja"
            onClick={() => {
              setPutarKe((n) => n + 1);
              setPilih(null);
            }}
          >
            {t("Kembalikan posisi", "Reset view")}
          </button>
        </div>
        <LegendaMap />
      </div>
      {dipilih ? (
        <div className="kartu p">
          <div className="bag">
            <b className="j4">
              {t("Cicilan", "Payment")} {dipilih.seq}
            </b>
            <button
              type="button"
              className="tanya"
              aria-label={t("Tutup", "Close")}
              onClick={() => setPilih(null)}
            >
              <Ikon nama="tutup" />
            </button>
          </div>
          <Bar kiri={t("Jatuh tempo", "Due")} kanan={dipilih.tanggal} />
          <Bar
            kiri={t("Status", "Status")}
            kanan={t(KET_SLOT[dipilih.keadaan])}
          />
          <Bar
            kiri={t("Nominal", "Amount")}
            kanan={formatRupiah(dipilih.jumlah)}
          />
        </div>
      ) : null}
    </section>
  );
  const rail = (
    <>
      <div className="kisi2">
        <div className="kartu p kecil">
          <p className="kk redup">{t("Sudah dibayar", "Paid so far")}</p>
          <p className="n hijau">{formatRupiah(dibayar)}</p>
        </div>
        <div className="kartu p kecil">
          <p className="kk redup">{t("Sisa", "Remaining")}</p>
          <p className="n">{formatRupiah(loan.outstanding)}</p>
        </div>
      </div>
      <div className="berkas">
        <div className="isi">
          <div className="bag">
            <b>{t("Semua sekat", "All slots")}</b>
            <span className="kk redup">
              {t("Ketuk untuk detail", "Tap for details")}
            </span>
          </div>
          <div className="slot-daftar">
            {rows.map((row, i) => (
              <button
                key={row.seq}
                type="button"
                className={
                  row.keadaan === "belum" ? "slot" : `slot ${row.keadaan}`
                }
                aria-pressed={pilih === i}
                onClick={() => setPilih(pilih === i ? null : i)}
              >
                <span className="bul">
                  {row.keadaan === "lunas" ? <Ikon nama="centang" /> : row.seq}
                </span>
                <span className="t">
                  <b>{row.tanggal}</b>
                  <span>{t(KET_SLOT[row.keadaan])}</span>
                </span>
                <span className="v">
                  {row.keadaan === "lunas"
                    ? t("Lunas", "Paid")
                    : formatRupiah(row.jumlah)}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
    </>
  );
  return <>{bingkai({ kolom, rail })}</>;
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

const CARA_BAYAR: Teks = {
  id: "Di halaman pembayaran kamu pilih sendiri caranya: QRIS, transfer bank, dompet digital, atau gerai.",
  en: "On the payment page you choose how to pay: QRIS, bank transfer, e-wallet, or at a store.",
};

function SisaBaris({ loan }: { loan: DirectLoan }) {
  const t = useT();
  return (
    <p className="k redup">
      {t(
        "Sisa yang harus dibayar, sudah termasuk biaya pinjam:",
        "Left to pay, including the borrowing cost:",
      )}{" "}
      <b className="tinta">{formatRupiah(loan.outstanding)}</b>
    </p>
  );
}

/**
 * The two links at the bottom of the shelf (design Peminjam-Rak); on a
 * desktop the same two as rows in a card beside the page.
 */
function UbinRak({ daftar = false }: { daftar?: boolean }) {
  const t = useT();
  if (daftar) {
    return (
      <div className="kartu dk-saja rail-daftar">
        <Link className="li" href="/akun">
          <span className="ico r" aria-hidden="true">
            <Ikon nama="telegram" />
          </span>
          <span className="t">
            <b>{t("Pengingat Telegram", "Telegram reminders")}</b>
            <span>{t("Atur di Akun", "Set up in Account")}</span>
          </span>
          <Ikon nama="lanjut" />
        </Link>
        <Link className="li" href="/riwayat">
          <span className="ico l" aria-hidden="true">
            <Ikon nama="jam" />
          </span>
          <span className="t">
            <b>{t("Riwayat bayar", "Payment history")}</b>
            <span>
              {t("Pinjaman yang sudah selesai", "Loans you've finished")}
            </span>
          </span>
          <Ikon nama="lanjut" />
        </Link>
      </div>
    );
  }
  return (
    <div className="kisi2">
      <Link className="kartu p ubin" href="/riwayat">
        <span className="ico l" aria-hidden="true">
          <Ikon nama="jam" />
        </span>
        <b>{t("Riwayat bayar", "Payment history")}</b>
      </Link>
      <Link className="kartu p ubin" href="/akun">
        <span className="ico r" aria-hidden="true">
          <Ikon nama="lonceng" />
        </span>
        <b>{t("Pengingat Telegram", "Telegram reminders")}</b>
      </Link>
    </div>
  );
}

/** "10 Desember 2026": today in the desktop banner's chip. */
function formatTanggalPanjang(iso: string, bhs: Bahasa): string {
  return new Date(`${iso.slice(0, 10)}T00:00:00Z`).toLocaleDateString(
    LOKAL[bhs],
    {
      day: "numeric",
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    },
  );
}

/** Desktop rail: what is left to pay, with a bar of what is paid. */
function KartuSisa({ loan }: { loan: DirectLoan }) {
  const t = useT();
  const lunas = Math.max(0, loan.totalDue - loan.outstanding);
  const persenLunas =
    loan.totalDue > 0 ? Math.round((lunas / loan.totalDue) * 100) : 0;
  return (
    <div className="kartu dk-saja rail-sisa">
      <p className="k redup b">{t("Sisa yang harus dibayar", "Left to pay")}</p>
      <p className="n rail-angka">{formatRupiah(loan.outstanding)}</p>
      <div className="prog rail-prog">
        <i style={{ width: `${persenLunas}%` }} />
      </div>
      <p className="kk redup">
        {t(
          <>
            {formatRupiah(lunas)} dari {formatRupiah(loan.totalDue)} sudah
            dibayar, termasuk biaya pinjam.
          </>,
          <>
            {formatRupiah(lunas)} of {formatRupiah(loan.totalDue)} paid,
            including the borrowing cost.
          </>,
        )}
      </p>
    </div>
  );
}

/** Desktop rail: the pink help card. */
export function KartuBantuan() {
  const t = useT();
  return (
    <div className="kartu dk-saja rail-bantuan">
      <h3 className="j4">{t("Butuh bantuan?", "Need help?")}</h3>
      <p className="k redup">
        {t(
          "Tanya tim lewat Telegram, atau cari jawaban yang sering ditanyakan.",
          "Ask the team on Telegram, or look through common questions.",
        )}
      </p>
      <Link className="btn btn-putih" href="/bantuan">
        {t("Buka Bantuan", "Open Help")}
      </Link>
    </div>
  );
}

/** Desktop: the coming payments side by side, the next one marked. */
function BarisCicilan({
  rows,
  total,
  onBuka,
}: {
  rows: Installment[];
  total: number;
  onBuka: () => void;
}) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  if (rows.length === 0) return null;
  return (
    <section className="dk-kartu dk-saja" aria-labelledby="cicilan-nanti">
      <div className="dk-h">
        <h2 id="cicilan-nanti">
          {t("Cicilan berikutnya", "Upcoming payments")}
        </h2>
        <button type="button" className="tautan" onClick={onBuka}>
          {t("Lihat semua", "See all")} {total}
        </button>
      </div>
      <div className="baris-cicilan">
        {rows.slice(0, 5).map((row, i) => (
          <div
            key={row.seq}
            className="dk-angkat baris-cicilan-ubin"
            data-depan={i === 0 ? "" : undefined}
          >
            <span className="tab" />
            <p className="kk redup b">
              {t("Cicilan", "Payment")} {row.seq}
            </p>
            <p className="b">{formatRupiah(sisaCicilan(row))}</p>
            <p className="kk redup">{formatHari(row.dueDate, bhs)}</p>
          </div>
        ))}
      </div>
    </section>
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
  const { bahasa: bhs } = useBahasa();
  const t = useT();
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
      ? t("Pinjaman macet", "Loan in default")
      : t("Pembayaran telat", "Payment late")
    : macet
      ? t("Pinjaman macet", "Loan in default")
      : t(
          `Cicilan ${telatRow?.seq ?? ""} telat`,
          `Payment ${telatRow?.seq ?? ""} is late`,
        );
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
        ? t("Membuka…", "Opening…")
        : short
          ? t(
              `Bayar sekarang · ${formatRupiah(suggested)}`,
              `Pay now · ${formatRupiah(suggested)}`,
            )
          : t(
              "Bayar dari bank atau dompet digital",
              "Pay from a bank or e-wallet",
            )}
    </button>
  );
  const kalauTelat = (
    <div className="kartu p">
      <p className="b">{t("Kalau terus telat", "If it stays unpaid")}</p>
      <Li
        ikon="naik"
        warna="t"
        judul={t(
          `Denda naik ${formatBps(LATE_FEE.perDayBps)} per hari`,
          `The fee rises ${formatBps(LATE_FEE.perDayBps)} a day`,
        )}
        ket={t(
          `Paling banyak ${percent(LATE_FEE.capBps)} dari pinjaman`,
          `Capped at ${percent(LATE_FEE.capBps)} of the loan`,
        )}
      />
      <Li
        ikon="jam"
        judul={t("Pengajuan baru ditunda", "New applications paused")}
        ket={t("Sampai sisa pinjaman lunas", "Until the loan is paid off")}
      />
      <Li
        ikon="awas"
        warna="t"
        judul={t(
          `Lewat ${DEFAULT_DAYS} hari ditandai macet`,
          `After ${DEFAULT_DAYS} days it's marked as defaulted`,
        )}
        ket={t("Pendana diberi tahu", "Lenders are told")}
      />
    </div>
  );
  return (
    <Bingkai
      judul={judul}
      rail={
        <>
          <div className="dk-saja">{kalauTelat}</div>
          <KartuBantuan />
        </>
      }
      sub={
        next
          ? t(
              `Jatuh tempo ${formatHari(next.dueDate, bhs)}`,
              `Due ${formatHari(next.dueDate, "en")}`,
            )
          : undefined
      }
      aksi={
        paying ? undefined : short ? (
          <>
            {tombolHalaman}
            <button type="button" className="link" onClick={onTopUp}>
              {t("Isi saldo dulu", "Top up first")}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="button primary btn btn-lebar"
              onClick={() => setPaying(true)}
            >
              {`${invoice ? t("Bayar tagihan", "Pay the invoice") : t("Bayar cicilan", "Pay installment")} · ${formatRupiah(suggested)}`}
            </button>
            {tombolHalaman}
          </>
        )
      }
    >
      {macet ? (
        <span className="chip c-t">{t("Macet", "Defaulted")}</span>
      ) : null}
      <div className="awas telat-awas" role="status">
        <Ikon nama="awas" />
        <div>
          <p className="b">
            {loan.daysLate > 0
              ? macet
                ? t(
                    `${invoice ? "Pembayaran" : "Cicilan"} sudah lewat ${loan.daysLate} hari`,
                    `Payment is ${loan.daysLate} days overdue`,
                  )
                : t(
                    `Telat ${loan.daysLate} hari`,
                    `${loan.daysLate} ${loan.daysLate === 1 ? "day" : "days"} late`,
                  )
              : invoice
                ? t("Pembayaran belum masuk", "Payment not received yet")
                : t("Cicilan belum masuk", "Payment not received yet")}
            .{" "}
            {macet
              ? t(
                  "Pinjaman ini ditandai macet.",
                  "This loan is marked as defaulted.",
                )
              : t(
                  "Denda bertambah tiap hari sampai kamu bayar.",
                  "The late fee grows every day until you pay.",
                )}
          </p>
          <p className="k">
            {macet
              ? t(
                  "Pengajuan baru belum bisa diterima sampai sisa pinjaman dilunasi.",
                  "New applications can't be accepted until the rest of the loan is paid off.",
                )
              : t(
                  `Bayar hari ini supaya dendanya berhenti di ${formatRupiah(loan.lateFee)}.`,
                  `Pay today to stop it at ${formatRupiah(loan.lateFee)}.`,
                )}
          </p>
        </div>
      </div>
      {next ? (
        <div className="kartu p bar-kartu">
          <Bar
            kiri={
              invoice
                ? t("Tagihan", "Invoice")
                : t(
                    `Cicilan ${telatRow?.seq ?? ""}`,
                    `Payment ${telatRow?.seq ?? ""}`,
                  )
            }
            kanan={formatRupiah(next.amount)}
          />
          <Bar
            kiri={t("Denda sampai hari ini", "Late fee so far")}
            kanan={<span className="merah">{formatRupiah(loan.lateFee)}</span>}
          />
          <div className="bar">
            <span className="b tinta">
              {t("Total dibayar", "Total to pay")}
            </span>
            <span className="n sedang">{formatRupiah(suggested)}</span>
          </div>
        </div>
      ) : null}
      {balance !== null ? (
        <p className="k redup">
          {t("Saldo kamu", "Your balance")} {formatRupiah(balance)}
          {short
            ? t(
                " · belum cukup untuk pembayaran ini",
                " · not enough for this payment",
              )
            : ""}
          .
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
                <b>{formatHari(telatRow.dueDate, bhs)}</b>
                <span>
                  {loan.daysLate > 0
                    ? t(
                        `Telat ${loan.daysLate} hari`,
                        `${loan.daysLate} ${loan.daysLate === 1 ? "day" : "days"} late`,
                      )
                    : t("Belum dibayar", "Not paid yet")}
                </span>
              </span>
              <span className="v">{formatRupiah(suggested)}</span>
            </div>
            {nextRow ? (
              <div className="slot">
                <span className="bul">{nextRow.seq}</span>
                <span className="t">
                  <b>{formatHari(nextRow.dueDate, bhs)}</b>
                </span>
                <span className="v">{formatRupiah(sisaCicilan(nextRow))}</span>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}
      <div className="hp-saja">{kalauTelat}</div>
      <p className="kk redup">{t(CARA_BAYAR)}</p>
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
  const { bahasa: bhs } = useBahasa();
  const t = useT();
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
    const hariEn = nextRow
      ? new Date(
          `${nextRow.dueDate.slice(0, 10)}T00:00:00Z`,
        ).toLocaleDateString("en-GB", { weekday: "long", timeZone: "UTC" })
      : null;
    const bayarIni = () => {
      setPeta(false);
      setPaying(true);
    };
    return (
      <PetaPinjaman
        loan={loan}
        bingkai={({ kolom, rail }) => (
          <Bingkai
            judul={t("Modal usaha", "Working capital")}
            sub={t(
              `${formatRupiah(loan.amount)} · ${lamaPinjam(loan.tenorDays).id}${(loan.everyDays ?? 7) === 7 && hari ? ` · tiap ${hari}` : ` · ${tiapCicilan(loan.everyDays ?? 7, loan.tenorDays).id}`}`,
              `${formatRupiah(loan.amount)} · ${lamaPinjam(loan.tenorDays).en}${(loan.everyDays ?? 7) === 7 && hariEn ? ` · every ${hariEn}` : ` · ${tiapCicilan(loan.everyDays ?? 7, loan.tenorDays).en}`}`,
            )}
            onKembali={() => setPeta(false)}
            hias="awan"
            kanan={
              <span className="chip c-kaca">{t("Berjalan", "Active")}</span>
            }
            chip={t("Berjalan", "Active")}
            polos
            rail={rail}
            aksiAtas={
              next ? (
                <button
                  type="button"
                  className="btn btn-krem"
                  onClick={bayarIni}
                >
                  {t("Bayar cicilan", "Pay installment")} {nextRow?.seq ?? ""}
                </button>
              ) : undefined
            }
            aksi={
              next ? (
                <button
                  type="button"
                  className="button primary btn btn-lebar"
                  onClick={bayarIni}
                >
                  {t("Bayar cicilan", "Pay installment")} {nextRow?.seq ?? ""} ·{" "}
                  {formatRupiah(suggested)}
                </button>
              ) : undefined
            }
          >
            {kolom}
          </Bingkai>
        )}
      />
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
      judul={
        kepala?.judul ??
        t(`Halo, ${loan.businessName}`, `Hi, ${loan.businessName}`)
      }
      sub={
        kepala?.sub ??
        (invoice
          ? t(
              `Tagihan ke ${invoice.buyerName}`,
              `Invoice to ${invoice.buyerName}`,
            )
          : t(
              `Pinjaman ${formatRupiah(loan.amount)}`,
              `Loan ${formatRupiah(loan.amount)}`,
            ))
      }
      chip={formatTanggalPanjang(todayIso(), bhs)}
      aksiAtas={
        <>
          <Link className="btn btn-krem" href="/ajukan">
            <Ikon nama="tambah" />
            {t("Ajukan pinjaman", "Apply for a loan")}
          </Link>
          {invoice ? null : (
            <button
              type="button"
              className="btn btn-kaca"
              onClick={() => setPeta(true)}
            >
              {t("Buka map cicilan", "Open payment folder")}
            </button>
          )}
        </>
      }
      rail={
        <>
          <KartuSisa loan={loan} />
          <UbinRak daftar />
          <KartuBantuan />
        </>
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
            <span className="chip c-r">{t("Berjalan", "Active")}</span>
            <p className="k">
              {t(
                <>
                  Dana {formatRupiah(loan.amount)} sudah cair ke saldo kamu.
                  Bayar supplier atau tarik ke rekeningmu di bagian saldo di
                  bawah.
                </>,
                <>
                  {formatRupiah(loan.amount)} has been paid into your balance.
                  Pay suppliers or withdraw to your bank in the balance section
                  below.
                </>,
              )}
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
              {invoice
                ? t("Tagihan", "Invoice")
                : t("Cicilan terdekat", "Next payment")}
            </span>
            <span className="k pudar">{formatHari(next.dueDate, bhs)}</span>
          </div>
          <p className="n rak-angka">{formatRupiah(suggested)}</p>
          <p className="k pudar">
            {invoice
              ? t(
                  `Sekali bayar · ${loan.businessName}`,
                  `One payment · ${loan.businessName}`,
                )
              : t(
                  `Cicilan ${nextRow?.seq ?? 1} dari ${loan.installments.length} · ${loan.businessName}`,
                  `Payment ${nextRow?.seq ?? 1} of ${loan.installments.length} · ${loan.businessName}`,
                )}
          </p>
          {balance !== null ? (
            <p className="kk pudar">
              {t("Saldo kamu", "Your balance")} {formatRupiah(balance)}
              {short
                ? t(
                    " · belum cukup untuk pembayaran ini",
                    " · not enough for this payment",
                  )
                : ""}
              .
            </p>
          ) : null}
          {short ? (
            <button
              type="button"
              className="button primary btn btn-krem btn-lebar"
              disabled={busy !== null}
              onClick={payOnPage}
            >
              {busy === "page"
                ? t("Membuka…", "Opening…")
                : t("Bayar sekarang", "Pay now")}
            </button>
          ) : (
            <button
              type="button"
              className="button primary btn btn-krem btn-lebar lk-denyut"
              onClick={() => setPaying(true)}
            >
              {invoice
                ? t("Bayar tagihan", "Pay the invoice")
                : t("Bayar cicilan", "Pay installment")}
            </button>
          )}
        </div>
      ) : null}
      {short ? (
        <button type="button" className="link" onClick={onTopUp}>
          {t("Isi saldo dulu", "Top up first")}
        </button>
      ) : (
        <button
          type="button"
          className="button btn btn-garis btn-lebar"
          disabled={busy !== null}
          onClick={payOnPage}
        >
          {busy === "page"
            ? t("Membuka…", "Opening…")
            : t(
                "Bayar dari bank atau dompet digital",
                "Pay from a bank or e-wallet",
              )}
        </button>
      )}
      <p className="kk redup">{t(CARA_BAYAR)}</p>
      <div className="hp-saja" style={{ display: "contents" }}>
        <SisaBaris loan={loan} />
      </div>
      {invoice ? (
        <>
          <InvoiceFacts loan={loan} />
          <p className="k redup">
            {t(
              <>
                Setelah {invoice.buyerName} membayar fakturmu, lunasi di sini.
                Boleh lebih cepat dari jatuh tempo.
              </>,
              <>
                Once {invoice.buyerName} pays your invoice, pay it off here.
                Earlier than the due date is fine.
              </>,
            )}
          </p>
        </>
      ) : (
        <>
          <div className="hp-saja" style={{ display: "contents" }}>
            <div className="bag">
              <h2>{t("Cicilan berikutnya", "Upcoming payments")}</h2>
              <button
                type="button"
                className="tautan"
                onClick={() => setPeta(true)}
              >
                {t("Buka map", "Open folder")}
              </button>
            </div>
            <TumpukCicilan rows={due} />
          </div>
          <BarisCicilan
            rows={due}
            total={loan.installments.length}
            onBuka={() => setPeta(true)}
          />
        </>
      )}
      <div className="hp-saja" style={{ display: "contents" }}>
        <UbinRak />
      </div>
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
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const n = loan.installments.length;
  const invoice = loan.invoice !== null;
  const hitung = !invoice && n > 0;
  return (
    <Bingkai
      judul={t("Pinjaman lunas.", "Loan paid off.")}
      sub={
        invoice
          ? t("Tagihan sudah dibayar penuh.", "The invoice is paid in full.")
          : hitung
            ? t(
                `Semua ${n} cicilan sudah dibayar.`,
                `All ${n} payments are done.`,
              )
            : t("Pinjaman sudah dibayar penuh.", "The loan is paid in full.")
      }
      aksi={
        <button
          type="button"
          className="button primary btn btn-lebar"
          onClick={onNew}
        >
          {t("Ajukan lagi", "Apply again")}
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
            <span className="stempel kapital">{t("Lunas", "Paid")}</span>
          </div>
          {hitung ? (
            <div className="seg8" aria-hidden="true">
              {loan.installments.map((row) => (
                <i key={row.seq} className="l" />
              ))}
            </div>
          ) : null}
          <div className="lunas-bar">
            <Bar
              kiri={t("Pokok", "Principal")}
              kanan={formatRupiah(loan.amount)}
            />
            <Bar
              kiri={t("Total dibayar", "Total to pay")}
              kanan={formatRupiah(loan.totalDue)}
            />
            {hitung ? (
              <Bar kiri={t("Cicilan", "Payment")} kanan={`${n} dari ${n}`} />
            ) : null}
            <Bar
              kiri={t("Mulai", "Start")}
              kanan={formatDay(loan.createdAt, bhs)}
            />
            <Bar
              kiri={t("Nomor bukti", "Receipt number")}
              kanan={loan.id.slice(0, 8).toUpperCase()}
            />
          </div>
        </div>
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          {t(
            <>
              Kamu sudah mengembalikan {formatRupiah(loan.totalDue)} untuk
              pinjaman {formatRupiah(loan.amount)}. Ringkasannya tetap ada di
              Riwayat.
            </>,
            <>
              You paid back {formatRupiah(loan.totalDue)} on a{" "}
              {formatRupiah(loan.amount)} loan. The summary stays in History.
            </>,
          )}
        </span>
      </p>
    </Bingkai>
  );
}

/** Loans that are over, kept on the shelf as closed folders. */
/** Home while a request is unfinished: where it stands, and a button to go on. */
export function RingkasProses({
  loan,
  stage,
  onLanjut,
}: {
  loan: DirectLoan;
  stage: "verify" | "offer" | "confirm" | "waiting";
  onLanjut: () => void;
}) {
  const t = useT();
  const jumlah = loan.amount || loan.requested;
  const [judul, ket] = {
    verify: [
      t("Data usahamu belum terhubung", "Your business data isn't connected"),
      loan.product === "invoice"
        ? t(
            "Hubungkan rekening usahamu dan faktur dari e-Faktur supaya pengajuan bisa dinilai.",
            "Connect your business account and your e-Faktur invoice so the request can be checked.",
          )
        : t(
            "Hubungkan rekening usahamu supaya pengajuan bisa dinilai.",
            "Connect your business account so the request can be checked.",
          ),
    ],
    offer: [
      t("Ada penawaran untukmu", "An offer is waiting for you"),
      t("Baca dulu, lalu putuskan.", "Read it, then decide."),
    ],
    confirm: [
      t("Menunggu konfirmasi pembeli", "Waiting for your buyer to confirm"),
      t(
        "Kirim tautan ke pembelimu supaya pengajuan bisa dibuka ke pendana.",
        "Send the link to your buyer so lenders can see the request.",
      ),
    ],
    waiting: [
      t("Dana sedang dikumpulkan", "Money is being collected"),
      t(
        `Terkumpul ${formatRupiah(loan.funded)} dari ${formatRupiah(loan.amount)}.`,
        `${formatRupiah(loan.funded)} of ${formatRupiah(loan.amount)} collected.`,
      ),
    ],
  }[stage];
  return (
    <Bingkai
      judul={`${t("Halo", "Hi")}, ${loan.businessName}`}
      sub={t("Pengajuanmu belum selesai.", "Your request isn't finished yet.")}
    >
      <div className="kartu p ringkas-proses">
        <div className="bag">
          <p className="kk redup">{t("Pengajuanmu", "Your request")}</p>
          <span
            className={
              loan.invoice || loan.product === "invoice"
                ? "chip c-d"
                : "chip c-l"
            }
          >
            {loan.product === "invoice"
              ? t("Tagihan pembeli", "Buyer invoice")
              : t("Kebutuhan usaha", "Working capital")}
          </span>
        </div>
        {jumlah > 0 ? <p className="n">{formatRupiah(jumlah)}</p> : null}
        {stage === "waiting" && loan.amount > 0 ? (
          <div className="prog" aria-hidden="true">
            <i
              style={{
                width: `${Math.min(100, (loan.funded / loan.amount) * 100)}%`,
              }}
            />
          </div>
        ) : null}
        <p className="b">{judul}</p>
        <p className="kk redup">{ket}</p>
        <button
          type="button"
          className="button primary btn btn-lebar"
          onClick={onLanjut}
        >
          {t("Lanjutkan", "Continue")}
        </button>
      </div>
    </Bingkai>
  );
}

/** Requests that are over: paid off, turned down, or closed without being funded. */
const sudahBerakhir = (loans: DirectLoan[]): DirectLoan[] =>
  loans.filter(
    (loan) =>
      loan.status === "repaid" ||
      loan.status === "rejected" ||
      loan.status === "cancelled",
  );

function hasilPengajuan(loan: DirectLoan): {
  chip: string;
  kata: Teks;
  alasan: Teks | null;
} {
  if (loan.status === "repaid") {
    return { chip: "c-r", kata: { id: "Lunas", en: "Paid" }, alasan: null };
  }
  const alasan = loan.rejectReason
    ? (REFUSAL[loan.rejectReason] ?? null)
    : null;
  if (loan.status === "cancelled") {
    return {
      chip: "c-kaca",
      kata:
        loan.rejectReason === "UNFILLED"
          ? { id: "Tidak terdanai", en: "Not funded" }
          : { id: "Dibatalkan", en: "Cancelled" },
      alasan,
    };
  }
  return { chip: "c-m", kata: { id: "Ditolak", en: "Turned down" }, alasan };
}

/** Says out loud that this business has asked before; asking again is still fine. */
export function CatatanPernah({ loans }: { loans: DirectLoan[] }) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const lalu = sudahBerakhir(loans);
  const terakhir = lalu[0];
  if (!terakhir) return null;
  const hasil = hasilPengajuan(terakhir);
  return (
    <p className="info">
      <Ikon nama="info" />
      <span>
        {t(
          `Kamu sudah pernah mengajukan ${lalu.length} kali. Yang terakhir (${formatDay(terakhir.createdAt, bhs)}): ${hasil.kata.id.toLowerCase()}. Kamu tetap bisa mengajukan lagi.`,
          `You've applied ${lalu.length} ${lalu.length === 1 ? "time" : "times"} before. The last one (${formatDay(terakhir.createdAt, "en")}): ${hasil.kata.en.toLowerCase()}. You can still apply again.`,
        )}
      </span>
    </p>
  );
}

export function RakRiwayat({ loans }: { loans: DirectLoan[] }) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const done = sudahBerakhir(loans);
  if (done.length === 0) return null;
  return (
    <section className="isi-tumpuk rapat" aria-labelledby="riwayat">
      <div className="bag">
        <h2 id="riwayat">{t("Riwayat pengajuan", "Past applications")}</h2>
      </div>
      {done.map((loan) => {
        const hasil = hasilPengajuan(loan);
        return (
          <div key={loan.id} className="berkas r">
            <div className="isi">
              <div className="bag">
                <b>{loan.businessName}</b>
                <span className={`chip ${hasil.chip}`}>{t(hasil.kata)}</span>
              </div>
              <p className="k redup">
                {loan.status === "repaid"
                  ? t(
                      <>
                        Kamu mengembalikan {formatRupiah(loan.totalDue)} untuk
                        pinjaman {formatRupiah(loan.amount)}. Diajukan{" "}
                        {formatDay(loan.createdAt, bhs)}.
                      </>,
                      <>
                        You paid back {formatRupiah(loan.totalDue)} on a{" "}
                        {formatRupiah(loan.amount)} loan. Applied{" "}
                        {formatDay(loan.createdAt, "en")}.
                      </>,
                    )
                  : t(
                      <>
                        Pengajuan {formatRupiah(loan.amount)} pada{" "}
                        {formatDay(loan.createdAt, bhs)}.
                        {hasil.alasan ? ` ${hasil.alasan.id}` : ""}
                      </>,
                      <>
                        Request for {formatRupiah(loan.amount)} on{" "}
                        {formatDay(loan.createdAt, "en")}.
                        {hasil.alasan ? ` ${hasil.alasan.en}` : ""}
                      </>,
                    )}
              </p>
            </div>
          </div>
        );
      })}
    </section>
  );
}

const REFUSAL: Record<NonNullable<DirectLoan["rejectReason"]>, Teks> = {
  ARREARS: {
    id: "Ada pinjaman di tempat lain yang pembayarannya macet. Selesaikan dulu, lalu ajukan lagi.",
    en: "You have a loan elsewhere that has stopped being paid. Settle it first, then apply again.",
  },
  DEFAULTED: {
    id: "Ada pinjaman sebelumnya yang ditandai macet. Lunasi dulu sebelum mengajukan lagi.",
    en: "An earlier loan was marked as defaulted. Pay it off before you apply again.",
  },
  ANOMALY: {
    id: "Data rekening ini tidak bisa dipakai: pemiliknya tidak cocok, atau rekeningnya sudah dipakai usaha lain.",
    en: "We can't use this account: the owner doesn't match, or another business already uses it.",
  },
  GRADE_D: {
    id: "Hasil penilaian pemasukanmu belum memenuhi syarat pinjaman.",
    en: "Your income check doesn't meet the loan requirements yet.",
  },
  DSCR_TOO_LOW: {
    id: "Pemasukan bersihmu belum cukup untuk cicilan pinjaman sebesar ini. Coba jumlah lebih kecil atau waktu lebih panjang.",
    en: "Your net income can't cover payments on a loan this size yet. Try a smaller amount or a longer term.",
  },
  BELOW_MINIMUM: {
    id: "Pemasukan usahamu belum cukup untuk pinjaman paling kecil, Rp2 juta.",
    en: "Your business income isn't enough yet for the smallest loan, Rp2 million.",
  },
  SELLER_MISMATCH: {
    id: "Nama penjual di faktur tidak sama dengan nama pemilik rekening.",
    en: "The seller on the invoice doesn't match the account owner's name.",
  },
  INVOICE_PAID: {
    id: "Faktur ini sudah dibayar, jadi tidak bisa dicairkan.",
    en: "This invoice is already paid, so it can't be funded.",
  },
  INVOICE_TERM: {
    id: "Faktur harus jatuh tempo 30 sampai 180 hari lagi. Pakai faktur lain.",
    en: "The invoice must be due in 30 to 180 days. Use another invoice.",
  },
  BUYER_UNPROVEN: {
    id: "Pembeli di faktur ini belum cukup sering membayar ke rekeningmu. Minimal 2 kali dalam 6 bulan.",
    en: "This buyer hasn't paid into your account often enough yet. They need at least 2 payments in 6 months.",
  },
  GRADE_TOO_LOW: {
    id: "Nilai usahamu belum cukup untuk pencairan faktur. Kamu masih bisa mencoba pinjaman biasa.",
    en: "Your business rating isn't high enough for invoice funding yet. You can still try a regular loan.",
  },
  QRIS_REQUIRED: {
    id: `Usahamu belum menerima pembayaran QRIS selama ${QRIS_MONTHS} bulan. Ajukan lagi setelah genap ${QRIS_MONTHS} bulan.`,
    en: `Your business hasn't taken QRIS payments for ${QRIS_MONTHS} months yet. Apply again once it has.`,
  },
  BUYER_DENIED: {
    id: "Pembeli menyatakan faktur ini tidak benar.",
    en: "The buyer said this invoice isn't right.",
  },
  UNFILLED: {
    id: `Pendanaan tidak terpenuhi dalam ${FUNDING_DAYS} hari.`,
    en: `The loan wasn't fully funded within ${FUNDING_DAYS} days.`,
  },
};

/** Reasons that read differently when an invoice is what was refused. */
const INVOICE_REFUSAL: Partial<
  Record<NonNullable<DirectLoan["rejectReason"]>, Teks>
> = {
  GRADE_D: {
    id: "Hasil penilaian usahamu belum memenuhi syarat.",
    en: "Your business check doesn't meet the requirements yet.",
  },
  DSCR_TOO_LOW: {
    id: "Dengan pinjaman lain yang sedang kamu bayar, faktur ini belum cukup untuk menutupnya.",
    en: "With the other loans you're paying, this invoice isn't enough to cover it.",
  },
  BELOW_MINIMUM: {
    id: "70% dari faktur ini masih di bawah Rp25 juta, jumlah paling kecil untuk tagihan.",
    en: "70% of this invoice is under Rp25 million, the smallest invoice amount.",
  },
};

export function RejectedCard({
  loan,
  onNew,
}: {
  loan: DirectLoan;
  onNew: () => void;
}) {
  const t = useT();
  return (
    <Bingkai
      judul={t("Belum bisa disetujui", "Not approved yet")}
      sub={t("Tidak ada biaya apa pun.", "There's no charge at all.")}
      aksi={
        <button
          type="button"
          className="button primary btn btn-lebar"
          onClick={onNew}
        >
          {t("Ajukan lagi", "Apply again")}
        </button>
      }
    >
      <div className="kartu p kosong-kartu">
        <span className="ico" aria-hidden="true">
          <Ikon nama="info" />
        </span>
        <h2 className="j j3">{t("Alasannya", "The reason")}</h2>
        <p className="redup">
          {t(
            (loan.product === "invoice" && loan.rejectReason
              ? INVOICE_REFUSAL[loan.rejectReason]
              : undefined) ?? REFUSAL[loan.rejectReason ?? "GRADE_D"],
          )}
        </p>
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          {loan.product === "invoice"
            ? t(
                "Kamu bisa mengajukan lagi dengan faktur lain. Tidak ada biaya apa pun.",
                "You can apply again with another invoice. There's no charge at all.",
              )
            : t(
                "Kamu bisa mengajukan lagi setelah pemasukan usahamu lebih stabil. Tidak ada biaya apa pun.",
                "You can apply again once your business income is steadier. There's no charge at all.",
              )}
        </span>
      </p>
    </Bingkai>
  );
}
