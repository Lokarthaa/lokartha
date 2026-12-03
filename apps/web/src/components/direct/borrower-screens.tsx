"use client";

import {
  buildSchedule,
  PAYOUT_DESTINATION_CODES,
  PAYOUT_DESTINATIONS,
} from "@lokartha/shared";
import { useEffect, useState } from "react";
import { nextInstallment } from "@/lib/borrower";
import {
  AMOUNT,
  type DirectLoan,
  directQuote,
  INVOICE_CLOSES_DAYS,
  RATES,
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
import { AngkaUtama } from "../ui/angka-utama";
import { BannerTelat } from "../ui/banner-telat";
import { Dekor } from "../ui/dekor";
import { JadwalSekat } from "../ui/jadwal";
import { Kertas } from "../ui/kertas";
import { MapSekat, skemaOf } from "../ui/map";
import { RupiahInput } from "../ui/rupiah-input";
import { HitungMundur, Sekat, SekatIsian } from "../ui/sekat";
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
    <section className="task">
      <h1>Cek identitas</h1>
      <dl className="facts">
        <dt>Yang diminta</dt>
        <dd>KTP dan foto wajah.</dd>
        <dt>Kenapa</dt>
        <dd>
          {side === "lender"
            ? "Supaya semua orang di Lokartha terbukti nyata, sebelum kamu bisa mendanai."
            : "Supaya pendana tahu peminjam itu nyata, sebelum pengajuanmu diproses."}
        </dd>
        <dt>Yang menyimpan</dt>
        <dd>
          Penyedia cek identitas, bukan Lokartha. Hanya nama dan nomor KTP yang
          kami pakai untuk mencocokkan rekening.
        </dd>
      </dl>
      {status === "failed" ? (
        <p className="notice error" role="alert">
          Pengecekan belum berhasil. Coba lagi atau periksa cahaya saat memotret
          KTP.
        </p>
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
      <details className="fold">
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
    <section className="task">
      <h1>Hubungkan rekening usahamu</h1>
      <p className="muted">
        Kami membaca mutasi untuk menghitung berapa yang bisa kamu pinjam. Pilih
        rekening tempat uang usahamu masuk.
      </p>
      <dl className="facts">
        <dt>Yang kami baca</dt>
        <dd>Mutasi 6 bulan terakhir dan penjualan QRIS.</dd>
        <dt>Yang tidak</dt>
        <dd>
          Kata sandi bank, saldo untuk dipindahkan, dan data pribadi di luar
          usaha.
        </dd>
      </dl>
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
      <ul className="bank-list">
        {BANK_NAMES.map((bank) => (
          <li key={bank}>
            {demo ? (
              <button
                type="button"
                className="button block"
                disabled={locked}
                onClick={() => onSimulate(bank)}
              >
                <strong>{bank}</strong>
                <span className="tag">Simulasi</span>
              </button>
            ) : (
              <span className="bank-off">
                <strong>{bank}</strong>
                <span className="muted">Belum tersedia</span>
              </span>
            )}
          </li>
        ))}
      </ul>
      {demo ? (
        <p className="muted small">
          Pilihan bertanda simulasi membuka bank tiruan: kamu masuk di situs
          bank itu, mengatur datanya, lalu mengizinkan Lokartha membacanya.
        </p>
      ) : null}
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
  return (
    <section className="task" aria-live="polite" aria-busy="true">
      <h1>{invoice ? "Memeriksa faktur" : "Membaca mutasi"}</h1>
      <p className="muted">
        {invoice
          ? "Kami membaca faktur, mengecek pembayaran dari pembeli dan riwayat pinjamanmu, lalu menentukan jumlah cair dan biaya pinjam."
          : "Kami membaca mutasi 6 bulan terakhir, menghitung pemasukan dan pengeluaran, mengecek riwayat pinjaman, lalu menentukan biaya pinjam."}{" "}
        Halaman ini berubah sendiri begitu selesai.
      </p>
      <div className="skeleton skeleton-line" />
      <div className="skeleton skeleton-line" />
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
  return (
    <section className="task">
      <h1>Minta konfirmasi pembeli</h1>
      <p className="muted">
        Kirim tautan ini ke {loan.invoice?.buyerName ?? "pembeli"}. Pengajuanmu
        dilihat pendana setelah mereka membenarkan fakturnya.
      </p>
      <p className="estimate address">{link || "Menyiapkan tautan…"}</p>
      <button
        type="button"
        className="button primary block"
        disabled={!link}
        onClick={onCopy}
      >
        Salin tautan
      </button>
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
      <h1>Pendanaan belum terpenuhi</h1>
      <p className="muted">
        Pengajuan {formatRupiah(loan.amount)} tidak terkumpul penuh dalam{" "}
        {FUNDING_DAYS} hari, jadi ditutup. Uang pendana sudah dikembalikan dan
        kamu tidak kena biaya apa pun.
      </p>
      <button type="button" className="button primary block" onClick={onNew}>
        Ajukan lagi
      </button>
    </section>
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
  // The dates are fixed when the money is paid out, so the map shows the order
  // and the amounts, computed with the system's own schedule.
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
      <h1>Tawaran untuk usahamu</h1>
      <p className="muted">
        Pengajuanmu lolos. Cek tawarannya;{" "}
        {loan.invoice
          ? "setelah kamu setuju, pembeli diminta membenarkan fakturnya."
          : "pendana baru melihatnya setelah kamu setuju."}
      </p>
      {loan.invoice ? (
        <AngkaUtama
          label="Uang yang kamu terima"
          angka={formatRupiah(loan.amount)}
        />
      ) : (
        <AngkaUtama
          label={`Cicilan tiap minggu, ${weeks} minggu`}
          angka={formatRupiah(weekly)}
          catatan={`Total ${formatRupiah(loan.totalDue)}`}
        />
      )}
      {offerRows.length > 0 ? (
        <MapSekat
          skema={skemaOf(loan.product)}
          nama={loan.businessName}
          buka
          rata
        >
          <ol className="sekat-list">
            {offerRows.map((row, index) => (
              <Sekat
                key={row.seq}
                urut={index}
                tanggal={`Cicilan ${row.seq}`}
                jumlah={row.amount}
                status="due"
              />
            ))}
          </ol>
        </MapSekat>
      ) : null}
      {offerRows.length > 0 ? (
        <p className="muted small">
          Tanggal pasti ditentukan saat dana cair, tiap 7 hari sesudahnya.
        </p>
      ) : null}
      <Kertas className="nota" catatan>
        {loan.invoice ? (
          <InvoiceFacts loan={loan} receipt />
        ) : (
          <dl className="facts">
            <dt>Pemasukan rata-rata</dt>
            <dd>
              {loan.monthlyIncome !== null
                ? `${formatRupiah(loan.monthlyIncome)} per bulan`
                : "—"}
              <span className="muted small">
                {" "}
                Transfer antar rekeningmu sendiri tidak dihitung.
              </span>
            </dd>
            <dt>Kamu terima</dt>
            <dd>
              <strong>{formatRupiah(loan.amount)}</strong>
            </dd>
            <dt>Cicilan</dt>
            <dd>
              ± {formatRupiah(weekly)} per minggu, {weeks} minggu
            </dd>
            <dt>Biaya pinjam</dt>
            <dd>{formatRupiah(loan.totalDue - loan.amount)}</dd>
            <dt className="total">Total kamu kembalikan</dt>
            <dd className="total">{formatRupiah(loan.totalDue)}</dd>
          </dl>
        )}
      </Kertas>
      {loan.amount < loan.requested ? (
        <p className="muted small">
          Kamu mengajukan {formatRupiah(loan.requested)}. Jumlahnya disesuaikan
          dengan pemasukan usahamu.
        </p>
      ) : null}
      {loan.invoice ? null : (
        <SimulatorTelat
          amount={loan.amount}
          weeks={weeks}
          {...(simGrade ? { grade: simGrade } : {})}
        />
      )}
      <div className="notice serius">
        <p>
          Telat bayar kena denda {formatBps(LATE_FEE.perDayBps)} per hari dari
          jumlah yang telat, paling banyak {percent(LATE_FEE.capBps)} dari
          pinjaman.
        </p>
        <p>
          Pengajuan berikutnya ditunda sampai lunas. Lewat {DEFAULT_DAYS} hari,
          pinjaman ditandai macet.
        </p>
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
      <Dekor name="keranjang" size={72} className="dekor-ilustrasi" />
      <h1>Belum ada pinjaman</h1>
      <p className="muted">
        Keranjangmu masih kosong. Cek berapa yang bisa kamu pinjam. Syaratnya:
        usahamu sudah menerima pembayaran QRIS minimal {QRIS_MONTHS} bulan.
      </p>
      <div className="choices">
        <MapSekat skema="langit" nama="Kebutuhan usaha">
          <p>
            Uang tunai untuk tambah stok atau biaya usaha,{" "}
            {formatRupiah(AMOUNT.min)} sampai {formatRupiah(AMOUNT.max)}.
            Dicicil tiap minggu selama {WEEKS.min}–{WEEKS.max} minggu.
          </p>
          <button
            type="button"
            className="button primary block"
            onClick={onLoan}
          >
            Ajukan pinjaman
          </button>
        </MapSekat>
        <MapSekat skema="daisy" nama="Tagihan pembeli">
          <p>
            Pembeli belum bayar fakturmu? Cairkan 70% dulu, Rp25 juta sampai
            Rp150 juta. Bayar sekaligus saat faktur jatuh tempo.
          </p>
          <button
            type="button"
            className="button block"
            disabled={!onInvoice}
            onClick={onInvoice}
          >
            {onInvoice ? "Cairkan tagihan" : "Belum tersedia"}
          </button>
        </MapSekat>
      </div>
    </section>
  );
}

/** Loans that are over, kept on the shelf as closed maps. Only what the API returned. */
export function RakSelesai({ loans }: { loans: DirectLoan[] }) {
  const done = loans.filter((loan) => loan.status === "repaid");
  if (done.length === 0) return null;
  return (
    <section className="task" aria-labelledby="selesai">
      <h2 id="selesai">Selesai</h2>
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
      <h1>Cairkan tagihan</h1>
      <p className="muted">
        Untuk faktur yang belum dibayar pembeli dan jatuh tempo 30 sampai 180
        hari lagi.
      </p>
      <ul className="promise">
        <li>Cair 70% dari nilai faktur, paling banyak Rp150 juta.</li>
        <li>Bayar sekaligus saat jatuh tempo, boleh lebih cepat.</li>
        <li>Biaya pinjam 9–10,5% per tahun, sesuai hasil cek usahamu.</li>
      </ul>
      <form
        className="form"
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
    <dl className="facts">
      <dt>Cair</dt>
      <dd>
        <strong>{formatRupiah(loan.amount)}</strong>
      </dd>
      <dt>Faktur</dt>
      <dd>
        {formatRupiah(invoice.amount)} ke {invoice.buyerName}
      </dd>
      <dt>Biaya pinjam</dt>
      <dd>{formatRupiah(loan.totalDue - loan.amount)}</dd>
      <dt>{receipt ? "Sekali bayar, jatuh tempo" : "Sekali bayar"}</dt>
      <dd>
        {receipt ? "" : `${formatRupiah(loan.totalDue)} pada `}
        {formatDay(invoice.dueDate)}
      </dd>
      {receipt ? (
        <>
          <dt className="total">Total kamu kembalikan</dt>
          <dd className="total">{formatRupiah(loan.totalDue)}</dd>
        </>
      ) : null}
    </dl>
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
  const best = directQuote(
    Math.min(Math.max(amount, AMOUNT.min), AMOUNT.max),
    weeks,
    RATES.best,
  );

  return (
    <section className="task">
      <h1>Ajukan pinjaman</h1>
      <p className="muted">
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
            tenorDays: best.tenorDays,
          });
        }}
      >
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
        <label>
          Dicicil berapa minggu?
          <strong className="slider-value">{weeks} minggu</strong>
          <input
            type="range"
            min={WEEKS.min}
            max={WEEKS.max}
            value={weeks}
            onChange={(e) => setWeeks(Number(e.target.value))}
          />
        </label>

        {amountOk ? (
          <>
            <MapSekat
              skema="langit"
              nama={`Pinjaman ${formatRupiah(amount)}`}
              buka
              rata
            >
              <JadwalSekat
                installments={heroQuote(amount, weeks, todayIso())?.rows ?? []}
                today={todayIso()}
              />
            </MapSekat>
            <SimulatorTelat amount={amount} weeks={weeks} />
          </>
        ) : null}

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
 * Step 3: the borrower proves money comes in, from their bank account. The
 * page opens the bank's own check; when it is not set up yet, say so honestly.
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
    <section className="task">
      <h1>{invoice ? "Cek faktur dan pemasukan" : "Cek pemasukan usaha"}</h1>
      <p className="muted">
        {invoice
          ? "Kami cek fakturmu di e-Faktur, mutasi rekening bank dan penjualan QRIS 6 bulan terakhir, serta riwayat pinjamanmu. Hasilnya menentukan biaya pinjam dan jumlah yang bisa cair."
          : "Kami cek mutasi rekening bank dan penjualan QRIS 6 bulan terakhir serta riwayat pinjamanmu, lalu langsung menilai kelayakanmu. Hasilnya menentukan biaya pinjam dan pinjaman maksimal."}
      </p>
      <ul className="promise">
        <li>Kata sandi bankmu tidak kami lihat atau simpan.</li>
        <li>
          {invoice
            ? "Pendana melihat ringkasan penilaian usahamu, nama pembeli, jumlah dan tanggal faktur."
            : "Pendana hanya melihat ringkasan penilaian dan rata-rata pemasukanmu."}
        </li>
      </ul>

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
        <h1>Pendanaan sudah ditutup</h1>
        <p className="muted">
          Fakturnya hampir jatuh tempo, jadi tidak bisa didanai lagi. Batalkan
          pengajuan; uang pendana yang sempat masuk dikembalikan.
        </p>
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
  return (
    <section className="task">
      <Stamp>Dikumpulkan</Stamp>
      <h1>Menunggu pendana</h1>
      <p className="muted">
        Pengajuanmu sudah dilihat para pendana. Bisa didanai beberapa orang
        sekaligus; halaman ini berubah sendiri begitu penuh.
      </p>
      <MapSekat skema={skemaOf(loan.product)} nama={loan.businessName} buka>
        {loan.invoice ? (
          <InvoiceFacts loan={loan} />
        ) : (
          <dl className="facts">
            <dt>Pinjaman</dt>
            <dd>
              <strong>{formatRupiah(loan.amount)}</strong>
            </dd>
            <dt>Biaya pinjam</dt>
            <dd>{formatRupiah(loan.totalDue - loan.amount)}</dd>
            <dt>Cicilan</dt>
            <dd>
              ± {formatRupiah(weekly)} per minggu, {weeks} minggu
            </dd>
            {loan.monthlyIncome !== null ? (
              <>
                <dt>Pemasukan</dt>
                <dd>± {formatRupiah(loan.monthlyIncome)} per bulan</dd>
              </>
            ) : null}
          </dl>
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
        <SekatIsian persen={share} />
        <p className="muted small">
          Terkumpul {formatRupiah(loan.funded)} dari {formatRupiah(loan.amount)}
          .
        </p>
        {loan.fundingEndsAt ? (
          <HitungMundur sisaHari={daysUntil(loan.fundingEndsAt)} />
        ) : null}
      </MapSekat>
      {loan.fundingEndsAt ? (
        <p className="muted small">
          Ditutup {formatDay(loan.fundingEndsAt)}. Kalau dalam {FUNDING_DAYS}{" "}
          hari belum penuh, pengajuan dibatalkan dan dana pendana dikembalikan.
          Kamu tidak kena biaya.
        </p>
      ) : null}
      <div className="upnext">
        <h2>Berikutnya</h2>
        <ul className="rows">
          <li>
            <span>Begitu penuh, uang langsung cair ke saldo kamu</span>
          </li>
          <li>
            <span>
              {loan.invoice
                ? `Bayar sekaligus ${formatRupiah(loan.totalDue)} pada ${formatDay(loan.invoice.dueDate)}`
                : `Cicilan pertama ± ${formatRupiah(weekly)}, 7 hari setelah cair`}
            </span>
          </li>
        </ul>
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
      className="form pay"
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

/**
 * What is due now, the way to pay it, and the schedule as a map. Used by the
 * loan on the shelf, and by a late or marked-as-failed one.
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
  const next = nextInstallment(loan.installments);
  const today = todayIso();
  const late = next !== null && next.dueDate < today;
  const invoice = loan.invoice;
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
        <AngkaUtama
          label={`${late ? "Seharusnya dibayar" : "Jatuh tempo"} ${formatHari(next.dueDate)}`}
          angka={formatRupiah(suggested)}
          catatan={
            loan.lateFee > 0
              ? `Termasuk denda ${formatRupiah(loan.lateFee)}`
              : undefined
          }
        />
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
      <MapSekat
        skema={skemaOf(loan.product)}
        nama={loan.businessName}
        buka
        rata
      >
        <JadwalSekat
          installments={loan.installments}
          today={today}
          sekali={loan.invoice !== null}
        />
      </MapSekat>
    </>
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
        <BannerTelat
          judul={
            loan.daysLate > 0
              ? `Telat ${loan.daysLate} hari`
              : loan.invoice
                ? "Pembayaran belum masuk"
                : "Cicilan belum masuk"
          }
        >
          Denda sampai hari ini {formatRupiah(loan.lateFee)}. Pengajuan baru
          ditunda sampai lunas. Denda bertambah tiap hari sampai{" "}
          {percent(LATE_FEE.capBps)} dari pinjaman. Lewat {DEFAULT_DAYS} hari,
          pinjaman ditandai macet dan pendana diberi tahu.
        </BannerTelat>
      ) : null}
      {justPaidOut ? <Stamp>Berjalan</Stamp> : null}
      <h1>
        {loan.invoice
          ? late
            ? "Pembayaran terlambat"
            : "Bayar sekaligus"
          : late
            ? "Cicilan terlambat"
            : "Cicilan berikutnya"}
      </h1>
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
      <BannerTelat
        judul={`${loan.invoice ? "Pembayaran" : "Cicilan"} sudah lewat ${loan.daysLate} hari`}
      >
        Pinjaman ini ditandai macet, dan pengajuan baru belum bisa diterima
        sampai sisa pinjaman dilunasi.
      </BannerTelat>
      <Stamp tone="bad">Macet</Stamp>
      <h1>Pembayaran terlambat</h1>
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

export function RepaidCard({
  loan,
  onNew,
}: {
  loan: DirectLoan;
  onNew: () => void;
}) {
  return (
    <section className="task">
      <Stamp tone="done">Lunas</Stamp>
      <h1>Pinjaman lunas</h1>
      <p className="muted">
        Kamu sudah mengembalikan {formatRupiah(loan.totalDue)} untuk pinjaman{" "}
        {formatRupiah(loan.amount)}.
      </p>
      <button type="button" className="button primary block" onClick={onNew}>
        Lihat rak
      </button>
      {loan.installments.length > 0 ? (
        <MapSekat skema={skemaOf(loan.product)} nama={loan.businessName} rata>
          <JadwalSekat
            installments={loan.installments}
            today={todayIso()}
            sekali={loan.invoice !== null}
          />
        </MapSekat>
      ) : null}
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
      <h1>Belum bisa disetujui</h1>
      <p className="muted">
        {(loan.product === "invoice" && loan.rejectReason
          ? INVOICE_REFUSAL[loan.rejectReason]
          : undefined) ?? REFUSAL[loan.rejectReason ?? "GRADE_D"]}
      </p>
      <p className="muted">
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
