"use client";

import Link from "next/link";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { type Terjemah, useBahasa, useT } from "@/components/d/bahasa";
import { type BarisBukti, TransaksiBerhasil } from "@/components/d/berhasil";
import { Ikon } from "@/components/d/ikon";
import { keBody } from "@/components/d/ke-body";
import { Layar } from "@/components/d/layar";
import { type Bahasa, LOKAL, type Teks } from "@/lib/bahasa";
import { bacaCerita, namaPilihan } from "@/lib/cerita-usaha";
import {
  agreedRate,
  atRate,
  contributionProblem,
  type DirectLoan,
  type DirectOverview,
  defaultContribution,
  expectedBack,
  fundsFromWallet,
  lamaPinjam,
  lenderRateBps,
  lendingTotals,
  MIN_CONTRIBUTION,
  publicRecordUrl,
  rateBounds,
  rateFromText,
  stillLent,
  tiapCicilan,
  tokenRecordUrl,
  tokenShort,
  type WalletClaimable,
} from "@/lib/direct";
import { FUNDING_DAYS } from "@/lib/landing";
import { formatBps, formatDay, formatHari, formatRupiah } from "@/lib/loan";
import { CatatanPublik, type MuatCatatan } from "./catatan-publik";
import { DekPengajuan, type KartuDek, useSimpanan } from "./dek-pengajuan";
import { type KartuSaku, SakuPool } from "./saku-pool";
import { KantongMini, usahaDariPinjaman } from "./wallet-panel";

/** Where a funding amount comes from. The lender picks exactly one. */
export type SumberDana = "saldo" | "idrx" | "usdc";

/** Funds a request. `aprBps` is the rate the share lends at; an invoice has none. */
export type DanaiPengajuan = (
  id: string,
  amount: number,
  sumber?: SumberDana,
  aprBps?: number,
) => void;

export interface PilihanDana {
  id: SumberDana;
  label: string;
  ket: string;
  /** What this source holds, in Rupiah. */
  ada: number;
}

const titik = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });
const HARI = 86_400_000;

const JENIS = {
  cashflow: {
    kata: { id: "Kebutuhan usaha", en: "Working capital" },
    chip: "c-l",
    map: "berkas",
  },
  invoice: {
    kata: { id: "Tagihan pembeli", en: "Buyer invoice" },
    chip: "c-d",
    map: "berkas d",
  },
} as const;

const sisaHari = (iso: string | null): number | null =>
  iso === null
    ? null
    : Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / HARI));

const persenTerkumpul = (loan: DirectLoan): number =>
  loan.amount > 0
    ? Math.min(100, Math.round((loan.funded / loan.amount) * 100))
    : 0;

/** "6 bulan · tiap bulan", or "45 hari" for an invoice, which is paid in one go. */
const lamaPinjaman = (loan: DirectLoan): Teks => {
  if (loan.invoice) {
    return { id: `${loan.tenorDays} hari`, en: `${loan.tenorDays} days` };
  }
  const lama = lamaPinjam(loan.tenorDays);
  const tiap = tiapCicilan(loan.everyDays ?? 7, loan.tenorDays);
  return { id: `${lama.id} · ${tiap.id}`, en: `${lama.en} · ${tiap.en}` };
};

/** The lender's part of one installment, after the platform's part. */
const bagianCicilan = (
  loan: DirectLoan,
  row: DirectLoan["installments"][number],
): number =>
  loan.totalDue > 0 && loan.amount > 0
    ? Math.round(
        (row.principal + row.interest) *
          (loan.lenderDue / loan.totalDue) *
          (loan.myShare / loan.amount),
      )
    : 0;

/** Where a funded loan stands, as the chip on its folder says it. */
function keadaan(loan: DirectLoan): {
  kata: Teks;
  chip: string;
  map: string;
} {
  const map = JENIS[loan.product].map;
  switch (loan.status) {
    case "active":
      return loan.daysLate > 0
        ? {
            kata: {
              id: `Telat ${loan.daysLate} hari`,
              en: `${loan.daysLate} ${loan.daysLate === 1 ? "day" : "days"} late`,
            },
            chip: "c-t",
            map,
          }
        : { kata: { id: "Berjalan", en: "Active" }, chip: "c-r", map };
    case "repaid":
      return { kata: { id: "Lunas", en: "Paid off" }, chip: "c-r", map };
    case "defaulted":
      return { kata: { id: "Macet", en: "Defaulted" }, chip: "c-t", map };
    case "cancelled":
      return {
        kata: { id: "Dibatalkan", en: "Cancelled" },
        chip: "",
        map: "berkas a",
      };
    default:
      return {
        kata: { id: "Dikumpulkan", en: "Raising" },
        chip: "c-l",
        map: "berkas d",
      };
  }
}

/** Eight segments, one per installment, as the design draws progress. */
function Seg8({ loan, lebar }: { loan: DirectLoan; lebar?: number }) {
  const t = useT();
  const n = Math.max(1, loan.installments.length);
  const kotak = Math.max(n, 1);
  return (
    <div
      className="seg8"
      style={{
        gridTemplateColumns: `repeat(${kotak}, 1fr)`,
        ...(lebar ? { width: lebar } : {}),
      }}
      role="img"
      aria-label={t(
        `${loan.installments.filter((row) => row.status === "paid").length} dari ${n} cicilan sudah kembali`,
        `${loan.installments.filter((row) => row.status === "paid").length} of ${n} payments back`,
      )}
    >
      {loan.installments.length === 0
        ? ["a", "b", "c", "d", "e", "f", "g", "h"].map((k) => <i key={k} />)
        : loan.installments.map((row) => (
            <i
              key={row.seq}
              className={
                row.status === "paid"
                  ? "l"
                  : loan.daysLate > 0 &&
                      row.seq ===
                        loan.installments.find((x) => x.status === "due")?.seq
                    ? "t"
                    : undefined
              }
            />
          ))}
    </div>
  );
}

/** The risk, always in words before money moves (the design's .risiko). */
function Risiko() {
  const t = useT();
  return (
    <div className="catatan-risiko">
      <span aria-hidden="true">
        <Ikon nama="awas" />
      </span>
      <span>
        {t(
          "Uangmu bisa berkurang. Tidak ada agunan dan belum ada dana cadangan. Kalau peminjam gagal bayar, kerugian dibagi sesuai porsi.",
          "Your money can go down. There's no collateral and no reserve fund yet. If a borrower can't pay, the loss is shared in proportion.",
        )}
      </span>
    </div>
  );
}

/** The last step before money moves: the risk agreed in words, then the button. */
export function FundConfirm({
  amount,
  businessName,
  busy,
  locked,
  onConfirm,
  onBack,
  risiko = true,
}: {
  amount: number;
  businessName: string;
  busy: boolean;
  /** Another action is running, or the amount is no longer valid. */
  locked: boolean;
  onConfirm: () => void;
  onBack?: () => void;
  /** Show the risk note here; the detail page shows it higher up. */
  risiko?: boolean;
}) {
  const t = useT();
  const [agreed, setAgreed] = useState(false);
  return (
    <>
      {risiko ? <Risiko /> : null}
      <label className="cek">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        {t(
          "Aku paham uangku bisa berkurang.",
          "I understand my money can go down.",
        )}
      </label>
      <div className="danai-aksi">
        <button
          type="button"
          className="button primary btn btn-lebar"
          disabled={locked || !agreed}
          onClick={onConfirm}
          aria-label={t(
            `Danai ${formatRupiah(amount)} untuk ${businessName}`,
            `Fund ${formatRupiah(amount)} for ${businessName}`,
          )}
        >
          {busy
            ? t("Memproses…", "Processing…")
            : t(
                `Danai ${formatRupiah(amount)}`,
                `Fund ${formatRupiah(amount)}`,
              )}
        </button>
        {onBack ? (
          <button type="button" className="link" onClick={onBack}>
            Batal
          </button>
        ) : null}
      </div>
    </>
  );
}

/** What else this borrower has funded, in a line lenders can weigh. */
function pinjamanLain(loan: DirectLoan, t: Terjemah): string {
  const lain = loan.otherLoans;
  if (!lain || lain.running + lain.defaulted + lain.repaid === 0) {
    return t("Belum ada", "None yet");
  }
  const bagian: string[] = [];
  if (lain.running > 0) {
    bagian.push(
      t(
        `${lain.running} berjalan (${formatRupiah(lain.runningAmount)})`,
        `${lain.running} running (${formatRupiah(lain.runningAmount)})`,
      ),
    );
  }
  if (lain.defaulted > 0)
    bagian.push(t(`${lain.defaulted} macet`, `${lain.defaulted} defaulted`));
  if (lain.repaid > 0)
    bagian.push(t(`${lain.repaid} lunas`, `${lain.repaid} paid off`));
  return bagian.join(", ");
}

/** 950 as it is typed: "9,5". */
const persenTeks = (bps: number): string => String(bps / 100).replace(".", ",");

/** Ready-made rates inside what this request allows, its highest included. */
const pilihanBunga = (batas: { min: number; max: number }): number[] =>
  [...new Set([800, 900, 1_000, batas.max])].filter(
    (bps) => bps >= batas.min && bps <= batas.max,
  );

/** The rate of a listed request in a few words; the first lender may still name it. */
function bungaPengajuan(loan: DirectLoan, t: Terjemah): string {
  const sepakat = agreedRate(loan);
  if (sepakat !== null) return formatBps(sepakat);
  const maks = formatBps(rateBounds(loan).max);
  return t(`kamu tentukan, maks. ${maks}`, `you set it, up to ${maks}`);
}

