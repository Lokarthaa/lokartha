"use client";

import {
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
  WEEKS,
} from "@/lib/direct";
import { formatBps, formatDay, formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import { TOPUP, type WalletView } from "@/lib/wallet";
import type { Run } from "../borrower/run";
import { MethodSelect } from "./method-select";
import {
  type CreatedPayment,
  PayCode,
  type PaymentCode,
  paymentCode,
} from "./pay-code";

const QRIS_MAX = TOPUP.max;

/** Everyday words for each grade (PRD §4.2). */
export const GRADE_WORD = {
  A: "Sangat baik",
  B: "Baik",
  C: "Cukup",
  D: "Belum memenuhi",
} as const;

/** The grade as a badge with its word, for both sides. */
export function GradeBadge({ grade }: { grade: keyof typeof GRADE_WORD }) {
  return (
    <span className="grade-line">
      <span className={`grade grade-${grade}`}>{grade}</span>
      {GRADE_WORD[grade]}
    </span>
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
      <h1>Verifikasi KTP</h1>
      <p className="muted">
        Kami perlu memastikan nama dan KTP kamu sebelum{" "}
        {side === "lender" ? "kamu bisa mendanai" : "pengajuan bisa diproses"}.
        Foto KTP dan swafoto dicek lewat layanan resmi, lalu hasilnya disimpan
        terenkripsi.
      </p>
      <ul className="promise">
        <li>Kata sandi dan foto KTP tidak disimpan di sini.</li>
        <li>
          Hanya nama dan nomor KTP yang dipakai untuk mencocokkan rekening.
        </li>
      </ul>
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
        {busy === "identity" ? "Membuka…" : "Cek KTP sekarang"}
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
      <p className="muted small">
        Setelah KTP terverifikasi, kamu bisa{" "}
        {side === "lender" ? "mendanai" : "mengajukan pinjaman"}.
      </p>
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
      <h1>Pilih bank</h1>
      <p className="muted">
        Pilih rekening tempat uang usahamu masuk. Kata sandinya tidak pernah
        masuk ke Lokartha.
      </p>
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

const INVOICE_STEPS = [
  "Membaca faktur",
  "Mengecek pembayaran dari pembeli",
  "Mengecek riwayat pinjaman",
  "Menentukan jumlah cair dan bunga",
] as const;

const SCORING_STEPS = [
  "Membaca mutasi 6 bulan terakhir",
  "Menghitung pemasukan dan pengeluaran",
  "Mengecek riwayat pinjaman",
  "Menilai kelayakan dan menentukan bunga",
] as const;

export function ScoringCard({ invoice = false }: { invoice?: boolean }) {
  const steps = invoice ? INVOICE_STEPS : SCORING_STEPS;
  const [step, setStep] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(
      // Both lists have the same number of steps.
      () => setStep((value) => Math.min(value + 1, SCORING_STEPS.length - 1)),
      900,
    );
    return () => window.clearInterval(timer);
  }, []);
  return (
    <section className="task" aria-live="polite">
      <h1>{invoice ? "Memeriksa faktur" : "Membaca mutasi"}</h1>
      <p className="muted">
        Sebentar, kami baca datanya dan hitung kelayakan usahamu.
      </p>
      <ol className="scoring">
        {steps.map((label, index) => (
          <li
            key={label}
            className={
              index < step ? "done" : index === step ? "now" : undefined
            }
          >
            {label}
          </li>
        ))}
      </ol>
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
      <h1>Pendanaan belum terpenuhi</h1>
      <p className="muted">
        Pengajuan {formatRupiah(loan.amount)} tidak terkumpul penuh dalam 7
        hari, jadi ditutup. Uang pendana sudah dikembalikan dan kamu tidak kena
        biaya apa pun.
      </p>
      <button type="button" className="button primary block" onClick={onNew}>
        Ajukan lagi
      </button>
    </section>
  );
}

/** The score and the terms it allows; nothing is listed until agreed. */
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
  return (
    <section className="task">
      <h1>Hasil penilaian</h1>
      <p className="muted">
        Pengajuanmu lolos. Cek tawarannya;{" "}
        {loan.invoice
          ? "setelah kamu setuju, pembeli diminta membenarkan fakturnya."
          : "pendana baru melihatnya setelah kamu setuju."}
      </p>
      {loan.grade ? <GradeBadge grade={loan.grade} /> : null}
      {loan.invoice ? (
        <InvoiceFacts loan={loan} />
      ) : (
        <dl className="facts">
          <dt>Skor</dt>
          <dd>
            <strong>{loan.score ?? "—"}</strong> dari 100
          </dd>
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
          <dt>Bunga</dt>
          <dd>{formatBps(loan.aprBps)} per tahun</dd>
          <dt>Cicilan</dt>
          <dd>
            ± {formatRupiah(Math.round(loan.totalDue / weeks))} per minggu,{" "}
            {weeks} minggu
          </dd>
          <dt>Total dibayar</dt>
          <dd>{formatRupiah(loan.totalDue)}</dd>
          <dt>Kemampuan bayar</dt>
          <dd>
            {loan.dscr !== null ? `${loan.dscr.toFixed(1)}× cicilan` : "—"}
          </dd>
        </dl>
      )}
      {loan.amount < loan.requested ? (
        <p className="muted small">
          Kamu mengajukan {formatRupiah(loan.requested)}. Jumlahnya disesuaikan
          dengan pemasukan usahamu.
        </p>
      ) : null}
      <p className="notice">
        Telat bayar kena denda 0,1% per hari dari jumlah yang telat, paling
        banyak 5% dari pinjaman. Lewat 90 hari tercatat gagal bayar.
      </p>
      <label className="agree">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        <span>Saya setuju dengan jumlah, bunga, jadwal, dan dendanya.</span>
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
            : "Setuju, cari pendana"}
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
      <h1>Mau dana untuk apa?</h1>
      <p className="muted">
        Syaratnya: usahamu sudah menerima pembayaran QRIS minimal 6 bulan.
      </p>
      <div className="choices">
        <article className="choice">
          <h2>Pinjaman</h2>
          <p className="muted">
            Uang tunai untuk tambah stok atau biaya usaha, Rp2 juta sampai Rp25
            juta. Dicicil tiap minggu selama 2–12 minggu.
          </p>
          <button
            type="button"
            className="button primary block"
            onClick={onLoan}
          >
            Ajukan pinjaman
          </button>
        </article>
        <article className="choice">
          <h2>Tagihan</h2>
          <p className="muted">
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
        </article>
      </div>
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
        <li>Bunga 9–10,5% per tahun sesuai penilaian.</li>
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

/** What an invoice request is worth, for the result and the waiting screen. */
function InvoiceFacts({ loan }: { loan: DirectLoan }) {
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
      <dt>Bunga</dt>
      <dd>{formatBps(loan.aprBps)} per tahun</dd>
      <dt>Sekali bayar</dt>
      <dd>
        {formatRupiah(loan.totalDue)} pada {formatDay(invoice.dueDate)}
      </dd>
      {loan.score !== null ? (
        <>
          <dt>Skor</dt>
          <dd>{loan.score} dari 100</dd>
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
  const [amount, setAmount] = useState(5_000_000);
  const [weeks, setWeeks] = useState(4);
  const best = directQuote(amount, weeks, RATES.best);
  const worst = directQuote(amount, weeks, RATES.worst);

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
          onSubmit({
            businessName: businessName.trim(),
            purpose: purpose.trim(),
            amount,
            tenorDays: best.tenorDays,
          });
        }}
      >
        <label>
          Mau pinjam berapa?
          <strong className="slider-value">{formatRupiah(amount)}</strong>
          <input
            type="range"
            min={AMOUNT.min}
            max={AMOUNT.max}
            step={AMOUNT.step}
            value={amount}
            onChange={(e) => setAmount(Number(e.target.value))}
          />
          <span className="muted">
            {formatRupiah(AMOUNT.min)} sampai {formatRupiah(AMOUNT.max)}
          </span>
        </label>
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

        <div className="estimate">
          <span className="muted">Perkiraan cicilan per minggu</span>
          <strong>
            {formatRupiah(best.weekly)} – {formatRupiah(worst.weekly)}
          </strong>
          <span className="muted">
            Bunga {formatBps(RATES.best)} sampai {formatBps(RATES.worst)} per
            tahun, sesuai hasil penilaian pemasukanmu.
          </span>
        </div>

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
          disabled={busy !== null || businessName.trim() === ""}
        >
          {busy === "apply" ? "Mengirim…" : "Ajukan pinjaman"}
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
          ? "Kami cek fakturmu di e-Faktur, mutasi rekening bank dan penjualan QRIS 6 bulan terakhir, serta riwayat pinjamanmu. Hasilnya menentukan bunga dan jumlah yang bisa cair."
          : "Kami cek mutasi rekening bank dan penjualan QRIS 6 bulan terakhir serta riwayat pinjamanmu, lalu langsung menilai kelayakanmu. Nilainya menentukan bunga dan batas pinjaman."}
      </p>
      <ul className="promise">
        <li>Kata sandi bankmu tidak kami lihat atau simpan.</li>
        <li>
          {invoice
            ? "Pendana melihat nilai usahamu, nama pembeli, jumlah dan tanggal faktur."
            : "Pendana hanya melihat nilai dan rata-rata pemasukanmu."}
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
      <h1>Menunggu pendana</h1>
      <p className="muted">
        Pengajuanmu sudah dilihat para pendana. Bisa didanai beberapa orang
        sekaligus; halaman ini berubah sendiri begitu penuh.
      </p>
      <div className="result">
        {loan.grade && loan.grade !== "D" ? (
          <GradeBadge grade={loan.grade} />
        ) : null}
        {loan.invoice ? (
          <InvoiceFacts loan={loan} />
        ) : (
          <dl className="facts">
            <dt>Pinjaman</dt>
            <dd>
              <strong>{formatRupiah(loan.amount)}</strong>
            </dd>
            <dt>Bunga</dt>
            <dd>{formatBps(loan.aprBps)} per tahun</dd>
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
      </div>
      <div className="meter" aria-hidden="true">
        <span style={{ width: `${Math.min(100, share)}%` }} />
      </div>
      <p className="muted small">
        Terkumpul {formatRupiah(loan.funded)} dari {formatRupiah(loan.amount)}.
      </p>
      {loan.fundingEndsAt ? (
        <p className="muted small">
          Ditutup {formatDay(loan.fundingEndsAt)}. Kalau belum penuh, dana
          pendana dikembalikan.
        </p>
      ) : null}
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
      <label>
        Jumlah bayar (Rp)
        <input
          inputMode="numeric"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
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

function Repayment({
  loan,
  busy,
  run,
  balance,
  onTopUp,
  wallet = null,
  demoTools = false,
}: {
  loan: DirectLoan;
  busy: string | null;
  run: Run;
  balance: number | null;
  onTopUp?: () => void;
  wallet?: WalletView | null;
  demoTools?: boolean;
}) {
  const call = useApi();
  const [paying, setPaying] = useState(false);
  const [code, setCode] = useState<PaymentCode | null>(null);
  const [method, setMethod] = useState("");
  const next = nextInstallment(loan.installments);
  const today = new Date().toISOString().slice(0, 10);
  const late = next !== null && next.dueDate < today;
  const invoice = loan.invoice;
  // What is due now: the oldest installment and any late fee.
  const suggested = (next?.amount ?? loan.outstanding) + loan.lateFee;
  const short = balance !== null && balance < suggested;
  const askCode = () =>
    run("code", async () => {
      const created = await call<CreatedPayment>(
        `/direct-loans/${loan.id}/payments/qris`,
        {
          body: { amount: suggested, ...(method ? { bank: method } : {}) },
        },
      );
      setCode(await paymentCode(created));
    });
  const codeButton = (primary: boolean) => (
    <div className="form">
      <MethodSelect value={method} onChange={setMethod} />
      <button
        type="button"
        className={primary ? "button primary block" : "button block"}
        disabled={busy !== null}
        onClick={askCode}
      >
        {busy === "code"
          ? "Membuat…"
          : method
            ? "Buat nomor transfer"
            : "Bayar pakai QRIS"}
      </button>
    </div>
  );
  return (
    <>
      {next ? (
        <div className={late ? "next-due late" : "next-due"}>
          <span className="muted">
            {invoice
              ? late
                ? "Pembayaran terlambat"
                : "Bayar sekaligus"
              : late
                ? "Cicilan terlambat"
                : "Cicilan berikutnya"}
          </span>
          <strong>{formatRupiah(next.amount)}</strong>
          <span>Jatuh tempo {formatDay(next.dueDate)}</span>
        </div>
      ) : null}
      {loan.lateFee > 0 || loan.daysLate > 0 ? (
        <p className="notice error" role="alert">
          Pengingat: pembayaranmu lewat {loan.daysLate} hari. Denda berjalan{" "}
          {formatRupiah(loan.lateFee)} (0,1% per hari, paling banyak 5% dari
          pinjaman).
        </p>
      ) : null}
      {balance !== null ? (
        <p className="muted">
          Saldo kamu {formatRupiah(balance)}
          {short ? " · belum cukup untuk pembayaran ini" : ""}.
        </p>
      ) : null}
      {short ? (
        <>
          {codeButton(true)}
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
          {codeButton(false)}
        </>
      )}
      {code ? (
        <PayCode
          code={code}
          wallet={wallet}
          busy={busy}
          run={run}
          demoTools={demoTools}
          label="Pembayaran pinjaman"
          paidText="Pembayaran diterima dan sudah dipakai membayar."
        />
      ) : null}
      {suggested > QRIS_MAX && !method ? (
        <p className="muted small">
          Satu kode QRIS paling banyak {formatRupiah(QRIS_MAX)}; untuk sekali
          bayar pilih transfer bank.
        </p>
      ) : null}
      {invoice ? (
        <p className="muted small">
          Setelah {invoice.buyerName} membayar fakturmu, lunasi di sini. Boleh
          lebih cepat dari jatuh tempo.
        </p>
      ) : (
        <details className="fold">
          <summary>Jadwal cicilan</summary>
          <ul className="rows">
            {loan.installments.map((row) => (
              <li key={row.seq}>
                <span>
                  Minggu ke-{row.seq}
                  <span className="muted">
                    {formatDay(row.dueDate)} ·{" "}
                    {row.status === "paid" ? "✓ Lunas" : "Belum"}
                  </span>
                </span>
                <span>{formatRupiah(row.principal + row.interest)}</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}

export function RepayingCard({
  loan,
  busy,
  run,
  balance = null,
  onTopUp,
  wallet,
  demoTools,
}: {
  loan: DirectLoan;
  busy: string | null;
  run: Run;
  balance?: number | null;
  onTopUp?: () => void;
  wallet?: WalletView | null;
  demoTools?: boolean;
}) {
  // Before the first payment, say where the money went, whatever is left of it.
  const justPaidOut =
    balance !== null && loan.installments.every((row) => row.paid === 0);
  return (
    <section className="task">
      <p className="muted">Sisa yang harus dibayar, sudah termasuk bunga</p>
      <h1 className="amount">{formatRupiah(loan.outstanding)}</h1>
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
        wallet={wallet}
        demoTools={demoTools}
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
  wallet,
  demoTools,
}: {
  loan: DirectLoan;
  busy: string | null;
  run: Run;
  balance?: number | null;
  onTopUp?: () => void;
  wallet?: WalletView | null;
  demoTools?: boolean;
}) {
  return (
    <section className="task">
      <h1>Pembayaran terlambat</h1>
      <p className="notice error" role="alert">
        {loan.invoice ? "Pembayaran" : "Cicilan"} sudah lewat {loan.daysLate}{" "}
        hari. Pinjaman ini tercatat gagal bayar, dan pengajuan baru belum bisa
        diterima sampai sisa pinjaman dilunasi.
      </p>
      <p className="muted">Sisa yang harus dibayar, sudah termasuk bunga</p>
      <h2 className="amount">{formatRupiah(loan.outstanding)}</h2>
      <Repayment
        loan={loan}
        busy={busy}
        run={run}
        balance={balance}
        onTopUp={onTopUp}
        wallet={wallet}
        demoTools={demoTools}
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
      <h1>Pinjaman lunas 🎉</h1>
      <p className="muted">
        Kamu sudah membayar {formatRupiah(loan.totalDue)} untuk pinjaman{" "}
        {formatRupiah(loan.amount)}. Terima kasih sudah tepat bayar.
      </p>
      <button type="button" className="button primary block" onClick={onNew}>
        Ajukan pinjaman lagi
      </button>
    </section>
  );
}

const REFUSAL: Record<NonNullable<DirectLoan["rejectReason"]>, string> = {
  ARREARS:
    "Ada pinjaman di tempat lain yang pembayarannya macet. Selesaikan dulu, lalu ajukan lagi.",
  DEFAULTED:
    "Ada pinjaman sebelumnya yang tercatat gagal bayar. Lunasi dulu sebelum mengajukan lagi.",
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
  QRIS_REQUIRED:
    "Usahamu belum menerima pembayaran QRIS selama 6 bulan. Ajukan lagi setelah genap 6 bulan.",
  BUYER_DENIED: "Pembeli menyatakan faktur ini tidak benar.",
  UNFILLED: "Pendanaan tidak terpenuhi dalam 7 hari.",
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
