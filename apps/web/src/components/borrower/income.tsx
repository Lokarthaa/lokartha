"use client";

import type { PersonaId } from "@lokartha/shared";
import { usePrivy } from "@privy-io/react-auth";
import { useState } from "react";
import {
  ApiError,
  type ApplicationView,
  demoProof,
  type FinancingView,
  type LendingParams,
} from "@/lib/api";
import { PERSONA_LABELS } from "@/lib/applications";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import type { Run } from "./run";
import { StepFrame } from "./step-frame";

const SOURCES = [
  { service: "bank", kind: "bank", label: "Rekening bank", required: true },
  {
    service: "qris",
    kind: "qris",
    label: "Penjualan QRIS / kasir",
    required: false,
  },
  { service: "hr", kind: "payroll", label: "Slip gaji", required: false },
  {
    service: "ideb",
    kind: "ideb",
    label: "Riwayat pinjaman (SLIK)",
    required: false,
  },
] as const;

export function IncomeScreen({
  application,
  invoice,
  persona,
  reclaim,
  busy,
  run,
}: {
  application: ApplicationView;
  invoice: FinancingView["invoice"];
  persona: PersonaId;
  /** Which sources connect to the real account; the others use demo data. */
  reclaim: LendingParams["integrations"]["reclaim"];
  busy: string | null;
  run: Run;
}) {
  const call = useApi();
  const { getAccessToken } = usePrivy();
  const [sent, setSent] = useState<Record<string, boolean>>({});
  const small = application.segment === "small";
  const needsInvoice = small && !invoice?.verified;
  const connects = SOURCES.some((source) => reclaim[source.kind]);
  const usesDemo = SOURCES.some((source) => !reclaim[source.kind]);

  const connect = (kind: string) =>
    run(`connect:${kind}`, async () => {
      const session = await call<{ requestUrl: string }>(
        `/applications/${application.id}/reclaim`,
        { body: { kind } },
      );
      window.open(session.requestUrl, "_blank", "noopener");
    });

  const sendDemo = (service: string) =>
    run(`proof:${service}`, async () => {
      const token = await getAccessToken();
      if (!token) throw new ApiError(401, "UNAUTHENTICATED");
      try {
        const proof = await demoProof(token, {
          applicationId: application.id,
          service,
          persona,
        });
        await call(`/applications/${application.id}/proofs`, {
          body: { proof },
        });
      } catch (cause) {
        if (!(cause instanceof ApiError) || cause.code !== "PROOF_REUSED")
          throw cause;
      }
      setSent((current) => ({ ...current, [service]: true }));
    });

  const submit = () =>
    run("score", async () => {
      try {
        await call(`/applications/${application.id}/features`, { body: {} });
      } catch (cause) {
        if (!(cause instanceof ApiError) || cause.code !== "SCORE_LOCKED")
          throw cause;
      }
      await call(`/applications/${application.id}/scores`, { body: {} });
    });

  return (
    <StepFrame
      step="income"
      title="Buktikan pemasukan usaha"
      hint={`Pengajuan ${formatRupiah(application.amount)}. Kata sandi akunmu tidak pernah kami simpan.`}
    >
      {small ? (
        <InvoiceCheck
          applicationId={application.id}
          invoice={invoice}
          busy={busy}
          run={run}
        />
      ) : null}

      <ul className="sources">
        {SOURCES.map((source) => (
          <li key={source.kind}>
            <span>
              <strong>{source.label}</strong>
              <span className="muted">
                {source.required ? "Wajib" : "Boleh dilewati"}
              </span>
            </span>
            {reclaim[source.kind] ? (
              <button
                type="button"
                className="button small"
                disabled={busy !== null}
                onClick={() => connect(source.kind)}
              >
                Hubungkan
              </button>
            ) : (
              <button
                type="button"
                className="button small"
                disabled={busy !== null}
                onClick={() => sendDemo(source.service)}
              >
                {sent[source.service] ? "✓ Terkirim" : "Kirim contoh"}
              </button>
            )}
          </li>
        ))}
      </ul>

      {connects ? (
        <div className="followup">
          <p className="muted">
            Halaman verifikasi terbuka di tab baru. Kalau sudah selesai, kembali
            ke sini.
          </p>
          <button
            type="button"
            className="button small"
            disabled={busy !== null}
            onClick={() => run("refresh", async () => {})}
          >
            {busy === "refresh" ? "Memeriksa…" : "Periksa lagi"}
          </button>
        </div>
      ) : null}
      {usesDemo ? (
        <p className="muted small">
          Mode demo: data contoh “{PERSONA_LABELS[persona]}”.
        </p>
      ) : null}

      {needsInvoice ? (
        <p className="notice">Cek tagihanmu dulu sebelum mengirim pengajuan.</p>
      ) : null}
      <button
        type="button"
        className="button primary block"
        disabled={busy !== null || needsInvoice}
        onClick={submit}
      >
        {busy === "score" ? "Mengirim…" : "Kirim pengajuan"}
      </button>
    </StepFrame>
  );
}

/** A small business borrows against one invoice, which is checked first. */
function InvoiceCheck({
  applicationId,
  invoice,
  busy,
  run,
}: {
  applicationId: string;
  invoice: FinancingView["invoice"];
  busy: string | null;
  run: Run;
}) {
  const call = useApi();
  const [number, setNumber] = useState(invoice?.number ?? "");
  const [offTaker, setOffTaker] = useState(invoice?.offTaker ?? "");
  const [amount, setAmount] = useState(String(invoice?.amount ?? 80_000_000));
  const [issueDate, setIssueDate] = useState(
    invoice?.issueDate ?? new Date().toISOString().slice(0, 10),
  );
  const [dueDays, setDueDays] = useState(invoice?.dueDays ?? 60);

  if (invoice?.verified) {
    return (
      <p className="notice">
        ✓ Tagihan {invoice.number} ke {invoice.offTaker} sebesar{" "}
        {formatRupiah(invoice.amount)} sudah dicek.
      </p>
    );
  }

  return (
    <form
      className="form"
      onSubmit={(event) => {
        event.preventDefault();
        run("invoice", async () => {
          await call(`/applications/${applicationId}/invoice`, {
            body: {
              number,
              offTaker,
              amount: Number(amount.replace(/\D/g, "")),
              issueDate,
              dueDays,
            },
          });
          await call(`/applications/${applicationId}/invoice/verify`, {
            body: {},
          });
        });
      }}
    >
      <h2>Tagihan ke pembeli</h2>
      <label>
        Nomor tagihan
        <input
          required
          value={number}
          onChange={(e) => setNumber(e.target.value)}
          placeholder="INV-2026-001"
        />
      </label>
      <label>
        Nama pembeli yang akan membayar
        <input
          required
          value={offTaker}
          onChange={(e) => setOffTaker(e.target.value)}
          placeholder="PT Distributor Ritel"
        />
      </label>
      <label>
        Nilai tagihan (Rp)
        <input
          inputMode="numeric"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
        />
      </label>
      <label>
        Tanggal tagihan
        <input
          type="date"
          value={issueDate}
          onChange={(e) => setIssueDate(e.target.value)}
        />
      </label>
      <label>
        Dibayar dalam berapa hari?
        <input
          type="number"
          min={14}
          max={180}
          value={dueDays}
          onChange={(e) => setDueDays(Number(e.target.value))}
        />
      </label>
      <button
        type="submit"
        className="button primary block"
        disabled={busy !== null}
      >
        {busy === "invoice" ? "Mengecek…" : "Cek tagihan"}
      </button>
      <span className="muted">Mode demo: pengecekan disimulasikan.</span>
    </form>
  );
}