/** One request opened (design Pendana-Detail). */
export function RequestDetail({
  loan,
  saldo,
  busy,
  onFund,
  onTopUp,
  verified,
  identity,
  dariWallet = false,
  langkah = null,
  pilihan = [],
}: {
  loan: DirectLoan;
  /** What can go in: the saldo, or what the wallet holds when `dariWallet`. */
  saldo: number;
  /** The sources that hold money for this request; with two or more, one is picked. */
  pilihan?: PilihanDana[];
  busy: string | null;
  onFund: DanaiPengajuan;
  onTopUp: () => void;
  verified: boolean;
  identity?: ReactNode;
  /** The share goes straight from the lender's own wallet. */
  dariWallet?: boolean;
  /** What the wallet is doing now, while it funds. */
  langkah?: string | null;
}) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const [pilih, setPilih] = useState<SumberDana | null>(null);
  // Exactly one source funds a request; what it holds is all that can go in.
  const dipakai = pilihan.find((item) => item.id === pilih) ?? pilihan[0];
  const ada = dipakai ? dipakai.ada : saldo;
  const dariDompet = dipakai ? dipakai.id !== "saldo" : dariWallet;
  const asal = !dipakai
    ? dariWallet
      ? t("isi wallet-mu", "what's in your wallet")
      : t("saldomu", "your balance")
    : dipakai.id === "usdc"
      ? t("USDC di wallet-mu", "the USDC in your wallet")
      : dipakai.id === "idrx"
        ? t("isi wallet-mu", "what's in your wallet")
        : t("saldomu", "your balance");
  const [typed, setTyped] = useState<string | null>(null);
  // The first lender names the rate; everyone after lends at the same one.
  const sepakat = agreedRate(loan);
  const batas = rateBounds(loan);
  const [bungaTeks, setBungaTeks] = useState(persenTeks(batas.max));
  const bunga = sepakat ?? rateFromText(bungaTeks);
  const bungaOk =
    bunga !== null &&
    (sepakat !== null || (bunga >= batas.min && bunga <= batas.max));
  // What comes back, worked out at that rate (at the highest while it is being typed).
  const hitungan = atRate(loan, bungaOk ? bunga : batas.max);
  const remaining = Math.max(0, loan.amount - loan.funded);
  const amount =
    typed === null
      ? defaultContribution(remaining, ada)
      : Number(typed.replace(/\D/g, "")) || 0;
  const problem = contributionProblem(amount, remaining, ada);
  const valid = problem === null;
  const broke = ada < Math.min(MIN_CONTRIBUTION, remaining);
  const sisa = sisaHari(loan.fundingEndsAt);
  const min = Math.min(MIN_CONTRIBUTION, remaining);
  const max = Math.max(min, Math.min(remaining, Math.max(ada, min)));
  const geser = max > min ? ((amount - min) / (max - min)) * 100 : 100;
  const pesan =
    problem === "short_saldo"
      ? t(
          `Melebihi ${asal} (${formatRupiah(ada)}).`,
          `More than ${asal} (${formatRupiah(ada)}).`,
        )
      : problem === "too_much"
        ? t(
            `Paling banyak ${formatRupiah(remaining)}, sisa yang perlu didanai.`,
            `Up to ${formatRupiah(remaining)}, what's left to fund.`,
          )
        : problem === "too_small"
          ? t(
              `Minimal ${formatRupiah(MIN_CONTRIBUTION)}.`,
              `At least ${formatRupiah(MIN_CONTRIBUTION)}.`,
            )
          : t(
              `Mulai ${formatRupiah(MIN_CONTRIBUTION)}, paling banyak ${formatRupiah(remaining)}. ${asal.charAt(0).toUpperCase()}${asal.slice(1)} ${formatRupiah(ada)}.`,
              `From ${formatRupiah(MIN_CONTRIBUTION)} up to ${formatRupiah(remaining)}. ${asal.charAt(0).toUpperCase()}${asal.slice(1)}: ${formatRupiah(ada)}.`,
            );

  const cerita = bacaCerita(loan.purpose);
  const ceritaFakta: Array<[string, string]> = [];
  if (cerita.jenis)
    ceritaFakta.push([
      t("Jenis usaha", "Type of business"),
      namaPilihan(cerita.jenis, t<Bahasa>("id", "en")),
    ]);
  if (cerita.lama)
    ceritaFakta.push([
      t("Lama usaha", "Running for"),
      namaPilihan(cerita.lama, t<Bahasa>("id", "en")),
    ]);
  const fakta: Array<[string, string]> = loan.invoice
    ? [
        [t("Faktur ke", "Invoice to"), loan.invoice.buyerName],
        [t("Nilai faktur", "Invoice value"), formatRupiah(loan.invoice.amount)],
        [
          t("Dibayar sekali", "Paid in one go"),
          formatDay(loan.invoice.dueDate, bhs),
        ],
        [
          t("Pembeli pernah bayar", "Buyer has paid"),
          t(
            `${loan.invoice.buyerPayments}× ke usaha ini`,
            `${loan.invoice.buyerPayments}× to this business`,
          ),
        ],
      ]
    : [
        [
          t("Uang masuk per bulan", "Money in per month"),
          loan.monthlyIncome !== null
            ? `± ${formatRupiah(loan.monthlyIncome)}`
            : t("Belum dibaca", "Not read yet"),
        ],
        [
          t("Data dibaca", "Data read"),
          loan.monthlyIncome !== null ? t("6 bulan", "6 months") : "–",
        ],
        [t("Untuk", "For"), cerita.rencana ?? loan.purpose],
        ...ceritaFakta,
        [t("Pinjaman lain", "Other loans"), pinjamanLain(loan, t)],
        [t("Lama pinjaman", "Loan term"), t(lamaPinjaman(loan))],
      ];

  return (
    <>
      <div className="melayang kartu p detail-kumpul">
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
        <p className="detail-angka">
          <span className="n">{formatRupiah(loan.funded)}</span>{" "}
          <span className="redup k">
            {t("dari", "of")} {formatRupiah(loan.amount)}
          </span>
        </p>
        <div className="prog detail-prog">
          <i style={{ width: `${persenTerkumpul(loan)}%` }} />
        </div>
        <p className="kk redup detail-catatan">
          {t(
            <>
              Semua atau tidak sama sekali: kalau dalam {FUNDING_DAYS} hari
              belum penuh, uangmu kembali otomatis.
            </>,
            <>
              All or nothing: if it isn't full within {FUNDING_DAYS} days, your
              money comes back automatically.
            </>,
          )}
        </p>
      </div>

      <div className="bag">
        <h2>{t("Fakta usaha", "Business facts")}</h2>
      </div>
      <div className="fakta-kisi">
        {fakta.map(([label, nilai]) => (
          <div key={label} className="kartu p">
            <p className="kk redup">{label}</p>
            <p className="b">{nilai}</p>
          </div>
        ))}
      </div>
      {cerita.tentang ? (
        <div className="kartu p">
          <p className="kk redup">{t("Tentang usaha", "About the business")}</p>
          <p>{cerita.tentang}</p>
        </div>
      ) : null}
      <div className="kartu p fakta-bunga">
        <div className="bar">
          <span>{t("Bunga untuk pendana", "Interest for lenders")}</span>
          <span className="b">
            {bungaOk
              ? t(
                  `${formatBps(lenderRateBps(bunga))} per tahun`,
                  `${formatBps(lenderRateBps(bunga))} a year`,
                )
              : "–"}
          </span>
        </div>
        <div className="bar">
          <span>
            {loan.invoice
              ? t(
                  `Kembali ke semua pendana, sekali bayar ${formatDay(loan.invoice.dueDate)}`,
                  `Paid back to all lenders in one go on ${formatDay(loan.invoice.dueDate, "en")}`,
                )
              : t(
                  `Kembali ke semua pendana dalam ${lamaPinjaman(loan).id}`,
                  `Paid back to all lenders over ${lamaPinjaman(loan).en}`,
                )}
          </span>
          <span className="b">
            {bungaOk ? formatRupiah(hitungan.lenderDue) : "–"}
          </span>
        </div>
        <p className="kk redup">
          {t("Sudah dipotong bagian platform.", "After the platform's share.")}
        </p>
      </div>

      <Risiko />

      {!verified ? (
        <>
          {identity}
          <div className="danai-aksi">
            <button
              type="button"
              className="button primary btn btn-lebar"
              onClick={() =>
                document
                  .getElementById("identitas")
                  ?.scrollIntoView({ behavior: "smooth" })
              }
            >
              {t("Cek identitas dulu", "Check your ID first")}
            </button>
          </div>
        </>
      ) : broke ? (
        <div className="danai-aksi">
          <button
            type="button"
            className="button primary btn btn-lebar"
            onClick={onTopUp}
          >
            {t("Isi saldo dulu", "Top up first")}
          </button>
        </div>
      ) : (
        <>
          {loan.invoice ? null : sepakat === null ? (
            <div className="kartu p isi-tumpuk rapat">
              <label className="lbl" htmlFor={`bunga-${loan.id}`}>
                {t("Kamu mau bunga berapa?", "What rate do you want?")}
              </label>
              <div className="isian-satuan">
                <input
                  id={`bunga-${loan.id}`}
                  className="inp"
                  inputMode="decimal"
                  autoComplete="off"
                  value={bungaTeks}
                  aria-invalid={!bungaOk}
                  aria-describedby={`bunga-pesan-${loan.id}`}
                  onChange={(event) =>
                    setBungaTeks(
                      event.target.value.replace(/[^\d.,]/g, "").slice(0, 5),
                    )
                  }
                />
                <span>{t("% per tahun", "% a year")}</span>
              </div>
              <div className="chip-baris cepat">
                {pilihanBunga(batas).map((bps) => (
                  <button
                    key={bps}
                    type="button"
                    className={bunga === bps ? "chip on" : "chip"}
                    aria-pressed={bunga === bps}
                    onClick={() => setBungaTeks(persenTeks(bps))}
                  >
                    {formatBps(bps)}
                  </button>
                ))}
              </div>
              <p
                id={`bunga-pesan-${loan.id}`}
                className={bungaOk ? "bantu" : "bantu salah"}
              >
                {bungaOk
                  ? t(
                      `Usaha ini sanggup sampai ${formatBps(batas.max)}. Kamu pendana pertama, jadi bungamu berlaku untuk semua pendana. Kamu terima ${formatBps(lenderRateBps(bunga))} setelah bagian platform.`,
                      `This business can pay up to ${formatBps(batas.max)}. You're the first lender, so your rate applies to every lender. You receive ${formatBps(lenderRateBps(bunga))} after the platform's share.`,
                    )
                  : t(
                      `Isi antara ${formatBps(batas.min)} dan ${formatBps(batas.max)}.`,
                      `Enter between ${formatBps(batas.min)} and ${formatBps(batas.max)}.`,
                    )}
              </p>
            </div>
          ) : (
            <p className="info">
              <Ikon nama="info" />
              <span>
                {t(
                  `Bunganya sudah ditentukan ${formatBps(sepakat)} per tahun, sama untuk semua pendana. Kamu terima ${formatBps(lenderRateBps(sepakat))} setelah bagian platform.`,
                  `The rate is set at ${formatBps(sepakat)} a year, the same for every lender. You receive ${formatBps(lenderRateBps(sepakat))} after the platform's share.`,
                )}
              </span>
            </p>
          )}
          <div className="kartu p">
            <label className="lbl" htmlFor={`porsi-${loan.id}`}>
              {t(
                "Berapa yang mau kamu danai?",
                "How much do you want to fund?",
              )}
            </label>
            <input
              id={`porsi-${loan.id}`}
              className="inp"
              inputMode="numeric"
              autoComplete="off"
              value={amount ? titik.format(amount) : ""}
              aria-invalid={!valid}
              aria-describedby={`porsi-pesan-${loan.id}`}
              onChange={(event) =>
                setTyped(event.target.value.replace(/\D/g, ""))
              }
            />
            {max > min ? (
              <>
                <input
                  type="range"
                  className="geser"
                  min={min}
                  max={max}
                  step={50_000}
                  value={Math.min(max, Math.max(min, amount))}
                  aria-label={t("Geser porsi", "Slide to set your share")}
                  style={
                    {
                      marginTop: 12,
                      "--p": `${Math.max(0, Math.min(100, geser))}%`,
                    } as CSSProperties
                  }
                  onChange={(event) => setTyped(event.target.value)}
                />
                <div className="kk redup geser-ujung">
                  <span>{formatRupiah(min)}</span>
                  <span>{formatRupiah(max)}</span>
                </div>
              </>
            ) : null}
            <p
              id={`porsi-pesan-${loan.id}`}
              className={valid ? "bantu" : "bantu salah"}
            >
              {pesan}
            </p>
            {valid && bungaOk ? (
              <div className="hasil-kisi">
                <div className="hasil lancar">
                  <p className="kk b">{t("Kalau lancar", "If it goes well")}</p>
                  <p className="b">
                    ±{" "}
                    {formatRupiah(
                      expectedBack({ ...hitungan, myShare: amount }),
                    )}
                  </p>
                  <p className="kk redup">
                    {t(
                      "perkiraan, bukan jaminan",
                      "an estimate, not a promise",
                    )}
                  </p>
                </div>
                <div className="hasil gagal">
                  <p className="kk b">
                    {t("Kalau gagal bayar", "If the borrower can't pay")}
                  </p>
                  <p className="b">
                    {t(
                      `bisa hilang s.d. ${formatRupiah(amount)}`,
                      `you could lose up to ${formatRupiah(amount)}`,
                    )}
                  </p>
                </div>
              </div>
            ) : null}
          </div>
          {pilihan.length >= 2 ? (
            <fieldset className="kelompok sumber-dana">
              <legend className="lbl">
                {t(
                  "Mau pakai uang yang mana?",
                  "Which money do you want to use?",
                )}
              </legend>
              {pilihan.map((item) => (
                <label
                  key={item.id}
                  className={
                    dipakai?.id === item.id
                      ? "opsi on sumber-opsi"
                      : "opsi sumber-opsi"
                  }
                >
                  <input
                    type="radio"
                    name={`sumber-${loan.id}`}
                    className="visually-hidden"
                    checked={dipakai?.id === item.id}
                    disabled={busy !== null}
                    onChange={() => {
                      setPilih(item.id);
                      setTyped(null);
                    }}
                  />
                  <span className="t">
                    <b>{item.label}</b>
                    <span>{item.ket}</span>
                  </span>
                  <span className="b">{formatRupiah(item.ada)}</span>
                </label>
              ))}
              <p className="bantu">
                {t(
                  "Satu pendanaan memakai satu sumber saja.",
                  "One funding uses one source only.",
                )}
              </p>
            </fieldset>
          ) : null}
          {dariDompet && dipakai?.id !== "usdc" ? (
            <p className="kk redup">
              {t(
                "Uangnya langsung dari wallet-mu: kamu akan diminta menyetujui di wallet, lalu mendanai. Butuh sedikit ETH untuk biaya jaringan.",
                "The money comes straight from your wallet: you'll be asked to approve in the wallet, then fund. You need a little ETH for network fees.",
              )}
            </p>
          ) : null}
          {dipakai?.id === "usdc" ? (
            <p className="kk redup">
              {t(
                "USDC di wallet-mu ditukar ke Rupiah dalam satu tanda tangan, lalu langsung dipakai mendanai. Butuh sedikit ETH untuk biaya jaringan.",
                "The USDC in your wallet is swapped to Rupiah in one signature, then used to fund right away. You need a little ETH for network fees.",
              )}
            </p>
          ) : null}
          <FundConfirm
            key={loan.id}
            risiko={false}
            amount={amount}
            businessName={loan.businessName}
            busy={busy === `fund:${loan.id}`}
            locked={busy !== null || !valid || !bungaOk}
            onConfirm={() =>
              onFund(
                loan.id,
                amount,
                dipakai?.id,
                loan.invoice || bunga === null ? undefined : bunga,
              )
            }
          />
          {langkah && busy === `fund:${loan.id}` ? (
            <p className="bantu" role="status" aria-live="polite">
              {langkah}…
            </p>
          ) : null}
        </>
      )}
    </>
  );
}

