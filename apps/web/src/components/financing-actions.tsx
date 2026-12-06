"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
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
  const t = useT();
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
      <p className="muted">{t("Memuat pembiayaan…", "Loading financing…")}</p>
    );
  }
  const loan = view.loan;
  const isOfficer = role === "koperasi_officer";
  const isOperator = isOfficer || role === "koperasi_manager";

  return (
    <section className="panel wide" aria-labelledby="financing">
      <h2 id="financing">{t("Pembiayaan", "Financing")}</h2>
      {view.invoice ? (
        <p className="muted">
          {t("Faktur", "Invoice")} {view.invoice.number} ·{" "}
          {view.invoice.offTaker} · {formatRupiah(view.invoice.amount)} ·{" "}
          {view.invoice.verified
            ? t("terverifikasi", "verified")
            : t("belum diverifikasi", "not verified")}
        </p>
      ) : null}
      {!loan ? (
        <p className="muted">
          {view.segment === "small"
            ? t(
                "Belum ada keputusan: pengajuan menunggu skor ICS dan verifikasi faktur.",
                "No decision yet: the application is waiting for its ICS score and invoice check.",
              )
            : t(
                "Belum ada keputusan: pengajuan menunggu skor ICS.",
                "No decision yet: the application is waiting for its ICS score.",
              )}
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
                  return t(
                    "Menunggu peminjam mengisi rekening pencairan.",
                    "Waiting for the borrower to add a payout account.",
                  );
                }
                return result.funding.reason === "JUNIOR_CAPITAL_SHORT"
                  ? t(
                      "Disetujui, tetapi modal Junior koperasi belum cukup. Setor modal untuk mencairkan.",
                      "Approved, but the cooperative's Junior capital isn't enough. Deposit capital to pay out.",
                    )
                  : t(
                      "Disetujui, tetapi likuiditas Senior Pool belum cukup. Dana cair otomatis saat investor menyetor.",
                      "Approved, but Senior Pool liquidity isn't enough. Funds pay out automatically when investors deposit.",
                    );
              }
              return body.decision === "approve"
                ? t("Disetujui dan dana dicairkan.", "Approved and paid out.")
                : t("Pengajuan ditolak.", "Application rejected.");
            })
          }
        />
      ) : null}
      {loan?.status === "under_review" && !isOfficer ? (
        <p className="notice">
          {t(
            "Keputusan grade B/C diambil oleh petugas koperasi.",
            "Grade B/C decisions are made by cooperative officers.",
          )}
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
              if (result.funded)
                return t("Didanai dan dicairkan.", "Funded and paid out.");
              if (result.reason === "PAYOUT_ACCOUNT_MISSING") {
                return t(
                  "Menunggu peminjam mengisi rekening pencairan.",
                  "Waiting for the borrower to add a payout account.",
                );
              }
              const sumber =
                result.reason === "JUNIOR_CAPITAL_SHORT"
                  ? t("Modal Junior", "Junior capital")
                  : t("Kas Senior Pool", "Senior Pool cash");
              return t(
                `${sumber} kurang: butuh ${formatRupiah(result.needed ?? 0)}, tersedia ${formatRupiah(result.available ?? 0)}.`,
                `${sumber} is short: needs ${formatRupiah(result.needed ?? 0)}, has ${formatRupiah(result.available ?? 0)}.`,
              );
            })
          }
        >
          {busy === "fund"
            ? t("Mendanai…", "Funding…")
            : t("Coba danai sekarang", "Try funding now")}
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
              return t("Tindakan dicatat.", "Action recorded.");
            })
          }
          onShift={(days) =>
            run("shift", async () => {
              await call(`/demo/loans/${loan.id}/shift`, { body: { days } });
              return t(
                `Jadwal dimundurkan ${days} hari (demo).`,
                `Schedule moved back ${days} days (demo).`,
              );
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
  const t = useT();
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
      <h3>{t("Verifikasi lapangan & keputusan", "Field check & decision")}</h3>
      <label>
        {t(
          "Hasil verifikasi lapangan (5C, domisili, alat produksi)",
          "Field check results (5C, residence, equipment)",
        )}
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
          {t(
            "Bukti transaksi tambahan sudah divalidasi (syarat Grade B)",
            "Extra transaction evidence validated (Grade B requirement)",
          )}
        </label>
      ) : (
        <>
          <label>
            {t(
              `Anggota tanggung renteng (${guarantors.min}–${guarantors.max} nama, satu per baris)`,
              `Joint liability members (${guarantors.min}–${guarantors.max} names, one per line)`,
            )}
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
            {t(
              "Atau: sudah survei fisik ulang oleh petugas",
              "Or: an officer has re-surveyed in person",
            )}
          </label>
        </>
      )}
      <div className="actions">
        <button
          type="submit"
          className="button primary"
          disabled={busy !== null || !ready}
        >
          {busy === "decision"
            ? t("Memproses…", "Processing…")
            : t("Setujui & danai", "Approve & fund")}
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
  const t = useT();
  const [note, setNote] = useState("");
  const [tenorDays, setTenorDays] = useState(90);
  const [waive, setWaive] = useState(2);
  const [repayment, setRepayment] = useState<"weekly" | "bullet">("weekly");
  const [shift, setShift] = useState(10);
  const disabled = busy !== null;
  const needNote = note.trim().length === 0;

  return (
    <div className="inline-panel stack">
      <h3>{t("Penanganan keterlambatan", "Handling late payments")}</h3>
      <p>
        {daysPastDue > 0
          ? t(
              `${daysPastDue} hari terlambat · `,
              `${daysPastDue} days overdue · `,
            )
          : ""}
        <strong>
          {ESCALATION_LABEL[level] ? t(ESCALATION_LABEL[level]) : null}
        </strong>
      </p>
      <label className="form">
        {t("Catatan", "Notes")}
        <textarea
          rows={2}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={t(
            "Penyebab keterlambatan, hasil kunjungan, kesepakatan…",
            "Cause of the delay, visit findings, agreement…",
          )}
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
          {t(
            "Catat pengingat WhatsApp, tiruan (T1)",
            "Record a WhatsApp reminder, simulated (T1)",
          )}
        </button>
        <button
          type="button"
          className="button"
          disabled={disabled || level < 2 || needNote}
          onClick={() => onAction({ kind: "field_visit", note: note.trim() })}
        >
          {t("Catat kunjungan lapangan (T2)", "Record a field visit (T2)")}
        </button>
      </div>
      <fieldset className="form" disabled={disabled || level < 3}>
        <legend>
          {t(
            "Restrukturisasi 3R (T3, hari 31+)",
            "3R restructuring (T3, day 31+)",
          )}
        </legend>
        <div className="actions">
          <label>
            {t("Tenor baru (hari)", "New term (days)")}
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
            {t("Bebas bunga (cicilan)", "Interest-free (installments)")}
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
            {t("Pola bayar", "Repayment pattern")}
            <select
              value={repayment}
              onChange={(e) =>
                setRepayment(e.target.value as "weekly" | "bullet")
              }
            >
              <option value="weekly">{t("Mingguan", "Weekly")}</option>
              <option value="bullet">
                {t(
                  "Sekali di akhir (siklus stok)",
                  "Once at the end (stock cycle)",
                )}
              </option>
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
          {t(
            "Nyatakan wanprestasi & daftar hitam (T4, > 90 hari)",
            "Declare default & blacklist (T4, > 90 days)",
          )}
        </button>
      ) : (
        <p className="muted">
          {t(
            "Wanprestasi (T4) diputuskan manajer koperasi.",
            "Default (T4) is decided by the cooperative manager.",
          )}
        </p>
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
            aria-label={t("Hari", "Days")}
          />
          <button
            type="button"
            className="button small"
            disabled={disabled}
            onClick={() => onShift(shift)}
          >
            {t(
              `Majukan waktu ${shift} hari`,
              `Move time forward ${shift} days`,
            )}
          </button>
        </div>
      ) : null}
    </div>
  );
}
