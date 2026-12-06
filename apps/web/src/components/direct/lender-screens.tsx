"use client";

import Link from "next/link";
import { type CSSProperties, type ReactNode, useEffect, useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
import { bacaCerita } from "@/lib/cerita-usaha";
import {
  contributionProblem,
  type DirectLoan,
  type DirectOverview,
  defaultContribution,
  expectedBack,
  fundsFromWallet,
  lenderRateBps,
  lendingTotals,
  MIN_CONTRIBUTION,
  publicRecordUrl,
  stillLent,
  tokenRecordUrl,
  tokenShort,
  type WalletClaimable,
} from "@/lib/direct";
import { FUNDING_DAYS } from "@/lib/landing";
import { formatBps, formatDay, formatHari, formatRupiah } from "@/lib/loan";

/** Where a funding amount comes from. The lender picks exactly one. */
export type SumberDana = "saldo" | "idrx" | "usdc";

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
  cashflow: { kata: "Kebutuhan usaha", chip: "c-l", map: "berkas" },
  invoice: { kata: "Tagihan pembeli", chip: "c-d", map: "berkas d" },
} as const;

const sisaHari = (iso: string | null): number | null =>
  iso === null
    ? null
    : Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / HARI));

const persenTerkumpul = (loan: DirectLoan): number =>
  loan.amount > 0
    ? Math.min(100, Math.round((loan.funded / loan.amount) * 100))
    : 0;

/** "8 minggu", or "45 hari" for an invoice, which is paid in one go. */
const lamaPinjaman = (loan: DirectLoan): string =>
  loan.invoice
    ? `${loan.tenorDays} hari`
    : `${Math.round(loan.tenorDays / 7)} minggu`;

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
  kata: string;
  chip: string;
  map: string;
} {
  const map = JENIS[loan.product].map;
  switch (loan.status) {
    case "active":
      return loan.daysLate > 0
        ? { kata: `Telat ${loan.daysLate} hari`, chip: "c-t", map }
        : { kata: "Berjalan", chip: "c-r", map };
    case "repaid":
      return { kata: "Lunas", chip: "c-r", map };
    case "defaulted":
      return { kata: "Macet", chip: "c-t", map };
    case "cancelled":
      return { kata: "Dibatalkan", chip: "", map: "berkas a" };
    default:
      return { kata: "Dikumpulkan", chip: "c-l", map: "berkas d" };
  }
}