/** A request that is already fully funded: how it stands, with nothing to fund. */
function DetailTerdanai({ loan }: { loan: DirectLoan }) {
  const t = useT();
  const lunas = loan.installments.filter((row) => row.status === "paid").length;
  const baris: Array<[Teks, ReactNode]> = [
    [
      { id: "Dana yang terkumpul", en: "Money raised" },
      formatRupiah(loan.amount),
    ],
    [{ id: "Lama", en: "Term" }, t(lamaPinjaman(loan))],
    [
      { id: "Cicilan yang sudah lunas", en: "Payments made" },
      t(
        `${lunas} dari ${loan.installments.length}`,
        `${lunas} of ${loan.installments.length}`,
      ),
    ],
    [
      { id: "Pendana dibayar kembali sampai", en: "Lenders get back up to" },
      formatRupiah(loan.lenderDue),
    ],
  ];
  return (
    <>
      <div className="kartu p">
        <p className="k redup">
          {loan.invoice
            ? t(
                `Faktur ke ${loan.invoice.buyerName}`,
                `Invoice to ${loan.invoice.buyerName}`,
              )
            : bacaCerita(loan.purpose).ringkas}
        </p>
        <span className="prog">
          <i style={{ width: "100%" }} />
        </span>
        <p className="k b">{t("Sudah terdanai penuh", "Fully funded")}</p>
        <dl className="sim-rows">
          {baris.map(([nama, nilai]) => (
            <div key={nama.id}>
              <dt>{t(nama)}</dt>
              <dd>{nilai}</dd>
            </div>
          ))}
        </dl>
      </div>
      <p className="info">
        <Ikon nama="info" />
        <span>
          {t(
            "Pengajuan ini sudah penuh, jadi tidak bisa didanai lagi. Kamu bisa melihat bagaimana pinjaman seperti ini berjalan.",
            "This request is full, so it can't be funded any more. You can see how a loan like this goes.",
          )}
        </span>
      </p>
    </>
  );
}

/** One request in the list (design Pendana-Jelajah). */
function KartuPengajuan({
  loan,
  onBuka,
  terdanai = false,
}: {
  loan: DirectLoan;
  onBuka: () => void;
  /** Already fully funded: shown to look at, not to fund. */
  terdanai?: boolean;
}) {
  const t = useT();
  const jenis = JENIS[loan.product];
  const sisa = terdanai ? null : sisaHari(loan.fundingEndsAt);
  const persen = terdanai ? 100 : persenTerkumpul(loan);
  const status = keadaan(loan);
  return (
    <div className={jenis.map}>
      <button type="button" className="isi berkas-tombol" onClick={onBuka}>
        <span className={`chip ${jenis.chip}`}>{t(jenis.kata)}</span>
        <b className="pengajuan-nama">{loan.businessName}</b>
        <span className="kk redup pengajuan-info">
          {loan.invoice
            ? t(
                `Faktur ke ${loan.invoice.buyerName}`,
                `Invoice to ${loan.invoice.buyerName}`,
              )
            : bacaCerita(loan.purpose).ringkas}
        </span>
        <span className="pengajuan-baris">
          <span className="n">{formatRupiah(loan.amount)}</span>
          <span className="k redup">{t(lamaPinjaman(loan))}</span>
        </span>
        <span className="prog">
          <i style={{ width: `${persen}%` }} />
        </span>
        <span className="kk pengajuan-baris kecil">
          <span>
            {terdanai
              ? t("Sudah terdanai penuh", "Fully funded")
              : t(`Terkumpul ${persen}%`, `${persen}% raised`)}
          </span>
          {terdanai ? (
            <span className={`chip ${status.chip}`}>{t(status.kata)}</span>
          ) : null}
          <span className="b">
            {sisa !== null
              ? t(
                  `Sisa ${sisa} hari`,
                  `${sisa} ${sisa === 1 ? "day" : "days"} left`,
                )
              : ""}
          </span>
        </span>
        <span className="k pengajuan-risiko">
          {loan.invoice
            ? t(
                `Pembayaran bergantung pada satu pembeli, ${loan.invoice.buyerName}.`,
                `Payment depends on one buyer, ${loan.invoice.buyerName}.`,
              )
            : loan.monthlyIncome !== null
              ? t(
                  `Uang masuk ± ${formatRupiah(loan.monthlyIncome)} per bulan, dibaca dari mutasi 6 bulan.`,
                  `Money in ± ${formatRupiah(loan.monthlyIncome)} a month, read from 6 months of statements.`,
                )
              : t(
                  "Data usaha belum dibaca.",
                  "Business data hasn't been read yet.",
                )}
        </span>
      </button>
    </div>
  );
}

