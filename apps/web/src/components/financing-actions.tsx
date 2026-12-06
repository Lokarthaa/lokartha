"use client";

import { useCallback, useEffect, useState } from "react";
import {
  errorMessage,
  type FinancingView,
  type LendingParams,
} from "@/lib/api";
import { ESCALATION_LABEL } from "@/lib/labels";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import { LoanDetail } from "./loan-detail";
import { PoolChainPanel } from "./pool-chain-panel";

/**
 * The koperasi side of one financing: the decision on grade B and C
 * (PRD §4.2, §6.1 step 4), funding, and the default-resolution steps (§7.2).
 */
export function FinancingActions({
  applicationId,
  role,
}: {
  applicationId: string;
  role: string | null;
}) {
  const call = useApi();
  const [view, setView] = useState<FinancingView | null>(null);
  const [params, setParams] = useState<LendingParams | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [financing, lending] = await Promise.all([
      call<FinancingView>(`/applications/${applicationId}/financing`),
      call<LendingParams>("/lending/params"),
    ]);
    setView(financing);
    setParams(lending);
  }, [call, applicationId]);

  useEffect(() => {
    load().catch((cause) => setError(errorMessage(cause)));
  }, [load]);

  const run = async (
    label: string,
    action: () => Promise<string | undefined>,
  ) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const message = await action();
      if (message) setNotice(message);
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  if (!view) {
    return error ? (
      <p className="notice error">{error}</p>
    ) : (
      <p className="muted">Memuat pembiayaan…</p>
    );
  }
  const loan = view.loan;
  const isOfficer = role === "koperasi_officer";
  const isOperator = isOfficer || role === "koperasi_manager";

  return (
    <section className="panel wide" aria-labelledby="financing">
      <h2 id="financing">Pembiayaan</h2>
      {view.invoice ? (
        <p className="muted">
          Faktur {view.invoice.number} · {view.invoice.offTaker} ·{" "}
          {formatRupiah(view.invoice.amount)} ·{" "}
          {view.invoice.verified ? "terverifikasi" : "belum diverifikasi"}
        </p>
      ) : null}
      {!loan ? (
        <p className="muted">
          Belum ada keputusan: pengajuan menunggu skor ICS
          {view.segment === "small" ? " dan verifikasi faktur" : ""}.
        </p>
      ) : (
        <LoanDetail loan={loan} />
      )}
      {loan && role ? <PoolChainPanel loanId={loan.id} /> : null}

      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="notice" role="status">
          {notice}
        </p>
      ) : null}

      {loan?.status === "under_review" && isOfficer ? (
        <DecisionForm
          grade={loan.grade}
          busy={busy}
          guarantors={params?.guarantors ?? { min: 3, max: 5 }}
          onSubmit={(body) =>
            run("decision", async () => {
              const result = await call<{
                funding: { funded: boolean; reason?: string } | null;
              }>(`/loans/${loan.id}/decision`, { body });
              if (result.funding && !result.funding.funded) {
                if (result.funding.reason === "PAYOUT_ACCOUNT_MISSING") {
                  return "Menunggu peminjam mengisi rekening pencairan.";
                }
                return result.funding.reason === "JUNIOR_CAPITAL_SHORT"
                  ? "Disetujui, tetapi modal Junior koperasi belum cukup. Setor modal untuk mencairkan."
                  : "Disetujui, tetapi likuiditas Senior Pool belum cukup. Dana cair otomatis saat investor menyetor.";
              }
              return body.decision === "approve"
                ? "Disetujui dan dana dicairkan."
                : "Pengajuan ditolak.";
            })
          }
        />
      ) : null}
      {loan?.status === "under_review" && !isOfficer ? (
        <p className="notice">
          Keputusan grade B/C diambil oleh petugas koperasi.
        </p>
      ) : null}

      {loan?.status === "awaiting_funding" && isOperator ? (
        <button
          type="button"
          className="button primary"
          disabled={busy !== null}
          onClick={() =>
            run("fund", async () => {
              const result = await call<{
                funded: boolean;
                reason?: string;
                needed?: number;
                available?: number;
              }>(`/loans/${loan.id}/fund`, { body: {} });
              if (result.funded) return "Didanai dan dicairkan.";
              if (result.reason === "PAYOUT_ACCOUNT_MISSING") {
                return "Menunggu peminjam mengisi rekening pencairan.";
              }
              return `${result.reason === "JUNIOR_CAPITAL_SHORT" ? "Modal Junior" : "Kas Senior Pool"} kurang: butuh ${formatRupiah(result.needed ?? 0)}, tersedia ${formatRupiah(result.available ?? 0)}.`;
            })
          }
        >
          {busy === "fund" ? "Mendanai…" : "Coba danai sekarang"}
        </button>
      ) : null}

      {loan?.status === "active" && isOperator ? (
        <Escalation
          level={loan.escalationLevel}
          daysPastDue={loan.daysPastDue}
          isManager={role === "koperasi_manager"}
          demoTools={params?.demoTools ?? false}
          busy={busy}
          onAction={(body) =>
            run(`action:${body.kind}`, async () => {
              await call(`/loans/${loan.id}/actions`, { body });
              return "Tindakan dicatat.";
            })
          }
          onShift={(days) =>
            run("shift", async () => {
              await call(`/demo/loans/${loan.id}/shift`, { body: { days } });
              return `Jadwal dimundurkan ${days} hari (demo).`;
            })
          }
        />
      ) : null}
    </section>
  );
}

