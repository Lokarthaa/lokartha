"use client";

import { useEffect, useState } from "react";
import { nextInstallment } from "@/lib/borrower";
import {
  AMOUNT,
  type DirectLoan,
  directQuote,
  RATES,
  WEEKS,
} from "@/lib/direct";
import { formatBps, formatDay, formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import type { Run } from "../borrower/run";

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
  status,
  busy,
  onStart,
  onRefresh,
  onDemo,
}: {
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
        Kami perlu memastikan nama dan KTP kamu sebelum pengajuan bisa diproses.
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
        Setelah KTP terverifikasi, kamu bisa mengajukan pinjaman.
      </p>
    </section>
  );
}

const BANKS = [
  "BCA",
  "Mandiri",
  "BRI",
  "BNI",
  "BSI",
  "CIMB Niaga",
  "Permata",
] as const;

export function BankPicker({
  connect,
  demo,
  busy,
  onConnect,
  onDemo,
  onBack,
}: {
  connect: boolean;
  demo?: boolean;
  busy: string | null;
  onConnect: () => void;
  onDemo?: () => void;
  onBack: () => void;
}) {
  return (
    <section className="task">
      <h1>Pilih bank</h1>
      <p className="muted">
        Masuk ke rekening bank yang mau dicek. Kata sandi nggak pernah masuk ke
        Lokartha.
      </p>
      <ul className="bank-list">
        {BANKS.map((bank) => (
          <li key={bank}>
            <strong>{bank}</strong>
            <span className="muted">Belum tersedia</span>
          </li>
        ))}
      </ul>
      {connect ? (
        <button
          type="button"
          className="button primary block"
          disabled={busy !== null}
          onClick={onConnect}
        >
          {busy === "connect" ? "Membuka…" : "Hubungkan bank yang tersambung"}
        </button>
      ) : (
        <p className="notice">
          Belum ada bank yang tersambung. Pakai rekening contoh dulu buat nyoba.
        </p>
      )}
      {demo && onDemo ? (
        <button
          type="button"
          className={connect ? "button block" : "button primary block"}
          disabled={busy !== null}
          onClick={onDemo}
        >
          {busy === "demo-proof"
            ? "Mengecek mutasi contoh…"
            : "Coba pakai rekening contoh"}
        </button>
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

const DEMO_PERSONAS = [
  { id: "warung_qris_lancar", label: "Usaha lancar (grade A)" },
  { id: "warung_tanpa_qris", label: "Tanpa QRIS (grade B)" },
  { id: "warung_celah_10_hari", label: "Ada celah 10 hari (grade C)" },
  { id: "warung_transfer_berputar", label: "Transfer berputar (anomali)" },
] as const;

export function DemoBankCard({
  persona,
  onPersona,
  busy,
  onRead,
  onBack,
}: {
  persona: string;
  onPersona: (id: string) => void;
  busy: string | null;
  onRead: () => void;
  onBack: () => void;
}) {
  return (
    <section className="task">
      <h1>Rekening contoh</h1>
      <p className="muted">
        Kami akan membaca mutasi 3 bulan terakhir dari rekening contoh. Nggak
        ada uang atau rekening sungguhan di sini.
      </p>
      <label>
        Contoh data
        <select
          value={persona}
          onChange={(event) => onPersona(event.target.value)}
        >
          {DEMO_PERSONAS.map((option) => (
            <option key={option.id} value={option.id}>
              {option.label}
            </option>
          ))}
        </select>
        <span className="muted">
          Ganti contoh buat nyoba hasil acc, ditolak, atau anomali.
        </span>
      </label>
      <button
        type="button"
        className="button primary block"
        disabled={busy !== null}
        onClick={onRead}
      >
        {busy === "demo-proof" ? "Membaca…" : "Baca mutasi contoh"}
      </button>
      <button
        type="button"
        className="link"
        disabled={busy !== null}
        onClick={onBack}
      >
        Ganti bank
      </button>
    </section>
  );
}

const SCORING_STEPS = [
  "Membaca mutasi 3 bulan terakhir",
  "Menghitung pemasukan dan pengeluaran",
  "Menilai kelayakan dan menentukan bunga",
] as const;

export function ScoringCard() {
  const [step, setStep] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(
      () => setStep((value) => Math.min(value + 1, SCORING_STEPS.length - 1)),
      900,
    );
    return () => window.clearInterval(timer);
  }, []);
  return (
    <section className="task" aria-live="polite">
      <h1>Membaca mutasi</h1>
      <p className="muted">
        Sebentar, kami baca datanya dan hitung kelayakan usahamu.
      </p>
      <ol className="scoring">
        {SCORING_STEPS.map((label, index) => (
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

export function ScoreResultCard({
  loan,
  onDone,
}: {
  loan: DirectLoan;
  onDone: () => void;
}) {
  return (
    <section className="task">
      <h1>Hasil penilaian</h1>
      <p className="muted">
        Pengajuanmu lolos. Ini yang dilihat pendana sebelum memutuskan.
      </p>
      {loan.grade ? <GradeBadge grade={loan.grade} /> : null}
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
        </dd>
        <dt>Batas pinjaman</dt>
        <dd>{formatRupiah(loan.amount)}</dd>
        <dt>Bunga</dt>
        <dd>{formatBps(loan.aprBps)} per tahun</dd>
        <dt>Kemampuan bayar</dt>
        <dd>{loan.dscr !== null ? `${loan.dscr.toFixed(1)}× cicilan` : "—"}</dd>
      </dl>
      <button type="button" className="button primary block" onClick={onDone}>
        Cari pendana
      </button>
    </section>
  );
}

export function ChooseProduct({
  onLoan,
  onInvoice,
}: {
  onLoan: () => void;
  onInvoice: () => void;
}) {
  return (
    <section className="task">
      <h1>Mau dana untuk apa?</h1>
      <p className="muted">
        Pilih salah satu. Bisa pinjam tunai, atau cairkan tagihan yang belum
        dibayar pembeli.
      </p>
      <div className="choices">
        <article className="choice">
          <h2>Pinjaman</h2>
          <p className="muted">
            Uang tunai untuk tambah stok atau biaya usaha. Dicicil tiap minggu
            selama 2–12 minggu.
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
            Cairkan tagihan yang belum dibayar pembeli. Dicairkan 70% sekarang,
            dibayar sekali saat jatuh tempo.
          </p>
          <button
            type="button"
            className="button primary block"
            onClick={onInvoice}
          >
            Pilih tagihan
          </button>
        </article>
      </div>
    </section>
  );
}

export function InvoiceSoon({ onBack }: { onBack: () => void }) {
  return (
    <section className="task">
      <h1>Tagihan segera tersedia</h1>
      <p className="muted">
        Alur tagihan sedang disiapkan. Sementara ini pakai pinjaman dulu, ya.
      </p>
      <button type="button" className="button primary block" onClick={onBack}>
        Kembali pilih
      </button>
    </section>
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
  connect,
  demo,
  busy,
  onConnect,
  onDemo,
  onRefresh,
  onCancel,
}: {
  loan: DirectLoan;
  /** The real bank check is set up. */
  connect: boolean;
  /** Demo tools are on, so the sample bank can stand in. */
  demo?: boolean;
  busy: string | null;
  onConnect: () => void;
  onDemo?: () => void;
  onRefresh: () => void;
  onCancel: () => void;
}) {
  return (
    <section className="task">
      <h1>Cek pemasukan usaha</h1>
      <p className="muted">
        Kami cek mutasi rekening bank 3 bulan terakhir langsung dari banknya,
        lalu langsung menilai kelayakanmu. Nilainya menentukan bunga dan batas
        pinjaman.
      </p>
      <ul className="promise">
        <li>Kata sandi bankmu tidak kami lihat atau simpan.</li>
        <li>Pendana hanya melihat nilai dan rata-rata pemasukanmu.</li>
      </ul>

      {connect ? (
        <>
          <button
            type="button"
            className="button primary block"
            disabled={busy !== null}
            onClick={onConnect}
          >
            {busy === "connect" ? "Membuka…" : "Hubungkan ke bank"}
          </button>
          <div className="followup">
            <p className="muted">
              Halaman bank terbuka di tab baru. Setelah selesai, kembali ke
              sini. Halaman ini memeriksa sendiri.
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
        </>
      ) : demo && onDemo ? (
        <>
          <button
            type="button"
            className="button primary block"
            disabled={busy !== null}
            onClick={onDemo}
          >
            {busy === "demo-proof"
              ? "Mengecek mutasi contoh…"
              : "Coba pakai rekening contoh"}
          </button>
          <p className="muted small">
            Mode demo: data contoh, bukan rekening asli. Buat nyoba alur dari
            awal sampai lunas.{" "}
            <a
              className="link"
              href="/bank/login"
              target="_blank"
              rel="noreferrer"
            >
              Lihat contoh mutasi
            </a>
          </p>
        </>
      ) : (
        <p className="notice">
          Pemeriksaan rekening bank belum tersedia saat ini. Coba lagi nanti;
          pengajuanmu aman tersimpan.
        </p>
      )}

      <p className="muted small">
        Pengajuan {loan.businessName} {formatRupiah(loan.amount)} belum dilihat
        pendana sampai langkah ini selesai.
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
        {loan.amount < loan.requested ? (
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
        onClick={() => setAmount(String(loan.outstanding))}
      >
        Lunasi semua ({formatRupiah(loan.outstanding)})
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
}: {
  loan: DirectLoan;
  busy: string | null;
  run: Run;
  balance: number | null;
  onTopUp?: () => void;
}) {
  const [paying, setPaying] = useState(false);
  const next = nextInstallment(loan.installments);
  const today = new Date().toISOString().slice(0, 10);
  const late = next !== null && next.dueDate < today;
  const suggested = next?.amount ?? loan.outstanding;
  const short = balance !== null && balance < suggested;

  return (
    <>
      {next ? (
        <div className={late ? "next-due late" : "next-due"}>
          <span className="muted">
            {late ? "Cicilan terlambat" : "Cicilan berikutnya"}
          </span>
          <strong>{formatRupiah(next.amount)}</strong>
          <span>Jatuh tempo {formatDay(next.dueDate)}</span>
        </div>
      ) : null}
      {balance !== null ? (
        <p className="muted">
          Saldo kamu {formatRupiah(balance)}
          {short ? " · belum cukup untuk cicilan ini" : ""}.
        </p>
      ) : null}
      {short ? (
        <button
          type="button"
          className="button primary block"
          onClick={onTopUp}
        >
          Isi saldo dulu
        </button>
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
        <button
          type="button"
          className="button primary block"
          onClick={() => setPaying(true)}
        >
          Bayar cicilan
        </button>
      )}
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
  return (
    <section className="task">
      <p className="muted">Sisa pinjaman</p>
      <h1 className="amount">{formatRupiah(loan.outstanding)}</h1>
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
    <section className="task">
      <h1>Pembayaran terlambat</h1>
      <p className="notice error" role="alert">
        Cicilan sudah lewat {loan.daysLate} hari. Pinjaman ini tercatat gagal
        bayar, dan pengajuan baru belum bisa diterima sampai sisa pinjaman
        dilunasi.
      </p>
      <p className="muted">Sisa pinjaman</p>
      <h2 className="amount">{formatRupiah(loan.outstanding)}</h2>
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
  DEFAULTED:
    "Ada pinjaman sebelumnya yang tercatat gagal bayar. Lunasi dulu sebelum mengajukan lagi.",
  ANOMALY:
    "Data rekening ini tidak bisa dipakai: pemiliknya tidak cocok, atau rekeningnya sudah dipakai usaha lain.",
  GRADE_D: "Hasil penilaian pemasukanmu belum memenuhi syarat pinjaman.",
  DSCR_TOO_LOW:
    "Pemasukan bersihmu belum cukup untuk cicilan pinjaman sebesar ini. Coba jumlah lebih kecil atau waktu lebih panjang.",
  BELOW_MINIMUM:
    "Pemasukan usahamu belum cukup untuk pinjaman paling kecil, Rp2 juta.",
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
        {loan.rejectReason ? REFUSAL[loan.rejectReason] : REFUSAL.GRADE_D}
      </p>
      <p className="muted">
        Kamu bisa mengajukan lagi setelah pemasukan usahamu lebih stabil. Tidak
        ada biaya apa pun.
      </p>
      <button type="button" className="button primary block" onClick={onNew}>
        Ajukan lagi
      </button>
    </section>
  );
}
