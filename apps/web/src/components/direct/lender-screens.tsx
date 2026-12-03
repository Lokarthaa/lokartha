"use client";

import { type ReactNode, useState } from "react";
import { nextInstallment } from "@/lib/borrower";
import {
  contributionProblem,
  type DirectLoan,
  type DirectOverview,
  defaultContribution,
  expectedBack,
  fundedBadge,
  fundedStatus,
  lenderRateBps,
  lendingTotals,
  MIN_CONTRIBUTION,
} from "@/lib/direct";
import { formatBps, formatDay, formatRupiah } from "@/lib/loan";
import { GradeBadge } from "./borrower-screens";

function RequestCard({
  loan,
  saldo,
  busy,
  onFund,
  onTopUp,
  verified,
}: {
  loan: DirectLoan;
  saldo: number;
  busy: string | null;
  onFund: (id: string, amount: number) => void;
  onTopUp: () => void;
  /** The lender's identity has been checked. */
  verified: boolean;
}) {
  const [confirming, setConfirming] = useState(false);
  // Until the lender types, the field follows the saldo and what is left.
  const [typed, setTyped] = useState<string | null>(null);
  const weeks = Math.round(loan.tenorDays / 7);
  const remaining = Math.max(0, loan.amount - loan.funded);
  const amount =
    typed === null
      ? defaultContribution(remaining, saldo)
      : Number(typed.replace(/\D/g, "")) || 0;
  const problem = contributionProblem(amount, remaining, saldo);
  const valid = problem === null;
  // The saldo cannot cover even the smallest share.
  const broke = saldo < Math.min(MIN_CONTRIBUTION, remaining);
  return (
    <li className="request">
      <div className="request-head">
        <div>
          <strong>{loan.businessName}</strong>
          <span className="muted">{loan.purpose}</span>
        </div>
        {loan.grade && loan.grade !== "D" ? (
          <GradeBadge grade={loan.grade} />
        ) : null}
      </div>
      <p className="request-amount">{formatRupiah(loan.amount)}</p>
      {loan.invoice ? (
        <>
          <p className="muted">
            <span className="tag">Faktur</span> Kembali ke pendana{" "}
            {formatRupiah(loan.lenderDue)} sekali bayar pada{" "}
            {formatDay(loan.invoice.dueDate)} ({loan.tenorDays} hari), bunga{" "}
            {formatBps(lenderRateBps(loan))} per tahun untuk pendana.
          </p>
          <p className="verified">
            ✓ Faktur {formatRupiah(loan.invoice.amount)} ke{" "}
            {loan.invoice.buyerName}
            <span className="muted">
              {" "}
              · pembeli ini sudah {loan.invoice.buyerPayments}× membayar usaha
              ini
            </span>
          </p>
        </>
      ) : (
        <p className="muted">
          Kembali ke pendana {formatRupiah(loan.lenderDue)} dalam {weeks}{" "}
          minggu, bunga {formatBps(lenderRateBps(loan))} per tahun untuk
          pendana.
        </p>
      )}
      {loan.monthlyIncome !== null ? (
        <p className="verified">
          ✓ Uang masuk ± {formatRupiah(loan.monthlyIncome)} per bulan
          <span className="muted"> · dinilai dari mutasi bank 6 bulan</span>
        </p>
      ) : null}
      {loan.funded > 0 ? (
        <>
          <div className="meter" aria-hidden="true">
            <span
              style={{
                width: `${Math.min(100, Math.round((loan.funded / loan.amount) * 100))}%`,
              }}
            />
          </div>
          <p className="muted small">
            Terkumpul {formatRupiah(loan.funded)} dari{" "}
            {formatRupiah(loan.amount)}.
          </p>
        </>
      ) : null}
      {loan.fundingEndsAt ? (
        <p className="muted small">Ditutup {formatDay(loan.fundingEndsAt)}.</p>
      ) : null}
      {!verified ? (
        <button
          type="button"
          className="button primary block"
          onClick={() =>
            document
              .getElementById("identitas")
              ?.scrollIntoView({ behavior: "smooth" })
          }
        >
          Verifikasi KTP dulu
        </button>
      ) : broke ? (
        <button
          type="button"
          className="button primary block"
          onClick={onTopUp}
        >
          Isi saldo dulu
        </button>
      ) : confirming ? (
        <FundConfirm
          amount={amount}
          businessName={loan.businessName}
          busy={busy === `fund:${loan.id}`}
          locked={busy !== null || !valid}
          onConfirm={() => onFund(loan.id, amount)}
          onBack={() => setConfirming(false)}
        />
      ) : (
        <>
          <div className="form">
            <label>
              Nominal pendanaan (Rp)
              <input
                inputMode="numeric"
                value={typed ?? String(amount)}
                onChange={(e) => setTyped(e.target.value)}
              />
              <span className={problem ? "error" : "muted"}>
                {problem === "short_saldo"
                  ? `Saldo kamu ${formatRupiah(saldo)}, kurang dari nominal ini.`
                  : problem === "too_much"
                    ? `Paling banyak ${formatRupiah(remaining)}.`
                    : `Minimal ${formatRupiah(MIN_CONTRIBUTION)}, sisa ${formatRupiah(remaining)}. Bisa patungan dengan pendana lain.`}
              </span>
            </label>
          </div>
          <button
            type="button"
            className="button primary block"
            disabled={busy !== null || !valid}
            onClick={() => setConfirming(true)}
          >
            Danai
          </button>
        </>
      )}
    </li>
  );
}

