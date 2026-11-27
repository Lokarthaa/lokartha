"use client";

import { useState } from "react";
import { nextInstallment } from "@/lib/borrower";
import { type DirectLoan, type DirectOverview, received } from "@/lib/direct";
import { formatBps, formatDay, formatRupiah } from "@/lib/loan";
import { GradeBadge } from "./borrower-screens";

const MIN_CONTRIBUTION = 100_000;

function RequestCard({
  loan,
  busy,
  onFund,
}: {
  loan: DirectLoan;
  busy: string | null;
  onFund: (id: string, amount: number) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [raw, setRaw] = useState(String(loan.amount - loan.funded));
  const weeks = Math.round(loan.tenorDays / 7);
  const remaining = Math.max(0, loan.amount - loan.funded);
  const amount = Number(raw.replace(/\D/g, "")) || 0;
  const valid =
    amount > 0 &&
    amount <= remaining &&
    (amount >= MIN_CONTRIBUTION || amount === remaining);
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
      <p className="muted">
        Kembali {formatRupiah(loan.totalDue)} dalam {weeks} minggu, bunga{" "}
        {formatBps(loan.aprBps)} per tahun.
      </p>
      {loan.monthlyIncome !== null ? (
        <p className="verified">
          ✓ Uang masuk ± {formatRupiah(loan.monthlyIncome)} per bulan
          <span className="muted"> · dinilai dari mutasi bank 3 bulan</span>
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
      {confirming ? (
        <div className="confirm">
          <p>
            Danai <strong>{formatRupiah(amount)}</strong> untuk{" "}
            {loan.businessName}?
          </p>
          <div className="actions">
            <button
              type="button"
              className="button primary"
              disabled={busy !== null || !valid}
              onClick={() => onFund(loan.id, amount)}
            >
              {busy === `fund:${loan.id}` ? "Memproses…" : "Ya, danai"}
            </button>
            <button
              type="button"
              className="button"
              disabled={busy !== null}
              onClick={() => setConfirming(false)}
            >
              Batal
            </button>
          </div>
        </div>
      ) : (
        <>
          <label>
            Nominal pendanaan (Rp)
            <input
              inputMode="numeric"
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
            />
            <span className="muted">
              Minimal {formatRupiah(MIN_CONTRIBUTION)}, sisa{" "}
              {formatRupiah(remaining)}. Bisa patungan dengan pendana lain.
            </span>
          </label>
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
  const back = loan.received > 0 ? loan.received : received(loan);
  const expected =
    loan.amount > 0
      ? Math.round(loan.totalDue * (loan.myShare / loan.amount))
      : 0;
  const next = nextInstallment(loan.installments);
  const share = expected > 0 ? Math.round((back / expected) * 100) : 0;
  const label =
    loan.status === "repaid"
      ? "Lunas"
      : loan.status === "defaulted"
        ? "Gagal bayar"
        : "Berjalan";
  return (
    <li className="funded">
      <div className="funded-head">
        <strong>{loan.businessName}</strong>
        <span className={loan.status === "repaid" ? "tag done" : "tag"}>
          {label}
        </span>
      </div>
      <div className="meter" aria-hidden="true">
        <span style={{ width: `${Math.min(100, share)}%` }} />
      </div>
      <p className="muted">
        Porsi kamu {formatRupiah(loan.myShare)} · sudah kembali{" "}
        {formatRupiah(back)} dari ± {formatRupiah(expected)}
        {next && loan.status !== "repaid"
          ? ` · cicilan berikutnya ${formatDay(next.dueDate)}`
          : ""}
      </p>
    </li>
  );
}

export function LenderHome({
  overview,
  busy,
  onFund,
}: {
  overview: DirectOverview;
  busy: string | null;
  onFund: (id: string, amount: number) => void;
}) {
  const lent = overview.lending.reduce((sum, loan) => sum + loan.myShare, 0);
  const back = overview.lending.reduce(
    (sum, loan) => sum + (loan.received || received(loan)),
    0,
  );

  return (
    <div className="lender">
      <section className="task">
        <h1>Danai usaha</h1>
        <p className="muted">
          Pilih pengajuan, isi nominal yang mau kamu danai, lalu terima
          cicilannya tiap minggu. Beberapa pendana bisa berbagi satu pengajuan.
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
                busy={busy}
                onFund={onFund}
              />
            ))}
          </ul>
        )}
      </section>

      {overview.lending.length > 0 ? (
        <section aria-labelledby="my-funding">
          <h2 id="my-funding">Yang kamu danai</h2>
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
