"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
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
  if (!application) return <Loading label="Memuat pengajuan…" lines={4} />;

  const isOfficer = role === "koperasi_officer";

  return (
    <>
      <header className="hero compact">
        <BackLink />
        <h1>{formatRupiah(application.amount)}</h1>
        <p className="lead">
          {application.purpose} ·{" "}
          {application.segment === "small"
            ? `${application.tenorDays ?? application.tenorWeeks * 7} hari`
            : `${application.tenorWeeks} minggu`}
        </p>
      </header>

      <section className="panel wide">
        <dl className="facts">
          <dt>Ref pengajuan</dt>
          <dd>
            <code>{application.applicationRef}</code>
          </dd>
          <dt>Tanggal</dt>
          <dd>{application.applicationDate}</dd>
          <dt>Status</dt>
          <dd>{statusLabel(application.status)}</dd>
          <dt>Peranmu</dt>
          <dd>{role ? (ROLE_LABEL[role] ?? role) : "–"}</dd>
        </dl>
      </section>

      <FinancingActions applicationId={application.id} role={role} />

      {isOfficer ? (
        <OfficerReview application={application} />
      ) : (
        <p className="notice">
          Skor kredit dan review kredit hanya dibuka untuk petugas koperasi
          (bukan pemohonnya sendiri).
        </p>
      )}
    </>
  );
}

function BackLink() {
  return (
    <p className="backlink">
      <Link href="/koperasi">← Semua pengajuan</Link>
    </p>
  );
}

function OfficerReview({ application }: { application: ApplicationView }) {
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

  if (state === "loading") return <p className="muted">Memuat skor…</p>;

  if (state === "unscored") {
    return (
      <section className="panel">
        <h2>Skor kredit</h2>
        <p className="muted">
          Pengajuan ini belum dinilai. Skor dihitung dari bukti arus kas yang
          sudah dikirim pemohon.
        </p>
        <button
          type="button"
          className="button primary"
          disabled={busy}
          onClick={computeScore}
        >
          {busy ? "Menghitung…" : "Hitung skor kredit"}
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
  return (
    <>
      <section className="panel wide" aria-labelledby="score">
        <h2 id="score">Skor kredit (ICS)</h2>
        {score.stale ? (
          <p className="notice">
            Skor ini dihitung dengan aturan versi lama atau bukti yang berubah.
          </p>
        ) : null}
        <dl className="facts">
          <dt>Peringkat</dt>
          <dd>
            <span className={`grade grade-${score.grade}`}>{score.grade}</span>{" "}
            · skor {score.score}
          </dd>
          <dt>Rentang keyakinan</dt>
          <dd>
            {formatRupiah(score.confidenceBand.lower)}–
            {formatRupiah(score.confidenceBand.upper)} (
            {score.confidenceBand.label})
          </dd>
          <dt>Plafon</dt>
          <dd>
            {small
              ? "70% nilai faktur, lihat bagian Pembiayaan"
              : score.limit > 0
                ? formatRupiah(score.limit)
                : "Tidak ada"}
          </dd>
          {small ? null : (
            <>
              <dt>Tenor</dt>
              <dd>{score.limit > 0 ? `${score.termWeeks} minggu` : "–"}</dd>
            </>
          )}
          <dt>Rekomendasi</dt>
          <dd>
            {RECOMMENDATION_LABEL[score.recommendation] ?? score.recommendation}
          </dd>
          <dt>Review manual</dt>
          <dd>{score.needsManualReview ? "Perlu" : "Tidak perlu"}</dd>
        </dl>
      </section>

      <section aria-labelledby="sub">
        <h2 id="sub">Sub-skor</h2>
        <ul className="bars">
          {Object.entries(score.subscores).map(([key, value]) => (
            <li key={key}>
              <span>{SUBSCORE_LABEL[key] ?? key}</span>
              <progress max={100} value={value} />
              <span>{value}</span>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="why">
        <h2 id="why">Alasan</h2>
        {score.reasons.length === 0 ? (
          <p className="muted">Tidak ada catatan.</p>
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
        <h2 id="credit">Review kredit</h2>
        <p className="muted">
          Data iDeb dan debit cicilan hanya untuk petugas, dan tidak ikut
          memengaruhi skor ICS. Setiap pembukaan halaman ini dicatat di audit
          log.
        </p>

        <dl className="facts">
          <dt>DSR</dt>
          <dd>
            <strong className={dsr.dsrBps > dsr.limitBps ? "error" : undefined}>
              {formatBps(dsr.dsrBps)}
            </strong>{" "}
            (batas {formatBps(dsr.limitBps)})
          </dd>
          <dt>Cicilan lama / bulan</dt>
          <dd>{formatRupiah(dsr.existingMonthly)}</dd>
          <dt>Cicilan baru / bulan</dt>
          <dd>{formatRupiah(dsr.newMonthly)}</dd>
          <dt>Pendapatan / bulan</dt>
          <dd>{formatRupiah(dsr.incomeMonthly)} (batas bawah)</dd>
        </dl>

        {review.flags.length > 0 ? (
          <ul className="reasons flags">
            {review.flags.map((flag) => (
              <li key={flag}>⚠ {FLAG_LABEL[flag] ?? flag}</li>
            ))}
          </ul>
        ) : (
          <p className="muted">Tidak ada catatan risiko.</p>
        )}

        <h3>Laporan iDeb</h3>
        {review.ideb.length === 0 ? (
          <p className="muted">Belum ada laporan iDeb.</p>
        ) : (
          review.ideb.map((report) => (
            <div key={report.createdAt} className="table-wrap">
              <p className="muted">
                {report.verified ? "Terverifikasi (zkTLS)" : "Unggahan"} ·{" "}
                {formatDateIso(report.createdAt)}
              </p>
              {report.facilities.length === 0 ? (
                <p className="muted">Tidak ada fasilitas kredit.</p>
              ) : (
                <table>
                  <thead>
                    <tr>
                      <th>Pemberi</th>
                      <th>Jenis</th>
                      <th>Outstanding</th>
                      <th>Kol.</th>
                      <th>Tunggakan</th>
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

        <h3>Debit cicilan di mutasi bank</h3>
        {review.observations.length === 0 ? (
          <p className="muted">Tidak ada transaksi pinjaman yang terlihat.</p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Tanggal</th>
                  <th>Pihak</th>
                  <th>Arah</th>
                  <th>Jumlah</th>
                </tr>
              </thead>
              <tbody>
                {review.observations.map((row) => (
                  <tr
                    key={`${row.date}-${row.direction}-${row.amount}-${row.counterpartyName}-${row.description}`}
                  >
                    <td>{row.date}</td>
                    <td>{row.counterpartyName}</td>
                    <td>{row.direction === "out" ? "Keluar" : "Masuk"}</td>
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
            Review ditandatangani.
            <dl className="facts">
              <dt>ID review</dt>
              <dd>
                <code>{signed.id}</code>
              </dd>
              <dt>Hash tanda tangan</dt>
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
              Catatan petugas
              <textarea
                required
                maxLength={2000}
                rows={4}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder="Hasil kunjungan, kesimpulan, rekomendasi…"
              />
            </label>
            {needsOverride ? (
              <label>
                Alasan pengecualian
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
                  Wajib karena ada catatan risiko di atas. Minimal{" "}
                  {MIN_OVERRIDE_REASON} karakter.
                </span>
              </label>
            ) : null}
            <button
              type="submit"
              className="button primary"
              disabled={busy || note.trim().length === 0 || overrideTooShort}
            >
              {busy ? "Menandatangani…" : "Tanda tangani review"}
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