/**
 * An invoice funded from the wallet (stage 3): the right to its payment is a
 * proof the wallet holds, and whoever holds it is paid. Shown to wallet
 * lenders only; a saldo lender never sees it.
 */
export const KATA_HAK_TAGIH = {
  judul: {
    id: "Hak tagih atas faktur ini ada di wallet kamu",
    en: "The right to this invoice's payment is in your wallet",
  },
  arti: {
    id: "Bukti kepemilikan hakmu atas faktur ini. Siapa yang memegangnya menerima pembayarannya.",
    en: "Proof that the right to this invoice is yours. Whoever holds it receives the payment.",
  },
  // The lender jargon check (left as it is) does not allow the word for it.
  label: (tokenId: string, t: Terjemah) =>
    t(`Bukti #${tokenShort(tokenId)}`, `Proof #${tokenShort(tokenId)}`),
};

function HakTagihWallet({
  loan,
  klaim,
}: {
  loan: DirectLoan;
  klaim?: WalletClaimable | undefined;
}) {
  const t = useT();
  const bukti = klaim?.tokens ?? [];
  if (bukti.length === 0) return null;
  return (
    <div className="hak-tagih">
      <span className="kk">{t(KATA_HAK_TAGIH.judul)}</span>
      <span className="kk redup">{t(KATA_HAK_TAGIH.arti)}</span>
      <span className="bukti">
        {bukti.map((token) => {
          const url = tokenRecordUrl(loan, token.tokenId);
          const label = KATA_HAK_TAGIH.label(token.tokenId, t);
          return url ? (
            <a
              key={token.tokenId}
              className="chip catatan-publik"
              href={url}
              target="_blank"
              rel="noreferrer"
            >
              {label}
            </a>
          ) : (
            <span key={token.tokenId} className="chip">
              {label}
            </span>
          );
        })}
      </span>
    </div>
  );
}

/** One funded loan on the lender's shelf (design Pendana-Rak). */
function KartuDidanai({
  loan,
  onBuka,
  klaim,
  busy = null,
  langkah = null,
  onAmbil,
}: {
  loan: DirectLoan;
  onBuka: () => void;
  /** What the lender's wallet can take out of the book now, if it funded from there. */
  klaim?: WalletClaimable | undefined;
  busy?: string | null;
  langkah?: string | null;
  onAmbil?: ((id: string, jenis: "claim" | "refund") => void) | undefined;
}) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const dariWallet = (loan.myWalletShare ?? 0) > 0;
  const jenisAmbil: "claim" | "refund" =
    loan.status === "cancelled" ? "refund" : "claim";
  const bisaAmbil =
    jenisAmbil === "refund"
      ? (klaim?.refundable.rupiah ?? 0)
      : (klaim?.rupiah ?? 0);
  const kunciAmbil = `ambil:${loan.id}`;
  const info = keadaan(loan);
  const lunas = loan.installments.filter((row) => row.status === "paid").length;
  const sisa = sisaHari(loan.fundingEndsAt);
  const catatan = publicRecordUrl(loan);
  return (
    <div className={info.map}>
      <button type="button" className="isi berkas-tombol" onClick={onBuka}>
        <span className="bag">
          <b>{loan.businessName}</b>
          <span className={`chip ${info.chip}`}>
            {loan.status === "active" && loan.daysLate === 0 ? (
              <span className="dot" />
            ) : null}
            {t(info.kata)}
          </span>
        </span>
        <span className="k redup pengajuan-info">
          {loan.status === "open"
            ? t(
                `Porsimu ${formatRupiah(loan.myShare)}${sisa !== null ? ` · sisa ${sisa} hari` : ""}`,
                `Your share ${formatRupiah(loan.myShare)}${sisa !== null ? ` · ${sisa} days left` : ""}`,
              )
            : loan.status === "cancelled"
              ? dariWallet
                ? t(
                    `Tidak terkumpul dalam ${FUNDING_DAYS} hari. Ambil kembali ${formatRupiah(loan.myWalletShare ?? 0)} ke wallet-mu.`,
                    `Not fully funded in ${FUNDING_DAYS} days. Collect ${formatRupiah(loan.myWalletShare ?? 0)} back to your wallet.`,
                  )
                : t(
                    `Tidak terkumpul dalam ${FUNDING_DAYS} hari. ${formatRupiah(loan.myShare)} sudah kembali ke saldo.`,
                    `Not fully funded in ${FUNDING_DAYS} days. ${formatRupiah(loan.myShare)} is back in your balance.`,
                  )
              : t(
                  `Porsimu ${formatRupiah(loan.myShare)} dari ${formatRupiah(loan.amount)}`,
                  `Your share ${formatRupiah(loan.myShare)} of ${formatRupiah(loan.amount)}`,
                )}
        </span>
        {dariWallet ? (
          <span className="kk redup">
            {t(
              "Kamu danai langsung dari wallet",
              "You funded straight from your wallet",
            )}
          </span>
        ) : null}
        {loan.status === "open" ? (
          <span className="prog">
            <i style={{ width: `${persenTerkumpul(loan)}%` }} />
          </span>
        ) : loan.status === "cancelled" ? null : (
          <>
            <Seg8 loan={loan} />
            <span className="kk redup">
              {t(
                `${lunas} dari ${loan.installments.length} cicilan sudah kembali`,
                `${lunas} of ${loan.installments.length} payments back`,
              )}{" "}
              · {formatRupiah(loan.received)}
            </span>
            <span className="kk redup">
              {t(
                <>
                  Sudah kembali {formatRupiah(loan.received)} dari ±{" "}
                  {formatRupiah(expectedBack(loan))} (sudah dipotong bagian
                  platform)
                </>,
                <>
                  {formatRupiah(loan.received)} back of ±{" "}
                  {formatRupiah(expectedBack(loan))} (after the platform's
                  share)
                </>,
              )}
              {loan.invoice && loan.status === "active"
                ? t(
                    ` · dibayar sekaligus ${formatDay(loan.invoice.dueDate)} dari faktur ke ${loan.invoice.buyerName}`,
                    ` · paid in one go on ${formatDay(loan.invoice.dueDate, "en")} from the invoice to ${loan.invoice.buyerName}`,
                  )
                : ""}
            </span>
          </>
        )}
      </button>
      {dariWallet && loan.product === "invoice" ? (
        <HakTagihWallet loan={loan} klaim={klaim} />
      ) : null}
      {dariWallet && onAmbil ? (
        <div className="ambil-wallet">
          <span className="kk">
            {bisaAmbil > 0
              ? t(
                  `Bisa diambil: ${formatRupiah(bisaAmbil)}`,
                  `Ready to collect: ${formatRupiah(bisaAmbil)}`,
                )
              : (loan.walletTaken ?? 0) > 0
                ? t(
                    `Sudah diambil ${formatRupiah(loan.walletTaken ?? 0)}`,
                    `Collected ${formatRupiah(loan.walletTaken ?? 0)}`,
                  )
                : t("Belum ada yang bisa diambil", "Nothing to collect yet")}
          </span>
          <button
            type="button"
            className="button btn"
            disabled={bisaAmbil <= 0 || busy !== null}
            aria-busy={busy === kunciAmbil}
            onClick={() => onAmbil(loan.id, jenisAmbil)}
          >
            {busy === kunciAmbil
              ? (langkah ?? t("Memproses", "Processing"))
              : t("Ambil ke wallet", "Collect to wallet")}
          </button>
        </div>
      ) : null}
      {catatan ? (
        <a
          className="chip catatan-publik"
          href={catatan}
          target="_blank"
          rel="noreferrer"
        >
          {t(
            "Tercatat publik · lihat catatan",
            "On the public record · view it",
          )}
        </a>
      ) : null}
    </div>
  );
}