/** Eight segments, one per installment, as the design draws progress. */
function Seg8({ loan, lebar }: { loan: DirectLoan; lebar?: number }) {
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
      aria-label={`${loan.installments.filter((row) => row.status === "paid").length} dari ${n} cicilan sudah kembali`}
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
  return (
    <div className="catatan-risiko">
      <span aria-hidden="true">
        <Ikon nama="awas" />
      </span>
      <span>
        Uangmu bisa berkurang. Tidak ada agunan dan belum ada dana cadangan.
        Kalau peminjam gagal bayar, kerugian dibagi sesuai porsi.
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
        Aku paham uangku bisa berkurang.
      </label>
      <div className="danai-aksi">
        <button
          type="button"
          className="button primary btn btn-lebar"
          disabled={locked || !agreed}
          onClick={onConfirm}
          aria-label={`Danai ${formatRupiah(amount)} untuk ${businessName}`}
        >
          {busy ? "Memproses…" : `Danai ${formatRupiah(amount)}`}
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
function pinjamanLain(loan: DirectLoan): string {
  const lain = loan.otherLoans;
  if (!lain || lain.running + lain.defaulted + lain.repaid === 0) {
    return "Belum ada";
  }
  const bagian: string[] = [];
  if (lain.running > 0) {
    bagian.push(
      `${lain.running} berjalan (${formatRupiah(lain.runningAmount)})`,
    );
  }
  if (lain.defaulted > 0) bagian.push(`${lain.defaulted} macet`);
  if (lain.repaid > 0) bagian.push(`${lain.repaid} lunas`);
  return bagian.join(", ");
}

/** One request opened (design Pendana-Detail). */
function RequestDetail({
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
  onFund: (id: string, amount: number, sumber?: SumberDana) => void;
  onTopUp: () => void;
  verified: boolean;
  identity?: ReactNode;
  /** The share goes straight from the lender's own wallet. */
  dariWallet?: boolean;
  /** What the wallet is doing now, while it funds. */
  langkah?: string | null;
}) {
  const [pilih, setPilih] = useState<SumberDana | null>(null);
  // Exactly one source funds a request; what it holds is all that can go in.
  const dipakai = pilihan.find((item) => item.id === pilih) ?? pilihan[0];
  const ada = dipakai ? dipakai.ada : saldo;
  const dariDompet = dipakai ? dipakai.id !== "saldo" : dariWallet;
  const asal = !dipakai
    ? dariWallet
      ? "isi wallet-mu"
      : "saldomu"
    : dipakai.id === "usdc"
      ? "USDC di wallet-mu"
      : dipakai.id === "idrx"
        ? "isi wallet-mu"
        : "saldomu";
  const [typed, setTyped] = useState<string | null>(null);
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
      ? `Melebihi ${asal} (${formatRupiah(ada)}).`
      : problem === "too_much"
        ? `Paling banyak ${formatRupiah(remaining)}, sisa yang perlu didanai.`
        : problem === "too_small"
          ? `Minimal ${formatRupiah(MIN_CONTRIBUTION)}.`
          : `Mulai ${formatRupiah(MIN_CONTRIBUTION)}, paling banyak ${formatRupiah(remaining)}. ${asal.charAt(0).toUpperCase()}${asal.slice(1)} ${formatRupiah(ada)}.`;

  const cerita = bacaCerita(loan.purpose);
  const ceritaFakta: Array<[string, string]> = [];
  if (cerita.jenis) ceritaFakta.push(["Jenis usaha", cerita.jenis]);
  if (cerita.lama) ceritaFakta.push(["Lama usaha", cerita.lama]);
  const fakta: Array<[string, string]> = loan.invoice
    ? [
        ["Faktur ke", loan.invoice.buyerName],
        ["Nilai faktur", formatRupiah(loan.invoice.amount)],
        ["Dibayar sekali", formatDay(loan.invoice.dueDate)],
        ["Pembeli pernah bayar", `${loan.invoice.buyerPayments}× ke usaha ini`],
      ]
    : [
        [
          "Uang masuk per bulan",
          loan.monthlyIncome !== null
            ? `± ${formatRupiah(loan.monthlyIncome)}`
            : "Belum dibaca",
        ],
        ["Data dibaca", loan.monthlyIncome !== null ? "6 bulan" : "–"],
        ["Untuk", cerita.rencana ?? loan.purpose],
        ...ceritaFakta,
        ["Pinjaman lain", pinjamanLain(loan)],
        ["Lama pinjaman", lamaPinjaman(loan)],
      ];

  return (
    <>
      <div className="melayang kartu p detail-kumpul">
        <div className="bag">
          <span className="k redup">Terkumpul</span>
          {sisa !== null ? (
            <span className="chip c-l">Sisa {sisa} hari</span>
          ) : null}
        </div>
        <p className="detail-angka">
          <span className="n">{formatRupiah(loan.funded)}</span>{" "}
          <span className="redup k">dari {formatRupiah(loan.amount)}</span>
        </p>
        <div className="prog detail-prog">
          <i style={{ width: `${persenTerkumpul(loan)}%` }} />
        </div>
        <p className="kk redup detail-catatan">
          Semua atau tidak sama sekali: kalau dalam {FUNDING_DAYS} hari belum
          penuh, uangmu kembali otomatis.
        </p>
      </div>

      <div className="bag">
        <h2>Fakta usaha</h2>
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
          <p className="kk redup">Tentang usaha</p>
          <p>{cerita.tentang}</p>
        </div>
      ) : null}
      <div className="kartu p fakta-bunga">
        <div className="bar">
          <span>Bunga untuk pendana</span>
          <span className="b">{formatBps(lenderRateBps(loan))} per tahun</span>
        </div>
        <div className="bar">
          <span>
            {loan.invoice
              ? `Kembali ke semua pendana, sekali bayar ${formatDay(loan.invoice.dueDate)}`
              : `Kembali ke semua pendana dalam ${lamaPinjaman(loan)}`}
          </span>
          <span className="b">{formatRupiah(loan.lenderDue)}</span>
        </div>
        <p className="kk redup">Sudah dipotong bagian platform.</p>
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
              Cek identitas dulu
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
            Isi saldo dulu
          </button>
        </div>
      ) : (
        <>
          <div className="kartu p">
            <label className="lbl" htmlFor={`porsi-${loan.id}`}>
              Berapa yang mau kamu danai?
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
                  aria-label="Geser porsi"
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
            {valid ? (
              <div className="hasil-kisi">
                <div className="hasil lancar">
                  <p className="kk b">Kalau lancar</p>
                  <p className="b">
                    ± {formatRupiah(expectedBack({ ...loan, myShare: amount }))}
                  </p>
                  <p className="kk redup">perkiraan, bukan jaminan</p>
                </div>
                <div className="hasil gagal">
                  <p className="kk b">Kalau gagal bayar</p>
                  <p className="b">bisa hilang s.d. {formatRupiah(amount)}</p>
                </div>
              </div>
            ) : null}
          </div>
          {pilihan.length >= 2 ? (
            <fieldset className="kelompok sumber-dana">
              <legend className="lbl">Mau pakai uang yang mana?</legend>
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
              <p className="bantu">Satu pendanaan memakai satu sumber saja.</p>
            </fieldset>
          ) : null}
          {dariDompet && dipakai?.id !== "usdc" ? (
            <p className="kk redup">
              Uangnya langsung dari wallet-mu: kamu akan diminta menyetujui di
              wallet, lalu mendanai. Butuh sedikit ETH untuk biaya jaringan.
            </p>
          ) : null}
          {dipakai?.id === "usdc" ? (
            <p className="kk redup">
              USDC di wallet-mu ditukar ke Rupiah dalam satu tanda tangan, lalu
              langsung dipakai mendanai. Butuh sedikit ETH untuk biaya jaringan.
            </p>
          ) : null}
          <FundConfirm
            key={loan.id}
            risiko={false}
            amount={amount}
            businessName={loan.businessName}
            busy={busy === `fund:${loan.id}`}
            locked={busy !== null || !valid}
            onConfirm={() => onFund(loan.id, amount, dipakai?.id)}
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

/** One request in the list (design Pendana-Jelajah). */
function KartuPengajuan({
  loan,
  onBuka,
}: {
  loan: DirectLoan;
  onBuka: () => void;
}) {
  const jenis = JENIS[loan.product];
  const sisa = sisaHari(loan.fundingEndsAt);
  const persen = persenTerkumpul(loan);
  return (
    <div className={jenis.map}>
      <button type="button" className="isi berkas-tombol" onClick={onBuka}>
        <span className={`chip ${jenis.chip}`}>{jenis.kata}</span>
        <b className="pengajuan-nama">{loan.businessName}</b>
        <span className="kk redup pengajuan-info">
          {loan.invoice
            ? `Faktur ke ${loan.invoice.buyerName}`
            : bacaCerita(loan.purpose).ringkas}
        </span>
        <span className="pengajuan-baris">
          <span className="n">{formatRupiah(loan.amount)}</span>
          <span className="k redup">{lamaPinjaman(loan)}</span>
        </span>
        <span className="prog">
          <i style={{ width: `${persen}%` }} />
        </span>
        <span className="kk pengajuan-baris kecil">
          <span>Terkumpul {persen}%</span>
          <span className="b">{sisa !== null ? `Sisa ${sisa} hari` : ""}</span>
        </span>
        <span className="k pengajuan-risiko">
          {loan.invoice
            ? `Pembayaran bergantung pada satu pembeli, ${loan.invoice.buyerName}.`
            : loan.monthlyIncome !== null
              ? `Uang masuk ± ${formatRupiah(loan.monthlyIncome)} per bulan, dibaca dari mutasi 6 bulan.`
              : "Data usaha belum dibaca."}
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
  judul: "Hak tagih atas faktur ini ada di wallet kamu",
  arti: "Bukti kepemilikan hakmu atas faktur ini. Siapa yang memegangnya menerima pembayarannya.",
  // The lender jargon check (left as it is) does not allow the word for it.
  label: (tokenId: string) => `Bukti #${tokenShort(tokenId)}`,
};

function HakTagihWallet({
  loan,
  klaim,
}: {
  loan: DirectLoan;
  klaim?: WalletClaimable | undefined;
}) {
  const bukti = klaim?.tokens ?? [];
  if (bukti.length === 0) return null;
  return (
    <div className="hak-tagih">
      <span className="kk">{KATA_HAK_TAGIH.judul}</span>
      <span className="kk redup">{KATA_HAK_TAGIH.arti}</span>
      <span className="bukti">
        {bukti.map((token) => {
          const url = tokenRecordUrl(loan, token.tokenId);
          const label = KATA_HAK_TAGIH.label(token.tokenId);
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
            {info.kata}
          </span>
        </span>
        <span className="k redup pengajuan-info">
          {loan.status === "open"
            ? `Porsimu ${formatRupiah(loan.myShare)}${sisa !== null ? ` · sisa ${sisa} hari` : ""}`
            : loan.status === "cancelled"
              ? dariWallet
                ? `Tidak terkumpul dalam ${FUNDING_DAYS} hari. Ambil kembali ${formatRupiah(loan.myWalletShare ?? 0)} ke wallet-mu.`
                : `Tidak terkumpul dalam ${FUNDING_DAYS} hari. ${formatRupiah(loan.myShare)} sudah kembali ke saldo.`
              : `Porsimu ${formatRupiah(loan.myShare)} dari ${formatRupiah(loan.amount)}`}
        </span>
        {dariWallet ? (
          <span className="kk redup">Kamu danai langsung dari wallet</span>
        ) : null}
        {loan.status === "open" ? (
          <span className="prog">
            <i style={{ width: `${persenTerkumpul(loan)}%` }} />
          </span>
        ) : loan.status === "cancelled" ? null : (
          <>
            <Seg8 loan={loan} />
            <span className="kk redup">
              {lunas} dari {loan.installments.length} cicilan sudah kembali ·{" "}
              {formatRupiah(loan.received)}
            </span>
            <span className="kk redup">
              Sudah kembali {formatRupiah(loan.received)} dari ±{" "}
              {formatRupiah(expectedBack(loan))} (sudah dipotong bagian
              platform)
              {loan.invoice && loan.status === "active"
                ? ` · dibayar sekaligus ${formatDay(loan.invoice.dueDate)} dari faktur ke ${loan.invoice.buyerName}`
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
              ? `Bisa diambil: ${formatRupiah(bisaAmbil)}`
              : (loan.walletTaken ?? 0) > 0
                ? `Sudah diambil ${formatRupiah(loan.walletTaken ?? 0)}`
                : "Belum ada yang bisa diambil"}
          </span>
          <button
            type="button"
            className="button btn"
            disabled={bisaAmbil <= 0 || busy !== null}
            aria-busy={busy === kunciAmbil}
            onClick={() => onAmbil(loan.id, jenisAmbil)}
          >
            {busy === kunciAmbil ? (langkah ?? "Memproses") : "Ambil ke wallet"}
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
          Tercatat publik · lihat catatan
        </a>
      ) : null}
    </div>
  );
}

/** A funded loan opened: what came back, per installment (design Pendana-Map). */
function PetaDanai({ loan }: { loan: DirectLoan }) {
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
              Cicilan {berikut.seq} telat {loan.daysLate} hari
            </p>
            <p className="k">
              Peminjam sudah diingatkan. Kamu tidak perlu melakukan apa pun.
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
            <p className="b">Pinjaman ini ditandai macet</p>
            <p className="k">
              Lewat 90 hari tanpa pembayaran. Sisa yang belum kembali{" "}
              {formatRupiah(belum)}.
            </p>
          </div>
        </div>
      ) : null}
      <div className="melayang kartu p peta-ringkas">
        <div>
          <p className="kk redup">Sudah kembali</p>
          <p className="n hijau">{formatRupiah(kembali)}</p>
        </div>
        <div>
          <p className="kk redup">Belum kembali</p>
          <p className="n">{formatRupiah(belum)}</p>
        </div>
        <div className="peta-seg">
          <Seg8 loan={loan} />
        </div>
      </div>
      <div className={JENIS[loan.product].map}>
        <div className="isi">
          <div className="bag">
            <h2>Uang kembali per cicilan</h2>
          </div>
          <div className="slot-daftar">
            {loan.installments.length === 0 ? (
              <p className="k redup">
                Jadwal muncul setelah dana terkumpul dan cair.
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
                      <b>{formatHari(row.dueDate)}</b>
                      <span>
                        {row.status === "paid"
                          ? "Sudah kembali"
                          : telat
                            ? "Telat"
                            : row.seq === berikut?.seq
                              ? "Berikutnya"
                              : ""}
                      </span>
                    </span>
                    <span className="v">
                      {row.status === "paid"
                        ? `+${formatRupiah(bagianCicilan(loan, row))}`
                        : telat
                          ? "Belum"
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
      const t = Date.parse(`${row.dueDate.slice(0, 10)}T00:00:00Z`);
      const m = minggu.find((x) => t >= x.mulai && t < x.akhir);
      if (m) m.nilai += bagianCicilan(loan, row);
    }
  }
  return minggu.map((m, i) => ({
    label:
      i === minggu.length - 1
        ? "Ini"
        : new Date(m.mulai).toLocaleDateString("id-ID", {
            day: "numeric",
            month: i === 0 ? "short" : undefined,
            timeZone: "UTC",
          }),
    nilai: m.nilai,
  }));
}

type Tampil = { jenis: "daftar" } | { jenis: "buka"; id: string };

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
  onFund: (id: string, amount: number, sumber?: SumberDana) => void;
  onTopUp: () => void;
  /** The lender's identity has been checked. */
  verified?: boolean;
  /** The identity check, shown before funding while it is not done. */
  identity?: ReactNode;
  children?: ReactNode;
  /**
   * "rak" is what they funded (design Pendana-Rak), "jelajah" the requests to
   * fund (Pendana-Jelajah); "semua" shows both on one page.
   */
  bagian?: "semua" | "rak" | "jelajah";
  /** The lender's first name, for the greeting. */
  nama?: string | null;
}) {
  const [tampil, setTampil] = useState<Tampil>({ jenis: "daftar" });
  const [cari, setCari] = useState("");
  const [saring, setSaring] = useState<"semua" | DirectLoan["product"]>(
    "semua",
  );
  const { back } = lendingTotals(overview.lending);
  const lent = stillLent(overview.lending);

  const dibuka =
    tampil.jenis === "buka"
      ? [...overview.open, ...overview.lending].find(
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
        label: "Saldo Lokartha",
        ket: "Uang yang sudah ada di Lokartha",
        ada: saldo,
      });
    }
    if ((sumber?.idrx ?? 0) > 0) {
      out.push({
        id: "idrx",
        label: "MockIDRX di wallet",
        ket: "Langsung dari wallet-mu",
        ada: sumber?.idrx ?? 0,
      });
    }
    if ((sumber?.usdc ?? 0) > 0) {
      out.push({
        id: "usdc",
        label: "USDC di wallet",
        ket: "Ditukar ke Rupiah saat mendanai",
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
        kanan={<span className="chip c-kaca">{keadaan(dibuka).kata}</span>}
      >
        <PetaDanai loan={dibuka} />
      </Layar>
    );
  }
  if (dibuka && overview.open.some((loan) => loan.id === dibuka.id)) {
    return (
      <Layar
        peran="pendana"
        judul={dibuka.businessName}
        sub={`${formatRupiah(dibuka.amount)} · ${lamaPinjaman(dibuka)}`}
        onKembali={tutup}
        hias="awan"
        kanan={
          <span className="chip c-kaca">{JENIS[dibuka.product].kata}</span>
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
      <div className="melayang inv plum rak-saldo">
        <img
          className="awan"
          src="/d/awan-pink.svg"
          alt=""
          style={{ width: 260, right: -90, bottom: -90, opacity: 0.35 }}
        />
        <p className="k rak-saldo-label">Total asetmu di Lokartha</p>
        <p className="n rak-saldo-angka">{formatRupiah(saldo + lent)}</p>
        <div className="rak-saldo-rinci">
          <span>
            Siap dipakai <b>{formatRupiah(saldo)}</b>
          </span>
          <span>
            Sedang didanai <b>{formatRupiah(lent)}</b>
          </span>
        </div>
        <div className="rak-saldo-tombol">
          <Link className="btn btn-krem" href="/saldo">
            <Ikon nama="tambah" /> Isi saldo
          </Link>
          <Link className="btn btn-kaca" href="/saldo">
            Tarik
          </Link>
        </div>
      </div>
      <div className="kartu p rak-koin">
        <KoinTumpuk jumlah={koinBulanIni.length} />
        <div className="rak-koin-teks">
          <p className="kk b hijau">Uang kembali bulan ini</p>
          <p className="n">{formatRupiah(kembaliBulanIni)}</p>
          <p className="kk redup">
            {koinBulanIni.length > 0
              ? "Satu koin = satu cicilan yang masuk ke saldomu."
              : "Belum ada cicilan masuk bulan ini."}
          </p>
          <Link className="btn btn-k btn-garis" href="/notifikasi">
            Lihat cicilan masuk
          </Link>
        </div>
      </div>
      <div className="kartu p rak-didanai">
        <div>
          <p className="kk redup b">Sedang didanai</p>
          <p className="n">{formatRupiah(lent)}</p>
        </div>
        <span className="chip c-u">{aktif.length} usaha</span>
      </div>
    </>
  );

  const daftarDidanai = (
    <>
      <div className="bag">
        <h2>Yang kamu danai</h2>
        <Link href="/lend/jelajah">Cari lagi</Link>
      </div>
      {overview.lending.length === 0 ? (
        <div className="kartu p kosong-kartu">
          <b>Belum ada usaha yang kamu danai</b>
          <p className="k redup">
            Mulai dari {formatRupiah(MIN_CONTRIBUTION)} di halaman Jelajah.
          </p>
        </div>
      ) : (
        overview.lending.map((loan) => (
          <KartuDidanai
            key={loan.id}
            loan={loan}
            onBuka={() => setTampil({ jenis: "buka", id: loan.id })}
            klaim={klaim[loan.id]}
            busy={busy}
            langkah={langkah}
            onAmbil={onAmbil}
          />
        ))
      )}
    </>
  );

  const kata = cari.trim().toLowerCase();
  const terbuka = overview.open.filter(
    (loan) =>
      (saring === "semua" || loan.product === saring) &&
      (kata === "" ||
        `${loan.businessName} ${loan.purpose} ${loan.invoice?.buyerName ?? ""}`
          .toLowerCase()
          .includes(kata)),
  );
  const urut = [...terbuka].sort(
    (a, b) =>
      (sisaHari(a.fundingEndsAt) ?? 99) - (sisaHari(b.fundingEndsAt) ?? 99),
  );
  const jelajah = (
    <>
      <div className="jelajah-saring">
        {(
          [
            ["semua", "Semua"],
            ["cashflow", "Kebutuhan usaha"],
            ["invoice", "Tagihan pembeli"],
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
          {urut.length} pengajuan terbuka
        </span>
        <span className="k b">Urut: sisa waktu</span>
      </div>
      {urut.length === 0 ? (
        <div className="kartu p kosong-kartu">
          <b>Belum ada pengajuan</b>
          <p className="k redup">
            Halaman ini memeriksa sendiri tiap beberapa detik.
          </p>
        </div>
      ) : (
        urut.map((loan) => (
          <KartuPengajuan
            key={loan.id}
            loan={loan}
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
        judul="Pengajuan"
        sub="Pilih usaha yang mau kamu danai."
        hias="kilau"
        atas={
          <label className="cari-langit">
            <Ikon nama="cari" />
            <input
              type="search"
              aria-label="Cari jenis usaha atau kota"
              placeholder="Cari jenis usaha atau kota"
              value={cari}
              onChange={(event) => setCari(event.target.value)}
            />
          </label>
        }
      >
        {identity}
        {jelajah}
        {children}
      </Layar>
    );
  }

  const judul = nama ? `Halo, ${nama}` : "Halo";
  const sub =
    aktif.length > 0
      ? `Uangmu sedang bekerja di ${aktif.length} usaha.`
      : `Mulai danai usaha dari ${formatRupiah(MIN_CONTRIBUTION)}.`;

  if (bagian === "rak") {
    const minggu = perMinggu(overview.lending);
    const puncak = Math.max(1, ...minggu.map((m) => m.nilai));
    return (
      <Layar
        peran="pendana"
        judul={judul}
        sub={sub}
        hias="awan"
        lebar
        atas={
          <div className="rak-meja-tombol">
            <Link className="btn btn-krem" href="/saldo">
              <Ikon nama="tambah" /> Isi saldo
            </Link>
            <Link className="btn btn-putih" href="/lend/jelajah">
              Cari pengajuan
            </Link>
          </div>
        }
      >
        <div className="rak-hp">
          {rak}
          {atas}
          {identity}
          {daftarDidanai}
        </div>
        <div className="rak-meja">
          <div className="rak-meja-angka">
            <div className="inv plum">
              <p className="k">Saldo tersedia</p>
              <p className="n">{formatRupiah(saldo)}</p>
            </div>
            <div className="kartu p">
              <p className="k redup">Sedang didanai</p>
              <p className="n">{formatRupiah(lent)}</p>
            </div>
            <div className="kartu p">
              <p className="k redup">Sudah kembali</p>
              <p className="n hijau">{formatRupiah(back)}</p>
            </div>
            <div className="kartu p">
              <p className="k redup">Telat</p>
              <p className="n">{telat}</p>
              <p className="kk redup">
                {telat === 0
                  ? "Belum ada pinjaman telat"
                  : "Peminjam sudah diingatkan"}
              </p>
            </div>
          </div>
          {identity}
          <div className="rak-meja-bawah">
            <div className="kartu rak-tabel">
              <div className="bag">
                <h2>Yang kamu danai</h2>
                <Link href="/lend/jelajah">Cari lagi</Link>
              </div>
              {overview.lending.length === 0 ? (
                <p className="k redup">
                  Belum ada usaha yang kamu danai. Mulai dari{" "}
                  {formatRupiah(MIN_CONTRIBUTION)}.
                </p>
              ) : (
                <table>
                  <thead>
                    <tr className="kk redup">
                      <th scope="col">Usaha</th>
                      <th scope="col">Porsimu</th>
                      <th scope="col">Cicilan</th>
                      <th scope="col">Kembali</th>
                      <th scope="col">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {overview.lending.map((loan) => {
                      const info = keadaan(loan);
                      return (
                        <tr key={loan.id}>
                          <td>
                            <button
                              type="button"
                              className="rak-tabel-usaha"
                              onClick={() =>
                                setTampil({ jenis: "buka", id: loan.id })
                              }
                            >
                              <span
                                className={
                                  loan.product === "invoice" ? "ico d" : "ico l"
                                }
                                aria-hidden="true"
                              >
                                {loan.businessName.charAt(0)}
                              </span>
                              <span>
                                <b>{loan.businessName}</b>
                                <span className="kk redup">
                                  {JENIS[loan.product].kata}
                                </span>
                              </span>
                            </button>
                          </td>
                          <td className="b">{formatRupiah(loan.myShare)}</td>
                          <td>
                            <Seg8 loan={loan} lebar={90} />
                          </td>
                          <td className="b hijau">
                            {loan.received > 0
                              ? formatRupiah(loan.received)
                              : "–"}
                          </td>
                          <td>
                            <span className={`chip ${info.chip}`}>
                              {info.kata}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
            <div className="kartu rak-grafik">
              <div className="bag">
                <h2>Uang kembali per minggu</h2>
                <span className="chip c-u">6 minggu</span>
              </div>
              <div
                className="grafik"
                role="img"
                aria-label={`Uang kembali enam minggu terakhir: ${minggu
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
              <div className="rak-grafik-koin">
                <div className="koin-kecil">
                  <KoinTumpuk jumlah={Math.min(5, koinBulanIni.length)} />
                </div>
                <p className="k redup">
                  {koinBulanIni.length > 0
                    ? `${koinBulanIni.length} cicilan masuk bulan ini, ${formatRupiah(kembaliBulanIni)}.`
                    : "Belum ada cicilan masuk bulan ini."}
                </p>
              </div>
            </div>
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
          <section aria-label={`Pengajuan ${pertama.businessName}`}>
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

const PERCIK = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9];

/** Shown right after a share went in: a check mark, a thank-you and what happens next. */
export function DanaBerhasil({
  usaha,
  jumlah,
  onTutup,
}: {
  usaha: string;
  jumlah: number;
  onTutup: () => void;
}) {
  return (
    <div
      className="berhasil-latar"
      role="dialog"
      aria-modal="true"
      aria-labelledby="berhasil-judul"
    >
      <div className="berhasil-kartu">
        <svg
          className="berhasil-centang"
          viewBox="0 0 52 52"
          aria-hidden="true"
          focusable="false"
        >
          <circle className="lingkar" cx="26" cy="26" r="24" />
          <path className="tanda" d="M14 27l8 8 16-17" />
        </svg>
        <div className="berhasil-percik" aria-hidden="true">
          {PERCIK.map((i) => (
            <i key={`percik-${i}`} style={{ "--i": i } as CSSProperties} />
          ))}
        </div>
        <h2 id="berhasil-judul">Transaksi berhasil</h2>
        <p className="berhasil-angka">{formatRupiah(jumlah)}</p>
        <p>
          Terima kasih sudah mendanai{usaha ? ` ${usaha}` : ""}. Uangmu sudah
          masuk ke kumpulan dana.
        </p>
        <p className="kk redup">
          Begitu dana penuh, uang cair ke usaha, dan cicilan mulai kembali ke
          kamu. Kalau tidak penuh dalam {FUNDING_DAYS} hari, uangmu kembali
          otomatis.
        </p>
        <button
          type="button"
          className="button primary btn btn-lebar"
          onClick={onTutup}
        >
          Lihat rak saya
        </button>
      </div>
    </div>
  );
}
