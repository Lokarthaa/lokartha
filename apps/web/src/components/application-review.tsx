"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import {
  ApiError,
  type ApplicationView,
  type CreditReviewView,
  errorMessage,
  type Me,
  ROLE_LABEL,
  type ScoreView,
} from "@/lib/api";
import {
  FLAG_LABEL,
  formatBps,
  formatDateIso,
  OVERRIDE_FLAGS,
  RECOMMENDATION_LABEL,
  SUBSCORE_LABEL,
  statusLabel,
} from "@/lib/labels";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import { AuthPanel } from "./auth-panel";
import { FinancingActions } from "./financing-actions";
import { Loading } from "./loading";

const MIN_OVERRIDE_REASON = 20;

export function ApplicationReview({ id }: { id: string }) {
  const { ready, authenticated } = usePrivy();
  if (!ready) return <Loading />;
  if (!authenticated) return <AuthPanel />;
  return <Review id={id} />;
}

function Review({ id }: { id: string }) {
  const t = useT();
  const call = useApi();
  const [application, setApplication] = useState<ApplicationView | null>(null);
  const [role, setRole] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    Promise.all([
      call<ApplicationView>(`/applications/${encodeURIComponent(id)}`),
      call<Me>("/me"),
    ])
      .then(([row, me]) => {
        setApplication(row);
        setRole(
          me.memberships.find(
            (m) => m.koperasiId === row.koperasiId && m.status === "active",
          )?.role ?? null,
        );
      })
      .catch((cause) => setError(errorMessage(cause)));
  }, [call, id]);

  if (error) {
    return (
      <>
        <BackLink />
        <p className="notice" role="alert">
          {error}
        </p>
      </>
    );
  }
  if (!application)
    return (
      <Loading
        label={t("Memuat pengajuan…", "Loading application…")}
        lines={4}
      />
    );

  const isOfficer = role === "koperasi_officer";

  return (
    <>
      <header className="hero compact">
        <BackLink />
        <h2>{formatRupiah(application.amount)}</h2>
        <p className="lead">
          {application.purpose} ·{" "}
          {application.segment === "small"
            ? `${application.tenorDays ?? application.tenorWeeks * 7} hari`
            : `${application.tenorWeeks} minggu`}
        </p>
      </header>

      <section className="panel wide">
        <dl className="facts">
          <dt>{t("Ref pengajuan", "Application ref")}</dt>
          <dd>
            <code>{application.applicationRef}</code>
          </dd>
          <dt>{t("Tanggal", "Date")}</dt>
          <dd>{application.applicationDate}</dd>
          <dt>{t("Status", "Status")}</dt>
          <dd>{statusLabel(application.status, t)}</dd>
          <dt>{t("Peranmu", "Your role")}</dt>
          <dd>{role ? t(ROLE_LABEL[role] ?? { id: role, en: role }) : "–"}</dd>
        </dl>
      </section>

      <FinancingActions applicationId={application.id} role={role} />

      {isOfficer ? (
        <OfficerReview application={application} />
      ) : (
        <p className="notice">
          {t(
            "Skor kredit dan review kredit hanya dibuka untuk petugas koperasi (bukan pemohonnya sendiri).",
            "The credit score and credit review are only open to cooperative officers (not the applicant themselves).",
          )}
        </p>
      )}
    </>
  );
}

function BackLink() {
  const t = useT();
  return (
    <p className="backlink">
      <Link href="/koperasi">
        {t("← Semua pengajuan", "← All applications")}
      </Link>
    </p>
  );
}