function DecisionForm({
  grade,
  busy,
  guarantors,
  onSubmit,
}: {
  grade: string;
  busy: string | null;
  guarantors: { min: number; max: number };
  onSubmit: (body: {
    decision: "approve" | "reject";
    note: string;
    checks: {
      secondSourceVerified?: boolean;
      guarantors?: string[];
      resurvey?: boolean;
    };
  }) => void;
}) {
  const [note, setNote] = useState("");
  const [secondSource, setSecondSource] = useState(false);
  const [resurvey, setResurvey] = useState(false);
  const [members, setMembers] = useState("");
  const names = members
    .split("\n")
    .map((v) => v.trim())
    .filter(Boolean);

  const checks =
    grade === "B"
      ? { secondSourceVerified: secondSource }
      : { resurvey, ...(names.length > 0 ? { guarantors: names } : {}) };
  const ready =
    note.trim().length > 0 &&
    (grade === "B"
      ? secondSource
      : resurvey ||
        (names.length >= guarantors.min && names.length <= guarantors.max));

  return (
    <form
      className="form inline-panel"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit({ decision: "approve", note: note.trim(), checks });
      }}
    >
      <h3>Verifikasi lapangan & keputusan</h3>
      <label>
        Hasil verifikasi lapangan (5C, domisili, alat produksi)
        <textarea
          required
          rows={3}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      {grade === "B" ? (
        <label className="check">
          <input
            type="checkbox"
            checked={secondSource}
            onChange={(e) => setSecondSource(e.target.checked)}
          />
          Bukti transaksi tambahan sudah divalidasi (syarat Grade B)
        </label>
      ) : (
        <>
          <label>
            Anggota tanggung renteng ({guarantors.min}–{guarantors.max} nama,
            satu per baris)
            <textarea
              rows={4}
              value={members}
              onChange={(e) => setMembers(e.target.value)}
            />
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={resurvey}
              onChange={(e) => setResurvey(e.target.checked)}
            />
            Atau: sudah survei fisik ulang oleh petugas
          </label>
        </>
      )}
      <div className="actions">
        <button
          type="submit"
          className="button primary"
          disabled={busy !== null || !ready}
        >
          {busy === "decision" ? "Memproses…" : "Setujui & danai"}
        </button>
        <button
          type="button"
          className="button"
          disabled={busy !== null || note.trim().length === 0}
          onClick={() =>
            onSubmit({ decision: "reject", note: note.trim(), checks: {} })
          }
        >
          Tolak
        </button>
      </div>
    </form>
  );
}

type ActionBody =
  | { kind: "reminder"; note?: string }
  | { kind: "field_visit"; note: string }
  | { kind: "reschedule"; note: string; tenorDays: number }
  | { kind: "recondition"; note: string; waiveInstallments: number }
  | {
      kind: "restructure";
      note: string;
      tenorDays: number;
      repayment: "weekly" | "bullet";
    }
  | { kind: "default"; note: string };

