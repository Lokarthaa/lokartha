"use client";

import { type ReactNode, useState } from "react";
import type { LoanView } from "@/lib/api";
import { CLOSED_STATUSES, nextInstallment } from "@/lib/borrower";
import {
  BORROWER_EVENT_LABEL,
  borrowerDecisionNote,
  OFFICER_NOTE_EVENTS,
} from "@/lib/borrower-copy";
import { formatDateIso } from "@/lib/labels";
import { formatBps, formatDay, formatRupiah } from "@/lib/loan";
import { BalanceCard } from "./card";
import { CardPay, QrisPay } from "./pay";
import { PayoutAccount } from "./payout";
import type { Run } from "./run";

/** Terms, schedule and history in the borrower's words. */
function LoanHistory({ loan }: { loan: LoanView }) {
  const rows = loan.installments.filter((row) => row.status !== "superseded");
  const events = loan.events.filter(
    (event) => BORROWER_EVENT_LABEL[event.kind] !== undefined,
  );
  return (
    <details className="fold">
      <summary>Jadwal & riwayat</summary>
      <dl className="facts">
        <dt>Pinjaman</dt>
        <dd>{formatRupiah(loan.principal)}</dd>
        <dt>Bunga</dt>
        <dd>{formatBps(loan.aprBps)} per tahun</dd>
        <dt>Lama</dt>
        <dd>
          {loan.tenorDays} hari,{" "}
          {loan.repayment === "weekly"
            ? "dicicil tiap minggu"
            : "dibayar sekali di akhir"}
        </dd>
      </dl>
      {rows.length > 0 ? (
        <ul className="rows">
          {rows.map((row) => (
            <li key={row.seq}>
              <span>
                {formatDay(row.dueDate)}
                <span className="muted">
                  {row.status === "paid" ? "✓ Lunas" : "Belum dibayar"}
                </span>
              </span>
              <span>{formatRupiah(row.principal + row.interest)}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {events.length > 0 ? (
        <ul className="rows">
          {events.map((event) => (
            <li key={`${event.kind}-${event.createdAt}`}>
              <span>
                {BORROWER_EVENT_LABEL[event.kind]}
                <span className="muted">
                  {formatDateIso(event.createdAt)}
                  {event.note && OFFICER_NOTE_EVENTS.has(event.kind)
                    ? ` · ${event.note}`
                    : ""}
                </span>
              </span>
              {typeof event.params.amount === "number" ? (
                <span>{formatRupiah(event.params.amount)}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </details>
  );
}

const HEADLINE: Record<Exclude<LoanView["status"], "active">, string> = {
  under_review: "Koperasi sedang memeriksa",
  awaiting_funding: "Disetujui, menunggu dana",
  repaid: "Pinjaman lunas",
  rejected: "Belum disetujui",
  defaulted: "Pinjaman gagal bayar",
};

const EXPLANATION: Record<Exclude<LoanView["status"], "active">, string> = {
  under_review:
    "Petugas koperasi akan menghubungi atau mengunjungi usahamu sebelum memutuskan.",
  awaiting_funding: "Dana dikirim otomatis begitu tersedia.",
  repaid: "Terima kasih, semua cicilan sudah dibayar.",
  rejected: "Kamu bisa mengajukan lagi setelah data usahamu membaik.",
  defaulted: "Hubungi pengurus koperasimu.",
};

export function LoanScreen({
  loan,
  koperasiId,
  xendit,
  demoTools,
  payoutBanks,
  busy,
  run,
  onNew,
}: {
  loan: LoanView;
  koperasiId: string;
  /** Real transfers and QRIS; without it money sits on the mock balance card. */
  xendit: boolean;
  demoTools: boolean;
  payoutBanks: Array<{ code: string; name: string }>;
  busy: string | null;
  run: Run;
  onNew: () => void;
}) {
  const [paying, setPaying] = useState(false);
  const next = nextInstallment(loan.installments);
  const disbursed = ["active", "repaid", "defaulted"].includes(loan.status);
  const showCard = xendit ? demoTools && loan.status === "active" : disbursed;

  let body: ReactNode;
  if (loan.status === "active") {
    const suggested = next?.amount ?? loan.outstanding;
    body = (
      <>
        <p className="muted">Sisa pinjaman</p>
        <h1 className="amount">{formatRupiah(loan.outstanding)}</h1>
        {loan.daysPastDue > 0 ? (
          <p className="notice error" role="alert">
            Terlambat {loan.daysPastDue} hari. Hubungi koperasi kalau kesulitan
            membayar.
          </p>
        ) : null}
        {next ? (
          <div className="next-due">
            <span className="muted">Cicilan berikutnya</span>
            <strong>{formatRupiah(next.amount)}</strong>
            <span>{formatDay(next.dueDate)}</span>
          </div>
        ) : null}
        {!paying ? (
          <button
            type="button"
            className="button primary block"
            onClick={() => setPaying(true)}
          >
            Bayar
          </button>
        ) : xendit ? (
          <QrisPay
            key={suggested}
            loanId={loan.id}
            outstanding={loan.outstanding}
            suggested={suggested}
            demoTools={demoTools}
            busy={busy}
            run={run}
          />
        ) : (
          <CardPay
            // A new suggestion after each payment resets the amount.
            key={suggested}
            loanId={loan.id}
            outstanding={loan.outstanding}
            suggested={suggested}
            busy={busy}
            run={run}
          />
        )}
      </>
    );
  } else {
    const waitingForAccount = xendit && loan.status === "awaiting_funding";
    body = (
      <>
        <h1>{HEADLINE[loan.status]}</h1>
        <p className="muted">{EXPLANATION[loan.status]}</p>
        <p className="amount-line">{formatRupiah(loan.principal)}</p>
        {loan.decisionNote && loan.status === "rejected" ? (
          <p className="notice">{borrowerDecisionNote(loan.decisionNote)}</p>
        ) : null}
        {waitingForAccount ? (
          <PayoutAccount
            koperasiId={koperasiId}
            banks={payoutBanks}
            waiting
            busy={busy}
            run={run}
          />
        ) : null}
        {CLOSED_STATUSES.has(loan.status) ? (
          <button
            type="button"
            className="button primary block"
            onClick={onNew}
          >
            Ajukan pinjaman lagi
          </button>
        ) : (
          <button
            type="button"
            // The account form is the task while the money waits for it.
            className={
              waitingForAccount ? "button block" : "button primary block"
            }
            disabled={busy !== null}
            onClick={() => run("refresh", async () => {})}
          >
            {busy === "refresh" ? "Memeriksa…" : "Periksa lagi"}
          </button>
        )}
      </>
    );
  }

  return (
    <section className="task">
      {body}
      {showCard ? (
        <BalanceCard splitOnly={xendit} busy={busy} run={run} />
      ) : null}
      {loan.status === "rejected" ? null : <LoanHistory loan={loan} />}
    </section>
  );
}