/** A funded loan opened: what came back, per installment (design Pendana-Map). */
function PetaDanai({ loan }: { loan: DirectLoan }) {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const kembali = loan.received;
  const belum = Math.max(0, expectedBack(loan) - kembali);
  const berikut = loan.installments.find((row) => row.status === "due");
  return (
    <>
      {loan.status === "active" && loan.daysLate > 0 && berikut ? (
        <div className="awas">
          <span className="awas-ikon" aria-hidden="true">
            <Ikon nama="awas" />
          </span>
          <div>
            <p className="b">
              {t(
                `Cicilan ${berikut.seq} telat ${loan.daysLate} hari`,
                `Payment ${berikut.seq} is ${loan.daysLate} ${loan.daysLate === 1 ? "day" : "days"} late`,
              )}
            </p>
            <p className="k">
              {t(
                "Peminjam sudah diingatkan. Kamu tidak perlu melakukan apa pun.",
                "The borrower has been reminded. You don't need to do anything.",
              )}
            </p>
          </div>
        </div>
      ) : null}
      {loan.status === "defaulted" ? (
        <div className="awas">
          <span className="awas-ikon" aria-hidden="true">
            <Ikon nama="awas" />
          </span>
          <div>
            <p className="b">
              {t(
                "Pinjaman ini ditandai macet",
                "This loan is marked as defaulted",
              )}
            </p>
            <p className="k">
              {t(
                <>
                  Lewat 90 hari tanpa pembayaran. Sisa yang belum kembali{" "}
                  {formatRupiah(belum)}.
                </>,
                <>
                  Over 90 days without a payment. Still not paid back:{" "}
                  {formatRupiah(belum)}.
                </>,
              )}
            </p>
          </div>
        </div>
      ) : null}
      <div className="melayang kartu p peta-ringkas">
        <div>
          <p className="kk redup">{t("Sudah kembali", "Paid back")}</p>
          <p className="n hijau">{formatRupiah(kembali)}</p>
        </div>
        <div>
          <p className="kk redup">{t("Belum kembali", "Not paid back yet")}</p>
          <p className="n">{formatRupiah(belum)}</p>
        </div>
        <div className="peta-seg">
          <Seg8 loan={loan} />
        </div>
      </div>
      <div className={JENIS[loan.product].map}>
        <div className="isi">
          <div className="bag">
            <h2>{t("Uang kembali per cicilan", "Money back per payment")}</h2>
          </div>
          <div className="slot-daftar">
            {loan.installments.length === 0 ? (
              <p className="k redup">
                {t(
                  "Jadwal muncul setelah dana terkumpul dan cair.",
                  "The schedule shows up once the money is raised and paid out.",
                )}
              </p>
            ) : (
              loan.installments.map((row) => {
                const telat =
                  row.status === "due" &&
                  loan.daysLate > 0 &&
                  row.seq === berikut?.seq;
                const kelas =
                  row.status === "paid"
                    ? "slot lunas"
                    : telat
                      ? "slot telat"
                      : "slot";
                return (
                  <div key={row.seq} className={kelas}>
                    <span className="bul">
                      {row.status === "paid" ? (
                        <Ikon nama="centang" />
                      ) : telat ? (
                        "!"
                      ) : (
                        row.seq
                      )}
                    </span>
                    <span className="t">
                      <b>{formatHari(row.dueDate, bhs)}</b>
                      <span>
                        {row.status === "paid"
                          ? t("Sudah kembali", "Paid back")
                          : telat
                            ? t("Telat", "Late")
                            : row.seq === berikut?.seq
                              ? t("Berikutnya", "Next")
                              : ""}
                      </span>
                    </span>
                    <span className="v">
                      {row.status === "paid"
                        ? `+${formatRupiah(bagianCicilan(loan, row))}`
                        : telat
                          ? t("Belum", "Not yet")
                          : `±${formatRupiah(bagianCicilan(loan, row))}`}
                    </span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </>
  );
}

/** Coins stacked, one per installment paid back this month. */
function KoinTumpuk({ jumlah }: { jumlah: number }) {
  return (
    <div className="koin-tumpuk" aria-hidden="true">
      {Array.from({ length: Math.min(9, jumlah) }, (_, i) => (
        <span
          // biome-ignore lint/suspicious/noArrayIndexKey: a stack of identical coins
          key={i}
          className="koin baru"
          style={{ bottom: i * 13, animationDelay: `${i * 0.08}s` }}
        />
      ))}
    </div>
  );
}

/** Money back per week over the last six weeks, from the installments paid. */
function perMinggu(
  lending: DirectLoan[],
  t: Terjemah,
  bhs: Bahasa,
): Array<{ label: string; nilai: number }> {
  const hari = new Date();
  const awal = Date.UTC(
    hari.getUTCFullYear(),
    hari.getUTCMonth(),
    hari.getUTCDate(),
  );
  const minggu = Array.from({ length: 6 }, (_, i) => {
    const mulai = awal - (5 - i) * 7 * HARI - 6 * HARI;
    return { mulai, akhir: mulai + 7 * HARI, nilai: 0 };
  });
  for (const loan of lending) {
    for (const row of loan.installments) {
      if (row.status !== "paid") continue;
      const kapan = Date.parse(`${row.dueDate.slice(0, 10)}T00:00:00Z`);
      const m = minggu.find((x) => kapan >= x.mulai && kapan < x.akhir);
      if (m) m.nilai += bagianCicilan(loan, row);
    }
  }
  return minggu.map((m, i) => ({
    label:
      i === minggu.length - 1
        ? t("Ini", "This")
        : new Date(m.mulai).toLocaleDateString(LOKAL[bhs], {
            day: "numeric",
            month: i === 0 ? "short" : undefined,
            timeZone: "UTC",
          }),
    nilai: m.nilai,
  }));
}

type Tampil = { jenis: "daftar" } | { jenis: "buka"; id: string };

/** The example share the Explore deck estimates a return for. */
const CONTOH_DANA = 500_000;

/** What {@link CONTOH_DANA} in this request is likely to bring back, after the platform's part. */
const contohKembali = (loan: DirectLoan): number => {
  const due = atRate(loan, agreedRate(loan) ?? rateBounds(loan).max).lenderDue;
  return loan.amount > 0 ? Math.round((CONTOH_DANA * due) / loan.amount) : 0;
};

/** The desktop column beside the Explore deck: the top request in full. */
function RincianAtas({
  loan,
  chipSimpan,
  onBuka,
}: {
  loan: DirectLoan | undefined;
  chipSimpan: ReactNode;
  onBuka: (id: string) => void;
}) {
  const t = useT();
  if (!loan) return null;
  const sisa = sisaHari(loan.fundingEndsAt);
  const fakta: [string, string][] = loan.invoice
    ? [
        [t("Pembeli", "Buyer"), loan.invoice.buyerName],
        [
          t("Faktur jatuh tempo", "Invoice due"),
          formatDay(loan.invoice.dueDate),
        ],
      ]
    : loan.monthlyIncome
      ? [
          [
            t("Uang masuk per bulan", "Money in per month"),
            formatRupiah(loan.monthlyIncome),
          ],
        ]
      : [];
  return (
    <aside className="dk-rail">
      <div
        className="dk-kartu"
        style={{ display: "flex", flexDirection: "column", gap: 10 }}
      >
        <span className="kk b redup">{t(JENIS[loan.product].kata)}</span>
        <h2 className="j j3" style={{ margin: 0 }}>
          {loan.businessName}
        </h2>
        <span className="k redup">
          {loan.invoice
            ? t(
                `Faktur ke ${loan.invoice.buyerName}`,
                `Invoice to ${loan.invoice.buyerName}`,
              )
            : bacaCerita(loan.purpose).ringkas}
        </span>
        <div style={{ marginTop: 4 }}>
          {fakta.map(([k, v]) => (
            <div key={k} className="dk-baris">
              <span>{k}</span>
              <span>{v}</span>
            </div>
          ))}
          <div className="dk-baris">
            <span>{t("Bunga per tahun", "Interest a year")}</span>
            <span>{bungaPengajuan(loan, t)}</span>
          </div>
          <div className="dk-baris">
            <span>{t("Pinjaman", "Loan")}</span>
            <span>
              {formatRupiah(loan.amount)} · {t(lamaPinjaman(loan))}
            </span>
          </div>
          <div className="dk-baris">
            <span>{t("Terkumpul", "Funded")}</span>
            <span>
              {persenTerkumpul(loan)}%
              {sisa !== null
                ? t(` · sisa ${sisa} hari`, ` · ${sisa} days left`)
                : ""}
            </span>
          </div>
        </div>
        <div
          style={{
            background: "var(--rumput-muda)",
            borderRadius: 16,
            padding: 12,
          }}
        >
          <p className="kk b" style={{ color: "var(--rumput-tua)" }}>
            {t(
              `Kalau kamu danai ${formatRupiah(CONTOH_DANA)} dan lunas tepat waktu`,
              `If you fund ${formatRupiah(CONTOH_DANA)} and it's repaid on time`,
            )}
          </p>
          <p className="b" style={{ marginTop: 4 }}>
            {agreedRate(loan) === null ? t("s.d.", "up to") : "±"}{" "}
            {formatRupiah(contohKembali(loan))}
          </p>
          <p className="kk redup">
            {t("perkiraan, bukan jaminan", "an estimate, not a guarantee")}
          </p>
        </div>
        <div style={{ alignSelf: "flex-start" }}>{chipSimpan}</div>
        <button
          type="button"
          className="btn btn-lebar"
          onClick={() => onBuka(loan.id)}
        >
          {t("Lihat & danai", "View & fund")}
        </button>
      </div>
      <div className="risiko">
        <Ikon nama="info" />
        <span>
          {t(
            "Uangmu bisa hilang. Tidak ada jaminan dan belum ada dana cadangan.",
            "You can lose money. There is no collateral and no reserve fund yet.",
          )}
        </span>
      </div>
    </aside>
  );
}

export function LenderHome({
  overview,
  saldo,
  busy,
  onFund,
  onTopUp,
  verified = true,
  identity,
  bagian = "semua",
  nama = null,
  daya,
  dayaWallet = null,
  klaim = {},
  langkah = null,
  onAmbil,
  atas,
  sumber,
  muatCatatan,
  children,
}: {
  /**
   * IDRX in the lender's own wallet, or null without one. A request on the
   * public book is funded straight from it, so this is all that can go in.
   */
  dayaWallet?: number | null;
  /** What each wallet-funded loan can hand back now, by loan id. */
  klaim?: Record<string, WalletClaimable>;
  /** What the lender's own wallet holds, in Rupiah, by kind. */
  sumber?: { idrx: number; usdc: number };
  /** What the wallet is doing now (funding or taking money out). */
  langkah?: string | null;
  /** Takes returns or a refund out of the book into the wallet. */
  onAmbil?: (id: string, jenis: "claim" | "refund") => void;
  /** Shown right under the saldo card, e.g. the wallet row. */
  atas?: ReactNode;
  overview: DirectOverview;
  saldo: number;
  /** What the lender can put in right now: the saldo plus IDRX in their own wallet. */
  daya?: number;
  busy: string | null;
  onFund: DanaiPengajuan;
  onTopUp: () => void;
  /** The lender's identity has been checked. */
  verified?: boolean;
  /** The identity check, shown before funding while it is not done. */
  identity?: ReactNode;
  /** Reads a loan's public record (Envio); left out, nothing is shown. */
  muatCatatan?: MuatCatatan;
  children?: ReactNode;
  /**
   * "rak" is what they funded (design Pendana-Rak), "jelajah" the requests to
   * fund (Pendana-Jelajah); "semua" shows both on one page.
   */
  bagian?: "semua" | "rak" | "jelajah";
  /** The lender's first name, for the greeting. */
  nama?: string | null;
}) {
  const t = useT();
  const { bahasa: bahasaIni } = useBahasa();
  const [tampil, setTampil] = useState<Tampil>({ jenis: "daftar" });
  const [cari, setCari] = useState("");
  const [saring, setSaring] = useState<"semua" | DirectLoan["product"]>(
    "semua",
  );
  /** Jelajah shows what can still be funded, or what is already full. */
  const [daftar, setDaftar] = useState<"terbuka" | "terdanai">("terbuka");
  /** The request on top of the Explore deck, for the desktop details column. */
  const [atasDek, setAtasDek] = useState<string | null>(null);
  const simpanan = useSimpanan();
  const [pesanDek, setPesanDek] = useState<string | null>(null);
  useEffect(() => {
    if (!pesanDek) return;
    const id = setTimeout(() => setPesanDek(null), 2200);
    return () => clearTimeout(id);
  }, [pesanDek]);
  const { back } = lendingTotals(overview.lending);
  const lent = stillLent(overview.lending);

  const dibuka =
    tampil.jenis === "buka"
      ? [...overview.open, ...overview.lending, ...overview.filled].find(
          (loan) => loan.id === tampil.id,
        )
      : undefined;
  // A request that filled up or closed is no longer there to open.
  useEffect(() => {
    if (tampil.jenis === "buka" && !dibuka) setTampil({ jenis: "daftar" });
  }, [tampil, dibuka]);
  const tutup = () => setTampil({ jenis: "daftar" });
  // Every source with money for this request; with two or more, the lender picks one.
  const pilihanUntuk = (loan: DirectLoan): PilihanDana[] => {
    const dariBuku = fundsFromWallet(loan, dayaWallet !== null);
    const out: PilihanDana[] = [];
    if (!dariBuku && saldo > 0) {
      out.push({
        id: "saldo",
        label: t("Saldo Lokartha", "Lokartha balance"),
        ket: t("Uang yang sudah ada di Lokartha", "Money already in Lokartha"),
        ada: saldo,
      });
    }
    if ((sumber?.idrx ?? 0) > 0) {
      out.push({
        id: "idrx",
        label: t("MockIDRX di wallet", "MockIDRX in wallet"),
        ket: t("Langsung dari wallet-mu", "Straight from your wallet"),
        ada: sumber?.idrx ?? 0,
      });
    }
    if ((sumber?.usdc ?? 0) > 0) {
      out.push({
        id: "usdc",
        label: t("USDC di wallet", "USDC in wallet"),
        ket: t(
          "Ditukar ke Rupiah saat mendanai",
          "Swapped to Rupiah when you fund",
        ),
        ada: sumber?.usdc ?? 0,
      });
    }
    return out;
  };
  // A request on the public book takes only what the wallet holds.
  const dayaUntuk = (loan: DirectLoan): number =>
    fundsFromWallet(loan, dayaWallet !== null)
      ? (dayaWallet ?? 0)
      : (daya ?? saldo);

  if (
    dibuka &&
    overview.lending.some((loan) => loan.id === dibuka.id) &&
    bagian !== "jelajah"
  ) {
    return (
      <Layar
        peran="pendana"
        judul={dibuka.businessName}
        sub={`Porsimu ${formatRupiah(dibuka.myShare)} dari ${formatRupiah(dibuka.amount)}`}
        onKembali={tutup}
        hias="kilau"
        kanan={<span className="chip c-kaca">{t(keadaan(dibuka).kata)}</span>}
      >
        <PetaDanai loan={dibuka} />
        <CatatanPublik loanId={dibuka.id} muat={muatCatatan} />
        {children}
      </Layar>
    );
  }
  if (dibuka && overview.filled.some((loan) => loan.id === dibuka.id)) {
    return (
      <Layar
        peran="pendana"
        judul={dibuka.businessName}
        sub={`${formatRupiah(dibuka.amount)} · ${t(lamaPinjaman(dibuka))}`}
        onKembali={tutup}
        hias="awan"
        kanan={<span className="chip c-kaca">{t(keadaan(dibuka).kata)}</span>}
      >
        <DetailTerdanai loan={dibuka} />
        <CatatanPublik loanId={dibuka.id} muat={muatCatatan} />
        {children}
      </Layar>
    );
  }
  if (dibuka && overview.open.some((loan) => loan.id === dibuka.id)) {
    return (
      <Layar
        peran="pendana"
        judul={dibuka.businessName}
        sub={`${formatRupiah(dibuka.amount)} · ${t(lamaPinjaman(dibuka))}`}
        onKembali={tutup}
        hias="awan"
        kanan={
          <span className="chip c-kaca">{t(JENIS[dibuka.product].kata)}</span>
        }
      >
        <RequestDetail
          loan={dibuka}
          saldo={dayaUntuk(dibuka)}
          pilihan={pilihanUntuk(dibuka)}
          dariWallet={fundsFromWallet(dibuka, dayaWallet !== null)}
          langkah={langkah}
          busy={busy}
          onFund={onFund}
          onTopUp={onTopUp}
          verified={verified}
          identity={identity}
        />
        <CatatanPublik loanId={dibuka.id} muat={muatCatatan} />
        {children}
      </Layar>
    );
  }

  const aktif = overview.lending.filter(
    (loan) => loan.status === "active" || loan.status === "open",
  );
  const bulanIni = new Date().toISOString().slice(0, 7);
  const koinBulanIni = overview.lending.flatMap((loan) =>
    loan.installments
      .filter(
        (row) => row.status === "paid" && row.dueDate.startsWith(bulanIni),
      )
      .map((row) => bagianCicilan(loan, row)),
  );
  const kembaliBulanIni = koinBulanIni.reduce((a, b) => a + b, 0);
  const telat = overview.lending.filter(
    (loan) => loan.status === "active" && loan.daysLate > 0,
  ).length;

  const rak = (
    <>
      <KantongMini saldo={saldo} usaha={usahaDariPinjaman(overview.lending)} />
      <div className="kartu p rak-koin">
        <KoinTumpuk jumlah={koinBulanIni.length} />
        <div className="rak-koin-teks">
          <p className="kk b hijau">
            {t("Uang kembali bulan ini", "Money back this month")}
          </p>
          <p className="n">{formatRupiah(kembaliBulanIni)}</p>
          <p className="kk redup">
            {koinBulanIni.length > 0
              ? t(
                  "Satu koin = satu cicilan yang masuk ke saldomu.",
                  "One coin = one payment into your balance.",
                )
              : t(
                  "Belum ada cicilan masuk bulan ini.",
                  "No payments have come in this month yet.",
                )}
          </p>
          <Link className="btn btn-k btn-garis" href="/notifikasi">
            {t("Lihat cicilan masuk", "See payments in")}
          </Link>
        </div>
      </div>
      <div className="kartu p rak-didanai">
        <div>
          <p className="kk redup b">{t("Sedang didanai", "Funding now")}</p>
          <p className="n">{formatRupiah(lent)}</p>
        </div>
        <span className="chip c-u">
          {t(
            `${aktif.length} usaha`,
            `${aktif.length} ${aktif.length === 1 ? "business" : "businesses"}`,
          )}
        </span>
      </div>
    </>
  );

  const kartuSaku: KartuSaku[] = [
    ...overview.lending.map((loan): KartuSaku => {
      const info = keadaan(loan);
      const lunas = loan.installments.filter(
        (row) => row.status === "paid",
      ).length;
      const n = loan.installments.length;
      const sisa = sisaHari(loan.fundingEndsAt);
      const batal = loan.status === "cancelled";
      return {
        id: loan.id,
        nama: loan.businessName,
        kota:
          loan.product === "invoice"
            ? t("Pendanaan faktur", "Invoice funding")
            : t("Pinjaman usaha", "Business loan"),
        jenis: loan.invoice
          ? t(`${loan.tenorDays} hari`, `${loan.tenorDays} days`)
          : t(
              `${Math.round(loan.tenorDays / 7)} mgg`,
              `${Math.round(loan.tenorDays / 7)} wks`,
            ),
        status: t(info.kata),
        chip: info.chip,
        share: batal
          ? t(
              `${formatRupiah(loan.myShare)} kembali ke saldomu`,
              `${formatRupiah(loan.myShare)} refunded to your balance`,
            )
          : loan.status === "open"
            ? t(
                `Porsimu ${formatRupiah(loan.myShare)}${sisa !== null ? ` · sisa ${sisa} hari` : ""}`,
                `Your share ${formatRupiah(loan.myShare)}${sisa !== null ? ` · ${sisa} days left` : ""}`,
              )
            : t(
                `Porsimu ${formatRupiah(loan.myShare)} dari ${formatRupiah(loan.amount)}`,
                `Your share ${formatRupiah(loan.myShare)} of ${formatRupiah(loan.amount)}`,
              ),
        sub: batal
          ? t(
              `Tidak terkumpul penuh dalam ${FUNDING_DAYS} hari`,
              `Not fully funded within ${FUNDING_DAYS} days`,
            )
          : loan.status === "open"
            ? t(
                `${persenTerkumpul(loan)}% terkumpul`,
                `${persenTerkumpul(loan)}% funded so far`,
              )
            : t(
                `${lunas} dari ${n} cicilan kembali · ${formatRupiah(loan.received)}`,
                `${lunas} of ${n} payments back · ${formatRupiah(loan.received)}`,
              ),
        prog: batal
          ? 0
          : loan.status === "open"
            ? persenTerkumpul(loan)
            : n > 0
              ? (lunas / n) * 100
              : 0,
        latar: batal
          ? "linear-gradient(160deg,#EEF1F6,#C9D0DB)"
          : loan.product === "invoice"
            ? "linear-gradient(160deg,#FFF1C7,#F5C84B)"
            : "linear-gradient(160deg,#D6E6FF,#8DB8FF)",
        ilus:
          loan.product === "invoice"
            ? "/d/ilus-faktur.svg"
            : "/d/ilus-warung.svg",
        mati: batal,
        aksi: batal ? t("Lihat saldo", "See refund") : t("Buka", "Open"),
        ...(batal
          ? { href: "/saldo" }
          : { onBuka: () => setTampil({ jenis: "buka", id: loan.id }) }),
      };
    }),
    {
      id: "baru",
      nama: t("Cari usaha baru", "Find a new business"),
      kota: t(
        `${overview.open.length} usaha terbuka sekarang`,
        `${overview.open.length} businesses open now`,
      ),
      jenis: t("Jelajah", "Explore"),
      status: t("Baru", "New"),
      chip: "c-u",
      share: t(
        `Danai sebagian mulai ${formatRupiah(MIN_CONTRIBUTION)}`,
        `Fund a slice from ${formatRupiah(MIN_CONTRIBUTION)}`,
      ),
      sub: t(
        "Geser pengajuan dari usaha di sekitarmu",
        "Swipe through requests near you",
      ),
      prog: 0,
      latar: "linear-gradient(160deg,#FBD8EE,#C7B3F5)",
      ilus: "/d/ilus-patungan.svg",
      aksi: t("Jelajah", "Explore"),
      href: "/lend/jelajah",
    },
  ];
  const catatanSaku = (
    <div className="risiko">
      <Ikon nama="awas" />
      <span>
        {t(
          "Uang kembali sudah dipotong bagian platform. Uangmu bisa hilang: tidak ada jaminan dan belum ada dana cadangan.",
          "Money back is after the platform's share. You can lose money: there is no collateral and no reserve fund yet.",
        )}
      </span>
    </div>
  );
  // Wallet-funded loans keep their own card: money is taken out from there.
  const dariWalletSaja = overview.lending.filter(
    (loan) => (loan.myWalletShare ?? 0) > 0,
  );
  const kartuWallet = dariWalletSaja.map((loan) => (
    <KartuDidanai
      key={loan.id}
      loan={loan}
      onBuka={() => setTampil({ jenis: "buka", id: loan.id })}
      klaim={klaim[loan.id]}
      busy={busy}
      langkah={langkah}
      onAmbil={onAmbil}
    />
  ));

  const daftarDidanai = (
    <>
      <div className="bag">
        <h2>{t("Yang kamu danai", "What you've funded")}</h2>
        <Link href="/lend/jelajah">{t("Cari lagi", "Find more")}</Link>
      </div>
      {overview.lending.length === 0 ? (
        <div className="kartu p kosong-kartu">
          <b>
            {t(
              "Belum ada usaha yang kamu danai",
              "You haven't funded a business yet",
            )}
          </b>
          <p className="k redup">
            {t(
              <>
                Mulai dari {formatRupiah(MIN_CONTRIBUTION)} di halaman Jelajah.
              </>,
              <>
                Start from {formatRupiah(MIN_CONTRIBUTION)} on the Explore page.
              </>,
            )}
          </p>
        </div>
      ) : (
        <>
          <SakuPool kartu={kartuSaku} />
          {catatanSaku}
          {kartuWallet}
        </>
      )}
    </>
  );

  const kata = cari.trim().toLowerCase();
  const sumberDaftar = daftar === "terdanai" ? overview.filled : overview.open;
  const terbuka = sumberDaftar.filter(
    (loan) =>
      (saring === "semua" || loan.product === saring) &&
      (kata === "" ||
        `${loan.businessName} ${loan.purpose} ${loan.invoice?.buyerName ?? ""}`
          .toLowerCase()
          .includes(kata)),
  );
  const urut =
    daftar === "terdanai"
      ? terbuka
      : [...terbuka].sort(
          (a, b) =>
            (sisaHari(a.fundingEndsAt) ?? 99) -
            (sisaHari(b.fundingEndsAt) ?? 99),
        );
  const pilihDaftar = (
    <div className="jelajah-saring">
      {(
        [
          ["terbuka", t("Masih terbuka", "Still open"), overview.open.length],
          [
            "terdanai",
            t("Sudah terdanai", "Already funded"),
            overview.filled.length,
          ],
        ] as const
      ).map(([kunci, label, jumlah]) => (
        <button
          key={kunci}
          type="button"
          className={daftar === kunci ? "chip on" : "chip"}
          aria-pressed={daftar === kunci}
          onClick={() => setDaftar(kunci)}
        >
          {label} · {jumlah}
        </button>
      ))}
    </div>
  );
  const pakaiDek = bagian === "jelajah" && daftar === "terbuka";
  const kartuDek: KartuDek[] = urut.map((loan) => {
    const invoice = loan.product === "invoice";
    const sisa = sisaHari(loan.fundingEndsAt);
    const persen = persenTerkumpul(loan);
    return {
      id: loan.id,
      jenis: t(JENIS[loan.product].kata),
      chip: invoice ? "c-d" : "c-l",
      latar: invoice
        ? "linear-gradient(180deg,#FFE7A8,#FFF6DC)"
        : "linear-gradient(180deg,#BFD8FF,#E6F0FF)",
      ilus: invoice ? "/d/ilus-faktur.svg" : "/d/ilus-warung.svg",
      nama: loan.businessName,
      info: loan.invoice
        ? t(
            `Faktur ke ${loan.invoice.buyerName}`,
            `Invoice to ${loan.invoice.buyerName}`,
          )
        : bacaCerita(loan.purpose).ringkas,
      nominal: formatRupiah(loan.amount),
      lama: t(lamaPinjaman(loan)),
      persen,
      terkumpul: t(`${persen}% terkumpul`, `${persen}% funded`),
      sisa:
        sisa === null
          ? ""
          : t(
              `sisa ${sisa} hari`,
              `${sisa} ${sisa === 1 ? "day" : "days"} left`,
            ),
      catatan: invoice
        ? t(
            "Pembayaran bergantung pada satu pembeli.",
            "Repayment depends on a single buyer.",
          )
        : loan.monthlyIncome
          ? t(
              `Uang masuk rata-rata ${formatRupiah(loan.monthlyIncome)} per bulan.`,
              `Money in averages ${formatRupiah(loan.monthlyIncome)} a month.`,
            )
          : t(
              "Baca rinciannya sebelum mendanai.",
              "Read the details before you fund.",
            ),
      est: `${agreedRate(loan) === null ? t("s.d.", "up to") : "±"} ${formatRupiah(contohKembali(loan))} ${t("kembali", "back")}`,
    };
  });
  const dek = (
    <DekPengajuan
      kartu={kartuDek}
      simpan={simpanan.simpan}
      onSimpan={(id, namaUsaha) => {
        simpanan.tandai(id);
        setPesanDek(
          t(
            `${namaUsaha} disimpan ke daftar pilihan`,
            `Saved ${namaUsaha} to your shortlist`,
          ),
        );
      }}
      onBuka={(id) => setTampil({ jenis: "buka", id })}
      onAtas={setAtasDek}
      contoh={formatRupiah(CONTOH_DANA)}
    />
  );
  const chipSimpan = (
    <span className="chip c-d">
      <Ikon nama="hati" />{" "}
      {t(`${simpanan.jumlah} disimpan`, `${simpanan.jumlah} saved`)}
    </span>
  );
  const jelajah = (
    <>
      {pilihDaftar}
      <div className="jelajah-saring">
        {(
          [
            ["semua", t("Semua", "All")],
            ["cashflow", t("Kebutuhan usaha", "Working capital")],
            ["invoice", t("Tagihan pembeli", "Buyer invoice")],
          ] as const
        ).map(([kunci, kata]) => (
          <button
            key={kunci}
            type="button"
            className={saring === kunci ? "chip on" : "chip"}
            aria-pressed={saring === kunci}
            onClick={() => setSaring(kunci)}
          >
            {kata}
          </button>
        ))}
      </div>
      <div className="bag">
        <span className="k redup" aria-live="polite">
          {daftar === "terdanai"
            ? t(
                `${urut.length} pengajuan sudah terdanai`,
                `${urut.length} already funded`,
              )
            : t(
                `${urut.length} pengajuan terbuka`,
                `${urut.length} open ${urut.length === 1 ? "application" : "applications"}`,
              )}
        </span>
        <span className="k b">
          {daftar === "terdanai"
            ? t("Urut: terbaru", "Sort: newest")
            : t("Urut: sisa waktu", "Sort: time left")}
        </span>
      </div>
      {urut.length === 0 ? (
        <div className="kartu p kosong-kartu">
          <b>{t("Belum ada pengajuan", "No applications yet")}</b>
          <p className="k redup">
            {t(
              "Halaman ini memeriksa sendiri tiap beberapa detik.",
              "This page checks again every few seconds.",
            )}
          </p>
        </div>
      ) : pakaiDek ? (
        <>
          <div className="bag">{chipSimpan}</div>
          {dek}
        </>
      ) : (
        urut.map((loan) => (
          <KartuPengajuan
            key={loan.id}
            loan={loan}
            terdanai={daftar === "terdanai"}
            onBuka={() => setTampil({ jenis: "buka", id: loan.id })}
          />
        ))
      )}
    </>
  );

  if (bagian === "jelajah") {
    return (
      <Layar
        peran="pendana"
        judul={t("Pengajuan", "Applications")}
        sub={t("Pilih usaha yang mau kamu danai.", "Pick a business to fund.")}
        hias="kilau"
        atas={
          <label className="cari-langit">
            <Ikon nama="cari" />
            <input
              type="search"
              aria-label={t(
                "Cari jenis usaha atau kota",
                "Search by type of business or city",
              )}
              placeholder={t(
                "Cari jenis usaha atau kota",
                "Search by type of business or city",
              )}
              value={cari}
              onChange={(event) => setCari(event.target.value)}
            />
          </label>
        }
        chip={t(
          `${overview.open.length} pengajuan terbuka`,
          `${overview.open.length} open applications`,
        )}
      >
        {identity}
        <div className="hp-saja" style={{ display: "contents" }}>
          {jelajah}
        </div>
        <div className="dk-saja jelajah-meja">
          <aside className="jelajah-kiri">
            <div className="kartu p">{pilihDaftar}</div>
            <fieldset className="kartu jelajah-saring-meja">
              <legend className="kk redup b">
                {t("Jenis pinjaman", "Loan type")}
              </legend>
              {(
                [
                  ["semua", t("Semua pengajuan", "All applications")],
                  ["cashflow", t("Kebutuhan usaha", "Working capital")],
                  ["invoice", t("Tagihan pembeli", "Buyer invoice")],
                ] as const
              ).map(([kunci, label]) => (
                <label
                  key={kunci}
                  className={
                    saring === kunci ? "saring-baris on" : "saring-baris"
                  }
                >
                  <input
                    type="radio"
                    className="visually-hidden"
                    name="jenis-meja"
                    checked={saring === kunci}
                    onChange={() => setSaring(kunci)}
                  />
                  <span className="radio" aria-hidden="true" />
                  {label}
                </label>
              ))}
              <p className="kk redup jelajah-urut">
                {urut.length} pengajuan ·{" "}
                {daftar === "terdanai" ? "urut terbaru" : "urut sisa waktu"}
              </p>
            </fieldset>
            <p className="info">
              <Ikon nama="info" />
              <span>
                {t(
                  <>
                    Mulai dari {formatRupiah(MIN_CONTRIBUTION)}. Uang kembali
                    tiap cicilan masuk.
                  </>,
                  <>
                    From {formatRupiah(MIN_CONTRIBUTION)}. Money comes back with
                    every payment.
                  </>,
                )}
              </span>
            </p>
          </aside>
          {urut.length === 0 ? (
            <div className="kartu p kosong-kartu">
              <b>{t("Belum ada pengajuan", "No applications yet")}</b>
              <p className="k redup">
                {t(
                  "Halaman ini memeriksa sendiri tiap beberapa detik.",
                  "This page checks again every few seconds.",
                )}
              </p>
            </div>
          ) : pakaiDek ? (
            <div className="jelajah-dek-meja">
              <div className="jelajah-dek-tengah">{dek}</div>
              <RincianAtas
                loan={urut.find((loan) => loan.id === atasDek) ?? urut[0]}
                chipSimpan={chipSimpan}
                onBuka={(id) => setTampil({ jenis: "buka", id })}
              />
            </div>
          ) : (
            <div className="jelajah-grid">
              {urut.map((loan) => (
                <KartuPengajuan
                  key={loan.id}
                  loan={loan}
                  terdanai={daftar === "terdanai"}
                  onBuka={() => setTampil({ jenis: "buka", id: loan.id })}
                />
              ))}
            </div>
          )}
        </div>
        {pesanDek
          ? keBody(
              <div className="toast" role="status" style={{ zIndex: 400 }}>
                <Ikon nama="hati" />
                {pesanDek}
              </div>,
            )
          : null}
        {children}
      </Layar>
    );
  }

  const judul = nama ? `Halo, ${nama}` : t("Halo", "Hi");
  const sub =
    aktif.length > 0
      ? t(
          `Uangmu sedang bekerja di ${aktif.length} usaha.`,
          `Your money is working in ${aktif.length} ${aktif.length === 1 ? "business" : "businesses"}.`,
        )
      : t(
          `Mulai danai usaha dari ${formatRupiah(MIN_CONTRIBUTION)}.`,
          `Start funding businesses from ${formatRupiah(MIN_CONTRIBUTION)}.`,
        );

  if (bagian === "rak") {
    const minggu = perMinggu(overview.lending, t, bahasaIni);
    const puncak = Math.max(1, ...minggu.map((m) => m.nilai));
    const macet = overview.lending.filter(
      (loan) => loan.status === "defaulted",
    ).length;
    return (
      <Layar
        peran="pendana"
        judul={judul}
        sub={sub}
        hias="awan"
        chip={t("Pendana", "Lender")}
        aksiAtas={
          <>
            <Link className="btn btn-krem" href="/saldo">
              <Ikon nama="tambah" />
              {t("Isi saldo", "Top up")}
            </Link>
            <Link className="btn btn-kaca" href="/lend/jelajah">
              {t("Cari pengajuan", "Find applications")}
            </Link>
          </>
        }
        rail={
          <>
            <div className="dk-saja">
              <KantongMini
                saldo={saldo}
                usaha={usahaDariPinjaman(overview.lending)}
              />
            </div>
            <div className="kartu dk-saja rail-angka4">
              <div>
                <p className="kk redup">{t("Sedang didanai", "Funding now")}</p>
                <p className="n">{formatRupiah(lent)}</p>
              </div>
              <div>
                <p className="kk redup">{t("Sudah kembali", "Paid back")}</p>
                <p className="n hijau">{formatRupiah(back)}</p>
              </div>
              <div>
                <p className="kk redup">{t("Telat", "Late")}</p>
                <p className="n">{telat}</p>
              </div>
              <div>
                <p className="kk redup">Macet</p>
                <p className="n">{macet}</p>
              </div>
            </div>
            <p className="dk-saja rail-risiko">
              <Ikon nama="awas" />
              <span>
                {t(
                  "Uangmu bisa berkurang. Tidak ada agunan dan belum ada dana cadangan.",
                  "Your money can go down. There's no collateral and no reserve fund yet.",
                )}
              </span>
            </p>
          </>
        }
      >
        <div className="rak-hp hp-saja">
          {rak}
          {atas}
          {identity}
          {daftarDidanai}
        </div>
        {identity ? <div className="dk-saja">{identity}</div> : null}
        {atas ? <div className="dk-saja">{atas}</div> : null}
        <section className="dk-saja rak-didanai-meja" aria-labelledby="didanai">
          <div className="dk-kartu rak-saku-meja">
            <div className="dk-h">
              <h2 id="didanai">{t("Yang kamu danai", "What you've funded")}</h2>
              <span className="k redup">
                {t(
                  "Geser, pakai panah, atau tekan ← →",
                  "Drag, use the arrows, or press ← →",
                )}
              </span>
            </div>
            {overview.lending.length === 0 ? (
              <div className="kartu p kosong-kartu">
                <b>
                  {t(
                    "Belum ada usaha yang kamu danai",
                    "You haven't funded a business yet",
                  )}
                </b>
                <p className="k redup">
                  {t(
                    <>
                      Mulai dari {formatRupiah(MIN_CONTRIBUTION)} di halaman
                      Jelajah.
                    </>,
                    <>
                      Start from {formatRupiah(MIN_CONTRIBUTION)} on the Explore
                      page.
                    </>,
                  )}
                </p>
              </div>
            ) : (
              <div style={{ maxWidth: 680, margin: "18px auto 0" }}>
                <SakuPool kartu={kartuSaku} />
              </div>
            )}
          </div>
          {overview.lending.length > 0 ? (
            <>
              {catatanSaku}
              {kartuWallet.length ? (
                <div className="grid-didanai">{kartuWallet}</div>
              ) : null}
            </>
          ) : null}
        </section>
        <div className="kartu dk-saja rak-grafik">
          <div className="rak-grafik-koin">
            <KoinTumpuk jumlah={Math.min(5, koinBulanIni.length)} />
          </div>
          <div className="rak-grafik-isi">
            <div className="dk-h">
              <h2>{t("Uang kembali per minggu", "Money back per week")}</h2>
              <span className="chip c-u">{t("6 minggu", "6 weeks")}</span>
            </div>
            <div
              className="grafik"
              role="img"
              aria-label={`${t("Uang kembali enam minggu terakhir", "Money back over the last six weeks")}: ${minggu
                .map((m) => `${m.label} ${formatRupiah(m.nilai)}`)
                .join(", ")}`}
            >
              {minggu.map((m, i) => (
                <div key={m.label} className="grafik-kolom">
                  <div className="grafik-wadah">
                    <i
                      className={
                        i === minggu.length - 1 ? "batang ini" : "batang"
                      }
                      style={{
                        height: `${Math.max(4, (m.nilai / puncak) * 100)}%`,
                        animationDelay: `${i * 0.06}s`,
                      }}
                    />
                  </div>
                  <span className="kk redup">{m.label}</span>
                </div>
              ))}
            </div>
            <p className="k redup">
              {koinBulanIni.length > 0
                ? t(
                    `${koinBulanIni.length} cicilan masuk bulan ini, ${formatRupiah(kembaliBulanIni)}.`,
                    `${koinBulanIni.length} payments in this month, ${formatRupiah(kembaliBulanIni)}.`,
                  )
                : t(
                    "Belum ada cicilan masuk bulan ini.",
                    "No payments have come in this month yet.",
                  )}
            </p>
          </div>
        </div>
        {children}
      </Layar>
    );
  }

  // "semua": the whole lender side on one page, with the first request open.
  const pertama = overview.open[0];
  return (
    <Layar peran="pendana" judul={judul} sub={sub} hias="awan">
      {rak}
      {atas}
      {identity}
      {pertama ? (
        <>
          {jelajah}
          <section
            aria-label={t(
              `Pengajuan ${pertama.businessName}`,
              `Application from ${pertama.businessName}`,
            )}
          >
            <RequestDetail
              key={pertama.id}
              loan={pertama}
              saldo={dayaUntuk(pertama)}
              pilihan={pilihanUntuk(pertama)}
              dariWallet={fundsFromWallet(pertama, dayaWallet !== null)}
              langkah={langkah}
              busy={busy}
              onFund={onFund}
              onTopUp={onTopUp}
              verified={verified}
            />
          </section>
        </>
      ) : null}
      {overview.lending.length > 0 ? daftarDidanai : null}
      {children}
    </Layar>
  );
}

const KATA_SUMBER: Record<SumberDana, Teks> = {
  saldo: { id: "Saldo Lokartha", en: "Lokartha balance" },
  idrx: { id: "IDRX di wallet", en: "IDRX in your wallet" },
  usdc: { id: "USDC di wallet", en: "USDC in your wallet" },
};

/** After a share went in: the shared success moment with a receipt. */
export function DanaBerhasil({
  usaha,
  jumlah,
  sumber = "saldo",
  txHash,
  onTutup,
}: {
  usaha: string;
  jumlah: number;
  sumber?: SumberDana;
  /** The wallet's or the swap's transaction; null for a saldo share. */
  txHash?: string | null;
  onTutup: () => void;
}) {
  const t = useT();
  const { bahasa } = useBahasa();
  return (
    <TransaksiBerhasil
      jumlah={jumlah}
      pesan={t(
        <>
          Terima kasih sudah mendanai{usaha ? ` ${usaha}` : ""}. Uangmu sudah
          masuk ke kumpulan dana.
        </>,
        <>
          Thanks for funding{usaha ? ` ${usaha}` : ""}. Your money is in the
          pool.
        </>,
      )}
      rincian={[
        [t("Jenis", "Type"), t("Mendanai usaha", "Funding a business")],
        ...(usaha ? ([[t("Usaha", "Business"), usaha]] as BarisBukti[]) : []),
        [t("Dari", "From"), KATA_SUMBER[sumber][bahasa]],
      ]}
      catatan={t(
        <>
          Begitu dana penuh, uang cair ke usaha, dan cicilan mulai kembali ke
          kamu. Kalau tidak penuh dalam {FUNDING_DAYS} hari, uangmu kembali
          otomatis.
        </>,
        <>
          Once it's full, the money goes to the business and payments start
          coming back to you. If it isn't full within {FUNDING_DAYS} days, your
          money comes back automatically.
        </>,
      )}
      tombol={t("Lihat rak saya", "See my shelf")}
      txHash={txHash ?? null}
      onTutup={onTutup}
    />
  );
}