function Escalation({
  level,
  daysPastDue,
  isManager,
  demoTools,
  busy,
  onAction,
  onShift,
}: {
  level: number;
  daysPastDue: number;
  isManager: boolean;
  demoTools: boolean;
  busy: string | null;
  onAction: (body: ActionBody) => void;
  onShift: (days: number) => void;
}) {
  const [note, setNote] = useState("");
  const [tenorDays, setTenorDays] = useState(90);
  const [waive, setWaive] = useState(2);
  const [repayment, setRepayment] = useState<"weekly" | "bullet">("weekly");
  const [shift, setShift] = useState(10);
  const disabled = busy !== null;
  const needNote = note.trim().length === 0;

  return (
    <div className="inline-panel stack">
      <h3>Penanganan keterlambatan</h3>
      <p>
        {daysPastDue > 0 ? `${daysPastDue} hari terlambat · ` : ""}
        <strong>{ESCALATION_LABEL[level]}</strong>
      </p>
      <label className="form">
        Catatan
        <textarea
          rows={2}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Penyebab keterlambatan, hasil kunjungan, kesepakatan…"
        />
      </label>
      <div className="actions">
        <button
          type="button"
          className="button"
          disabled={disabled || level < 1}
          onClick={() =>
            onAction({
              kind: "reminder",
              ...(needNote ? {} : { note: note.trim() }),
            })
          }
        >
          Catat pengingat WhatsApp, tiruan (T1)
        </button>
        <button
          type="button"
          className="button"
          disabled={disabled || level < 2 || needNote}
          onClick={() => onAction({ kind: "field_visit", note: note.trim() })}
        >
          Catat kunjungan lapangan (T2)
        </button>
      </div>
      <fieldset className="form" disabled={disabled || level < 3}>
        <legend>Restrukturisasi 3R (T3, hari 31+)</legend>
        <div className="actions">
          <label>
            Tenor baru (hari)
            <input
              type="number"
              min={7}
              max={180}
              value={tenorDays}
              onChange={(e) => setTenorDays(Number(e.target.value))}
            />
          </label>
          <button
            type="button"
            className="button"
            disabled={needNote}
            onClick={() =>
              onAction({ kind: "reschedule", note: note.trim(), tenorDays })
            }
          >
            Rescheduling
          </button>
        </div>
        <div className="actions">
          <label>
            Bebas bunga (cicilan)
            <input
              type="number"
              min={1}
              max={8}
              value={waive}
              onChange={(e) => setWaive(Number(e.target.value))}
            />
          </label>
          <button
            type="button"
            className="button"
            disabled={needNote}
            onClick={() =>
              onAction({
                kind: "recondition",
                note: note.trim(),
                waiveInstallments: waive,
              })
            }
          >
            Reconditioning
          </button>
        </div>
        <div className="actions">
          <label>
            Pola bayar
            <select
              value={repayment}
              onChange={(e) =>
                setRepayment(e.target.value as "weekly" | "bullet")
              }
            >
              <option value="weekly">Mingguan</option>
              <option value="bullet">Sekali di akhir (siklus stok)</option>
            </select>
          </label>
          <button
            type="button"
            className="button"
            disabled={needNote}
            onClick={() =>
              onAction({
                kind: "restructure",
                note: note.trim(),
                tenorDays,
                repayment,
              })
            }
          >
            Restructuring
          </button>
        </div>
      </fieldset>
      {isManager ? (
        <button
          type="button"
          className="button danger"
          disabled={disabled || level < 4 || needNote}
          onClick={() => onAction({ kind: "default", note: note.trim() })}
        >
          Nyatakan wanprestasi & daftar hitam (T4, &gt; 90 hari)
        </button>
      ) : (
        <p className="muted">Wanprestasi (T4) diputuskan manajer koperasi.</p>
      )}
      {demoTools ? (
        <div className="actions demo">
          <span className="muted">Demo:</span>
          <input
            type="number"
            min={1}
            max={120}
            value={shift}
            onChange={(e) => setShift(Number(e.target.value))}
            aria-label="Hari"
          />
          <button
            type="button"
            className="button small"
            disabled={disabled}
            onClick={() => onShift(shift)}
          >
            Majukan waktu {shift} hari
          </button>
        </div>
      ) : null}
    </div>
  );
}