function OfficerReview({ application }: { application: ApplicationView }) {
  const t = useT();
  const call = useApi();
  const [score, setScore] = useState<ScoreView | null>(null);
  const [review, setReview] = useState<CreditReviewView | null>(null);
  const [state, setState] = useState<"loading" | "unscored" | "ready">(
    "loading",
  );
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setNote(null);
    try {
      const value = await call<ScoreView>(
        `/applications/${application.id}/scores`,
      );
      setScore(value);
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 404) {
        setState("unscored");
        return;
      }
      throw cause;
    }
    setState("ready");
    try {
      setReview(
        await call<CreditReviewView>(
          `/applications/${application.id}/credit-review`,
        ),
      );
    } catch (cause) {
      setNote(errorMessage(cause));
    }
  }, [call, application.id]);

  useEffect(() => {
    load().catch((cause) => {
      setState("unscored");
      setNote(errorMessage(cause));
    });
  }, [load]);

  const computeScore = async () => {
    setBusy(true);
    setNote(null);
    try {
      try {
        await call(`/applications/${application.id}/features`, { body: {} });
      } catch (cause) {
        if (!(cause instanceof ApiError) || cause.code !== "SCORE_LOCKED") {
          throw cause;
        }
      }
      await call(`/applications/${application.id}/scores`, { body: {} });
      await load();
    } catch (cause) {
      setNote(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  if (state === "loading")
    return <p className="muted">{t("Memuat skor…", "Loading score…")}</p>;

  if (state === "unscored") {
    return (
      <section className="panel">
        <h2>{t("Skor kredit", "Credit score")}</h2>
        <p className="muted">
          {t(
            "Pengajuan ini belum dinilai. Skor dihitung dari bukti arus kas yang sudah dikirim pemohon.",
            "This application hasn't been scored. The score is worked out from the cash-flow evidence the applicant sent.",
          )}
        </p>
        <button
          type="button"
          className="button primary"
          disabled={busy}
          onClick={computeScore}
        >
          {busy
            ? t("Menghitung…", "Calculating…")
            : t("Hitung skor kredit", "Calculate credit score")}
        </button>
        {note ? <p className="notice">{note}</p> : null}
      </section>
    );
  }

  return (
    <>
      {score ? (
        <ScoreSection score={score} small={application.segment === "small"} />
      ) : null}
      {review ? (
        <CreditReviewSection applicationId={application.id} review={review} />
      ) : null}
      {note ? <p className="notice">{note}</p> : null}
    </>
  );
}

/** The ICS limit and term are micro-only; a small business is sized from its invoice. */
function ScoreSection({ score, small }: { score: ScoreView; small: boolean }) {
  const t = useT();
  return (
    <>
      <section className="panel wide" aria-labelledby="score">
        <h2 id="score">{t("Skor kredit (ICS)", "Credit score (ICS)")}</h2>
        {score.stale ? (
          <p className="notice">
            {t(
              "Skor ini dihitung dengan aturan versi lama atau bukti yang berubah.",
              "This score was calculated with an older rules version or evidence that has since changed.",
            )}
          </p>
        ) : null}
        <dl className="facts">
          <dt>{t("Peringkat", "Grade")}</dt>
          <dd>
            <span className={`grade grade-${score.grade}`}>{score.grade}</span>{" "}
            · {t("skor", "score")} {score.score}
          </dd>
          <dt>{t("Rentang keyakinan", "Confidence band")}</dt>
          <dd>
            {formatRupiah(score.confidenceBand.lower)}–
            {formatRupiah(score.confidenceBand.upper)} (
            {score.confidenceBand.label})
          </dd>
          <dt>{t("Plafon", "Limit")}</dt>
          <dd>
            {small
              ? t(
                  "70% nilai faktur, lihat bagian Pembiayaan",
                  "70% of the invoice value, see Financing",
                )
              : score.limit > 0
                ? formatRupiah(score.limit)
                : t("Tidak ada", "None")}
          </dd>
          {small ? null : (
            <>
              <dt>{t("Tenor", "Term")}</dt>
              <dd>
                {score.limit > 0
                  ? t(
                      `${score.recommendedMonths} bulan`,
                      `${score.recommendedMonths} months`,
                    )
                  : "–"}
              </dd>
            </>
          )}
          <dt>{t("Rekomendasi", "Recommendation")}</dt>
          <dd>
            {t(
              RECOMMENDATION_LABEL[score.recommendation] ?? {
                id: score.recommendation,
                en: score.recommendation,
              },
            )}
          </dd>
          <dt>{t("Review manual", "Manual review")}</dt>
          <dd>
            {score.needsManualReview
              ? t("Perlu", "Needed")
              : t("Tidak perlu", "Not needed")}
          </dd>
        </dl>
      </section>

      <section aria-labelledby="sub">
        <h2 id="sub">{t("Sub-skor", "Sub-scores")}</h2>
        <ul className="bars">
          {Object.entries(score.subscores).map(([key, value]) => (
            <li key={key}>
              <span>{t(SUBSCORE_LABEL[key] ?? { id: key, en: key })}</span>
              <progress max={100} value={value} />
              <span>{value}</span>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="why">
        <h2 id="why">{t("Alasan", "Reasons")}</h2>
        {score.reasons.length === 0 ? (
          <p className="muted">{t("Tidak ada catatan.", "No notes.")}</p>
        ) : (
          <ul className="reasons">
            {score.reasons.map((reason) => (
              <li key={reason.code}>{reason.message}</li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}

function CreditReviewSection({
  applicationId,
  review,
}: {
  applicationId: string;
  review: CreditReviewView;
}) {
  const t = useT();
  const call = useApi();
  const [note, setNote] = useState("");
  const [overrideReason, setOverrideReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [signed, setSigned] = useState<{
    id: string;
    signatureHash: string;
  } | null>(null);

  const needsOverride = review.flags.some((flag) => OVERRIDE_FLAGS.has(flag));
  const overrideTooShort =
    needsOverride && overrideReason.trim().length < MIN_OVERRIDE_REASON;
  const { dsr } = review;

  const sign = async () => {
    setBusy(true);
    setError(null);
    try {
      setSigned(
        await call(`/applications/${applicationId}/credit-review`, {
          body: {
            note: note.trim(),
            ...(needsOverride ? { overrideReason: overrideReason.trim() } : {}),
          },
        }),
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <section aria-labelledby="credit">
        <h2 id="credit">{t("Review kredit", "Credit review")}</h2>
        <p className="muted">
          {t(
            "Data iDeb dan debit cicilan hanya untuk petugas, dan tidak ikut memengaruhi skor ICS. Setiap pembukaan halaman ini dicatat di audit log.",
            "iDeb data and installment debits are for officers only and don't affect the ICS score. Every time this page is opened is recorded in the audit log.",
          )}
        </p>

        <dl className="facts">
          <dt>{t("DSR", "DSR")}</dt>
          <dd>
            <strong className={dsr.dsrBps > dsr.limitBps ? "error" : undefined}>
              {formatBps(dsr.dsrBps)}
            </strong>{" "}
            ({t("batas", "limit")} {formatBps(dsr.limitBps)})
          </dd>
          <dt>{t("Cicilan lama / bulan", "Existing installments / month")}</dt>
          <dd>{formatRupiah(dsr.existingMonthly)}</dd>
          <dt>{t("Cicilan baru / bulan", "New installments / month")}</dt>
          <dd>{formatRupiah(dsr.newMonthly)}</dd>
          <dt>{t("Pendapatan / bulan", "Income / month")}</dt>
          <dd>
            {formatRupiah(dsr.incomeMonthly)} ({t("batas bawah", "lower bound")}
            )
          </dd>
        </dl>

        {review.flags.length > 0 ? (
          <ul className="reasons flags">
            {review.flags.map((flag) => (
              <li key={flag}>
                ⚠ {t(FLAG_LABEL[flag] ?? { id: flag, en: flag })}
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">
            {t("Tidak ada catatan risiko.", "No risk notes.")}
          </p>
        )}

        <h3>{t("Laporan iDeb", "iDeb report")}</h3>
        {review.ideb.length === 0 ? (
          <p className="muted">
            {t("Belum ada laporan iDeb.", "No iDeb report yet.")}
          </p>
        ) : (
          review.ideb.map((report) => (
            <div key={report.createdAt} className="table-wrap">
              <p className="muted">
                {report.verified
                  ? t("Terverifikasi (zkTLS)", "Verified (zkTLS)")
                  : t("Unggahan", "Upload")}{" "}
                · {formatDateIso(report.createdAt)}
              </p>
              {report.facilities.length === 0 ? (
                <p className="muted">
                  {t("Tidak ada fasilitas kredit.", "No credit facilities.")}
                </p>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>{t("Pemberi", "Lender")}</th>
                      <th>{t("Jenis", "Type")}</th>
                      <th>{t("Outstanding", "Outstanding")}</th>
                      <th>{t("Kol.", "Coll.")}</th>
                      <th>{t("Tunggakan", "Arrears")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.facilities.map((facility) => (
                      <tr
                        key={`${facility.lender}-${facility.type}-${facility.outstanding}-${facility.collectibility}-${facility.daysPastDue}`}
                      >
                        <td>{facility.lender}</td>
                        <td>{facility.type}</td>
                        <td>{formatRupiah(facility.outstanding)}</td>
                        <td>{facility.collectibility}</td>
                        <td>{facility.daysPastDue} hari</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          ))
        )}

        <h3>
          {t(
            "Debit cicilan di mutasi bank",
            "Installment debits in the bank statement",
          )}
        </h3>
        {review.observations.length === 0 ? (
          <p className="muted">
            {t(
              "Tidak ada transaksi pinjaman yang terlihat.",
              "No loan transactions visible.",
            )}
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t("Tanggal", "Date")}</th>
                  <th>{t("Pihak", "Party")}</th>
                  <th>{t("Arah", "Direction")}</th>
                  <th>{t("Jumlah", "Amount")}</th>
                </tr>
              </thead>
              <tbody>
                {review.observations.map((row) => (
                  <tr
                    key={`${row.date}-${row.direction}-${row.amount}-${row.counterpartyName}-${row.description}`}
                  >
                    <td>{row.date}</td>
                    <td>{row.counterpartyName}</td>
                    <td>
                      {row.direction === "out"
                        ? t("Keluar", "Out")
                        : t("Masuk", "In")}
                    </td>
                    <td>{formatRupiah(row.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-labelledby="sign">
        <h2 id="sign">Tanda tangani review</h2>
        {signed ? (
          <div className="notice" role="status">
            {t("Review ditandatangani.", "Review signed.")}
            <dl className="facts">
              <dt>{t("ID review", "Review ID")}</dt>
              <dd>
                <code>{signed.id}</code>
              </dd>
              <dt>{t("Hash tanda tangan", "Signature hash")}</dt>
              <dd>
                <code>{signed.signatureHash}</code>
              </dd>
            </dl>
          </div>
        ) : (
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              sign();
            }}
          >
            <label>
              {t("Catatan petugas", "Officer's notes")}
              <textarea
                required
                maxLength={2000}
                rows={4}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder={t(
                  "Hasil kunjungan, kesimpulan, rekomendasi…",
                  "Visit findings, conclusion, recommendation…",
                )}
              />
            </label>
            {needsOverride ? (
              <label>
                {t("Alasan pengecualian", "Reason for the exception")}
                <textarea
                  required
                  maxLength={2000}
                  rows={3}
                  value={overrideReason}
                  onChange={(event) => setOverrideReason(event.target.value)}
                  aria-describedby="override-hint"
                />
                <span
                  id="override-hint"
                  className={overrideTooShort ? "error" : "muted"}
                >
                  {t(
                    `Wajib karena ada catatan risiko di atas. Minimal ${MIN_OVERRIDE_REASON} karakter.`,
                    `Required because of the risk notes above. At least ${MIN_OVERRIDE_REASON} characters.`,
                  )}
                </span>
              </label>
            ) : null}
            <button
              type="submit"
              className="button primary"
              disabled={busy || note.trim().length === 0 || overrideTooShort}
            >
              {busy
                ? t("Menandatangani…", "Signing…")
                : t("Tanda tangani review", "Sign the review")}
            </button>
            {error ? (
              <p className="error" role="alert">
                {error}
              </p>
            ) : null}
          </form>
        )}
      </section>
    </>
  );
}