function FundedRow({ loan }: { loan: DirectLoan }) {
  const back = loan.received;
  const expected = expectedBack(loan);
  const next = nextInstallment(loan.installments);
  const share = expected > 0 ? Math.round((back / expected) * 100) : 0;
  return (
    <li className="funded">
      <div className="funded-head">
        <strong>{loan.businessName}</strong>
        <span className={fundedBadge(loan.status, loan.daysLate)}>
          {fundedStatus(loan.status, loan.daysLate)}
        </span>
      </div>
      <div className="meter" aria-hidden="true">
        <span style={{ width: `${Math.min(100, share)}%` }} />
      </div>
      <p className="muted">
        Porsi kamu {formatRupiah(loan.myShare)} · sudah kembali{" "}
        {formatRupiah(back)} dari ± {formatRupiah(expected)} (sudah dipotong
        bagian platform)
        {next && loan.status === "active"
          ? loan.invoice
            ? ` · dibayar sekaligus ${formatDay(next.dueDate)} oleh usaha ini, dari faktur ke ${loan.invoice.buyerName}`
            : ` · cicilan berikutnya ${formatDay(next.dueDate)}`
          : ""}
      </p>
    </li>
  );
}

/** The last step before money moves: what can go wrong, agreed in words. */
export function FundConfirm({
  amount,
  businessName,
  busy,
  locked,
  onConfirm,
  onBack,
}: {
  amount: number;
  businessName: string;
  busy: boolean;
  /** Another action is running, or the amount is no longer valid. */
  locked: boolean;
  onConfirm: () => void;
  onBack: () => void;
}) {
  const [agreed, setAgreed] = useState(false);
  return (
    <div className="confirm">
      <p>
        Danai <strong>{formatRupiah(amount)}</strong> untuk {businessName}?
      </p>
      <p className="notice">
        Tidak ada jaminan. Kalau peminjam telat atau tidak membayar, uangmu bisa
        kembali sebagian atau tidak sama sekali. Bunga yang tertulis bukan
        janji.
      </p>
      <label className="agree">
        <input
          type="checkbox"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        <span>Saya paham risikonya dan tetap mau mendanai.</span>
      </label>
      <div className="actions">
        <button
          type="button"
          className="button primary"
          disabled={locked || !agreed}
          onClick={onConfirm}
        >
          {busy ? "Memproses…" : "Ya, danai"}
        </button>
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={onBack}
        >
          Batal
        </button>
      </div>
    </div>
  );
}

export function LenderHome({
  overview,
  saldo,
  busy,
  onFund,
  onTopUp,
  verified = true,
  children,
}: {
  overview: DirectOverview;
  saldo: number;
  busy: string | null;
  onFund: (id: string, amount: number) => void;
  onTopUp: () => void;
  /** The lender's identity has been checked. */
  verified?: boolean;
  /** The saldo box, shown before the requests it pays for. */
  children?: ReactNode;
}) {
  const { lent, back } = lendingTotals(overview.lending);

  return (
    <div className="lender">
      <section className="task">
        <h1>Danai usaha</h1>
        <p className="muted">
          Pilih pengajuan, isi nominal yang mau kamu danai, lalu terima
          pembayarannya kembali beserta bunga. Beberapa pendana bisa berbagi
          satu pengajuan. Dari bunga peminjam, platform mengambil 1,5% per
          tahun.
        </p>
        {overview.lending.length > 0 ? (
          <div className="totals">
            <div>
              <span className="muted">Porsi kamu</span>
              <strong>{formatRupiah(lent)}</strong>
            </div>
            <div>
              <span className="muted">Sudah kembali</span>
              <strong>{formatRupiah(back)}</strong>
            </div>
          </div>
        ) : null}
      </section>

      {children}

      <section aria-labelledby="open-requests">
        <h2 id="open-requests">Butuh pendana</h2>
        {overview.open.length === 0 ? (
          <p className="empty">
            Belum ada pengajuan baru. Halaman ini memeriksa sendiri tiap
            beberapa detik.
          </p>
        ) : (
          <ul className="requests">
            {overview.open.map((loan) => (
              <RequestCard
                key={loan.id}
                loan={loan}
                saldo={saldo}
                busy={busy}
                onFund={onFund}
                onTopUp={onTopUp}
                verified={verified}
              />
            ))}
          </ul>
        )}
      </section>

      {overview.lending.length > 0 ? (
        <section aria-labelledby="my-funding">
          <h2 id="my-funding">Warung yang kamu danai</h2>
          <ul className="funded-list">
            {overview.lending.map((loan) => (
              <FundedRow key={loan.id} loan={loan} />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
