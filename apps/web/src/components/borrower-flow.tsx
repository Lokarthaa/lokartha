"use client";

import { PERSONA_IDS, type PersonaId } from "@lokartha/shared";
import { usePrivy } from "@privy-io/react-auth";
import Image from "next/image";
import QRCode from "qrcode";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ApiError,
  type ApplicationView,
  type ConsentView,
  demoProof,
  errorMessage,
  type FinancingView,
  type KoperasiSummary,
  type LendingParams,
  type Me,
  type NeobankView,
  type PayoutAccountView,
  type QrisView,
  type ScoreView,
} from "@/lib/api";
import { PERSONA_LABELS } from "@/lib/applications";
import {
  formatDateIso,
  NEOBANK_KIND_LABEL,
  RECOMMENDATION_LABEL,
  SUBSCORE_LABEL,
} from "@/lib/labels";
import {
  formatBps,
  formatRupiah,
  SEGMENT_LABEL,
  SEGMENT_PARAMS,
  type Segment,
  simulate,
  validatePrincipal,
} from "@/lib/loan";
import { type ApiCall, useApi } from "@/lib/use-api";
import { AuthPanel } from "./auth-panel";
import { Loading } from "./loading";
import { LoanDetail } from "./loan-detail";

const PERSONA_KEY = "lokartha.persona";
const CLOSED = new Set(["repaid", "rejected", "defaulted"]);

const PROOFS = [
  {
    service: "bank",
    kind: "bank",
    label: "Mutasi rekening bank",
    required: true,
  },
  {
    service: "qris",
    kind: "qris",
    label: "Settlement QRIS / kasir",
    required: false,
  },
  { service: "hr", kind: "payroll", label: "Slip gaji", required: false },
  {
    service: "ideb",
    kind: "ideb",
    label: "Laporan iDeb (SLIK)",
    required: false,
  },
] as const;

type Run = (label: string, action: () => Promise<void>) => Promise<void>;

interface Loaded {
  me: Me;
  params: LendingParams;
  koperasi: KoperasiSummary[];
  borrower: Me["memberships"][number] | undefined;
  pending: Me["memberships"][number] | undefined;
  kycStatus?: string;
  consents: ConsentView[];
  application: ApplicationView | undefined;
  financing: FinancingView | null;
}

export function BorrowerFlow() {
  const { ready, authenticated } = usePrivy();
  if (!ready) return <Loading label="Menyiapkan sesi…" />;
  if (!authenticated) {
    return (
      <>
        <Intro />
        <AuthPanel />
      </>
    );
  }
  return <BorrowerJourney />;
}

function Intro() {
  return (
    <header className="hero compact">
      <h1>Pinjaman saya</h1>
      <p className="lead">
        Daftar ke koperasi, verifikasi identitas, buktikan arus kas, lalu ajukan
        pinjaman mikro (Rp2–25 juta) atau pembiayaan faktur usaha kecil
        (Rp25–150 juta). Bunga 9–12% per tahun.
      </p>
    </header>
  );
}

function BorrowerJourney() {
  const call = useApi();
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [persona, setPersona] = useState<PersonaId>(PERSONA_IDS[0]);
  const [newApplication, setNewApplication] = useState(false);

  useEffect(() => {
    const stored = window.localStorage.getItem(PERSONA_KEY);
    if (stored && (PERSONA_IDS as readonly string[]).includes(stored)) {
      setPersona(stored as PersonaId);
    }
  }, []);

  const refresh = useCallback(async () => {
    const [me, lending] = await Promise.all([
      call<Me>("/me"),
      call<LendingParams>("/lending/params"),
    ]);
    const { koperasi } = await call<{ koperasi: KoperasiSummary[] }>(
      "/koperasi",
    );
    const borrower = me.memberships.find(
      (row) => row.role === "borrower" && row.status === "active",
    );
    const pending = me.memberships.find(
      (row) => row.role === "borrower" && row.status === "pending",
    );
    let kycStatus: string | undefined;
    let consents: ConsentView[] = [];
    let application: ApplicationView | undefined;
    let financing: FinancingView | null = null;
    if (borrower) {
      kycStatus = (
        await call<{ status: string }>(`/kyc?koperasiId=${borrower.koperasiId}`)
      ).status;
      consents = (await call<ConsentView[]>("/consents")).filter(
        (consent) =>
          consent.revokedAt === null &&
          consent.koperasiId === borrower.koperasiId,
      );
      application = (await call<ApplicationView[]>("/applications")).find(
        (row) => row.koperasiId === borrower.koperasiId,
      );
      if (application) {
        financing = await call<FinancingView>(
          `/applications/${application.id}/financing`,
        );
      }
    }
    setData({
      me,
      params: lending,
      koperasi,
      borrower,
      pending,
      kycStatus,
      consents,
      application,
      financing,
    });
  }, [call]);

  useEffect(() => {
    refresh().catch((cause) => setError(errorMessage(cause)));
  }, [refresh]);

  const run = useCallback<Run>(
    async (label, action) => {
      setBusy(label);
      setError(null);
      try {
        await action();
        await refresh();
      } catch (cause) {
        setError(errorMessage(cause));
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  if (error && !data) {
    return (
      <p className="notice error" role="alert">
        {error}
      </p>
    );
  }
  if (!data) return <Loading label="Memuat data pemohon…" lines={4} />;

  const chosen = data.borrower;
  const consents = new Set(data.consents.map((consent) => consent.kind));
  const consented =
    consents.has("cashflow_scoring") && consents.has("credit_history_review");
  const loan = data.financing?.loan ?? null;
  const closed = loan !== null && CLOSED.has(loan.status);
  const showApplication =
    data.application !== undefined && !(closed && newApplication);
  const canApply =
    chosen !== undefined &&
    data.kycStatus === "verified" &&
    consented &&
    (data.application === undefined || (closed && newApplication));
  const integrations = data.params.integrations;

  return (
    <>
      <Intro />
      <Steps
        done={[
          true,
          chosen !== undefined,
          data.kycStatus === "verified",
          consented,
          data.application !== undefined,
          loan?.status === "active" || loan?.status === "repaid",
        ]}
      />

      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}

      {!chosen && data.pending ? (
        <section className="panel">
          <h2>Menunggu persetujuan koperasi</h2>
          <p className="muted">
            Permintaan keanggotaanmu di{" "}
            <strong>{data.pending.koperasiSlug}</strong> menunggu manajer
            koperasi.
          </p>
          <button
            type="button"
            className="button"
            onClick={() => run("refresh", async () => {})}
            disabled={busy !== null}
          >
            {busy === "refresh" ? "Memeriksa…" : "Periksa lagi"}
          </button>
        </section>
      ) : null}

      {!chosen && !data.pending ? (
        <MembershipForm
          koperasi={data.koperasi}
          busy={busy === "membership"}
          onSubmit={(body) =>
            run("membership", async () => {
              await call("/memberships", { body });
            })
          }
        />
      ) : null}

      {chosen && data.kycStatus === "pending" ? (
        <section className="panel">
          <h2>Menunggu hasil Didit…</h2>
          <p className="muted">
            Selesaikan verifikasi identitas di tab Didit. Hasilnya masuk lewat
            webhook, biasanya dalam satu menit.
          </p>
          <button
            type="button"
            className="button"
            onClick={() => run("refresh", async () => {})}
            disabled={busy !== null}
          >
            {busy === "refresh" ? "Memeriksa…" : "Periksa lagi"}
          </button>
        </section>
      ) : null}

      {chosen &&
      data.kycStatus !== "verified" &&
      data.kycStatus !== "pending" ? (
        <KycForm
          didit={integrations.didit}
          busy={busy === "kyc"}
          busyDidit={busy === "didit"}
          onDidit={() =>
            run("didit", async () => {
              const session = await call<{ url: string }>(
                "/kyc/didit/session",
                { body: { koperasiId: chosen.koperasiId } },
              );
              window.location.href = session.url;
            })
          }
          persona={persona}
          onPersona={(value) => {
            setPersona(value);
            window.localStorage.setItem(PERSONA_KEY, value);
          }}
          onSubmit={() =>
            run("kyc", async () => {
              const form = new FormData();
              form.append("fixtureId", persona);
              form.append("koperasiId", chosen.koperasiId);
              form.append(
                "ktp",
                new File([await swatch("#b9d4c6")], "ktp.png", {
                  type: "image/png",
                }),
              );
              form.append(
                "selfie",
                new File([await swatch("#d6c6b9")], "selfie.png", {
                  type: "image/png",
                }),
              );
              await call("/kyc", { form });
            })
          }
        />
      ) : null}

      {chosen && data.kycStatus === "verified" ? (
        <LegalForm koperasiId={chosen.koperasiId} run={run} busy={busy} />
      ) : null}

      {chosen && data.kycStatus === "verified" && integrations.xendit ? (
        <PayoutAccountPanel
          koperasiId={chosen.koperasiId}
          payoutBanks={data.params.payoutBanks}
          highlight={loan?.status === "awaiting_funding"}
          busy={busy}
          run={run}
        />
      ) : null}

      {chosen && data.kycStatus === "verified" && !consented ? (
        <ConsentForm
          missing={["cashflow_scoring", "credit_history_review"].filter(
            (kind) => !consents.has(kind),
          )}
          busy={busy === "consent"}
          onGrant={(kind) =>
            run("consent", async () => {
              await call("/consents", {
                body: {
                  koperasiId: chosen.koperasiId,
                  kind,
                  textVersion: "prd-v1",
                  scope:
                    kind === "cashflow_scoring"
                      ? {
                          sources: ["bank", "qris", "payroll"],
                          periodDays: 90,
                          purpose:
                            "Penilaian kelayakan kredit dari arus kas usaha.",
                          retentionDays: 365,
                        }
                      : {
                          sources: ["ideb"],
                          periodDays: 90,
                          purpose:
                            "Pengecekan silang riwayat kredit (SLIK/FDC).",
                          retentionDays: 365,
                        },
                },
              });
            })
          }
        />
      ) : null}

      {chosen && data.consents.length > 0 ? (
        <ActiveConsents
          consents={data.consents}
          busy={busy}
          onRevoke={(id) =>
            run(`revoke:${id}`, async () => {
              await call(`/consents/${id}`, { method: "DELETE" });
            })
          }
        />
      ) : null}

      {canApply && chosen ? (
        <ApplicationForm
          busy={busy === "application"}
          onSubmit={(body) =>
            run("application", async () => {
              await call("/applications", {
                body: { ...body, koperasiId: chosen.koperasiId },
              });
              setNewApplication(false);
            })
          }
        />
      ) : null}

      {showApplication && data.application ? (
        <ApplicationPanel
          application={data.application}
          financing={data.financing}
          params={data.params}
          persona={persona}
          busy={busy}
          run={run}
          onNew={() => setNewApplication(true)}
        />
      ) : null}

      {chosen && !integrations.xendit ? (
        <NeobankPanel busy={busy} run={run} />
      ) : null}
      {chosen &&
      integrations.xendit &&
      data.params.demoTools &&
      loan?.status === "active" ? (
        <NeobankPanel busy={busy} run={run} splitOnly />
      ) : null}

      <p className="muted small">
        ID akun: <code>{data.me.id}</code>
      </p>
    </>
  );
}

const STEP_LABELS = [
  "Masuk",
  "Anggota koperasi",
  "eKYC & legalitas",
  "Persetujuan data",
  "Pengajuan & bukti",
  "Dana cair",
];

function Steps({ done }: { done: boolean[] }) {
  return (
    <ol className="stepper">
      {STEP_LABELS.map((label, index) => (
        <li key={label} className={done[index] ? "done" : undefined}>
          {label}
        </li>
      ))}
    </ol>
  );
}

function MembershipForm({
  koperasi,
  busy,
  onSubmit,
}: {
  koperasi: KoperasiSummary[];
  busy: boolean;
  onSubmit: (body: unknown) => void;
}) {
  const [koperasiId, setKoperasiId] = useState(koperasi[0]?.id ?? "");
  const [businessName, setBusinessName] = useState("");
  const [businessType, setBusinessType] = useState("Warung kelontong");
  const [address, setAddress] = useState("");

  if (koperasi.length === 0) {
    return (
      <section className="panel">
        <h2>Belum ada koperasi mitra</h2>
        <p className="muted">Minta admin membuat koperasi lebih dulu.</p>
      </section>
    );
  }

  return (
    <section className="panel">
      <h2>Daftar anggota koperasi</h2>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit({
            koperasiId,
            businessProfile: { businessName, businessType, address },
          });
        }}
      >
        <label>
          Koperasi mitra
          <select
            value={koperasiId}
            onChange={(e) => setKoperasiId(e.target.value)}
          >
            {koperasi.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Nama usaha
          <input
            required
            value={businessName}
            onChange={(e) => setBusinessName(e.target.value)}
            placeholder="Warung Bu Sari"
          />
        </label>
        <label>
          Jenis usaha
          <input
            required
            value={businessType}
            onChange={(e) => setBusinessType(e.target.value)}
          />
        </label>
        <label>
          Alamat usaha
          <input
            required
            value={address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder="Jl. Contoh No. 1, Bandung"
          />
        </label>
        <button type="submit" className="button primary" disabled={busy}>
          {busy ? "Mengirim…" : "Minta jadi anggota"}
        </button>
      </form>
    </section>
  );
}

function KycForm({
  didit,
  persona,
  onPersona,
  busy,
  busyDidit,
  onDidit,
  onSubmit,
}: {
  didit: boolean;
  persona: PersonaId;
  onPersona: (value: PersonaId) => void;
  busy: boolean;
  busyDidit: boolean;
  onDidit: () => void;
  onSubmit: () => void;
}) {
  return (
    <section className="panel">
      <h2>Verifikasi identitas (e-KTP & swafoto)</h2>
      {didit ? (
        <>
          <p className="muted">
            Verifikasi dilakukan oleh Didit: unggah e-KTP dan swafoto di tab
            yang terbuka. Hasilnya masuk otomatis setelah selesai.
          </p>
          <div className="actions">
            <button
              type="button"
              className="button primary"
              disabled={busyDidit || busy}
              onClick={onDidit}
            >
              {busyDidit ? "Membuka Didit…" : "Verifikasi dengan Didit"}
            </button>
          </div>
        </>
      ) : null}

      <details className="inline-panel" open={!didit}>
        <summary>
          <strong>Mode demo (persona sintetis)</strong>
        </summary>
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit();
          }}
        >
          <label>
            Persona
            <select
              value={persona}
              onChange={(e) => onPersona(e.target.value as PersonaId)}
            >
              {PERSONA_IDS.map((id) => (
                <option key={id} value={id}>
                  {PERSONA_LABELS[id]}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="button" disabled={busy}>
            {busy ? "Memverifikasi…" : "Verifikasi identitas"}
          </button>
          <span className="muted">
            Gambar KTP dan swafoto dibuat di browser; hanya hasil verifikasi
            yang disimpan.
          </span>
        </form>
      </details>
    </section>
  );
}

/** A payout account the borrower filled in (Xendit); bank and last four only. */
function PayoutAccountPanel({
  koperasiId,
  payoutBanks,
  highlight,
  busy,
  run,
}: {
  koperasiId: string;
  payoutBanks: Array<{ code: string; name: string }>;
  highlight: boolean;
  busy: string | null;
  run: Run;
}) {
  const call = useApi();
  const [account, setAccount] = useState<PayoutAccountView | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [bank, setBank] = useState(payoutBanks[0]?.code ?? "");
  const [accountNumber, setAccountNumber] = useState("");
  const [accountHolder, setAccountHolder] = useState("");

  const load = useCallback(
    () =>
      call<PayoutAccountView | null>(
        `/me/payout-account?koperasiId=${koperasiId}`,
      )
        .then(setAccount)
        .catch(() => {})
        .finally(() => setLoaded(true)),
    [call, koperasiId],
  );
  useEffect(() => {
    load();
  }, [load]);

  const digits = accountNumber.replace(/\D/g, "");
  const numberValid = digits.length >= 7 && digits.length <= 17;
  const bankName =
    payoutBanks.find((row) => row.code === account?.bank)?.name ??
    account?.bank;

  return (
    <section
      className={highlight ? "panel wide highlight" : "panel wide"}
      aria-labelledby="payout"
    >
      <h2 id="payout">Rekening pencairan</h2>
      {highlight ? (
        <p className="notice">
          Pinjamanmu disetujui dan menunggu pencairan. Isi rekening supaya dana
          bisa ditransfer.
        </p>
      ) : null}
      {loaded && account ? (
        <p className="muted">
          Tersimpan: <strong>{bankName}</strong> · {account.accountHolder} ·
          •••• {account.accountLast4}{" "}
          <button
            type="button"
            className="button small"
            disabled={busy !== null}
            onClick={() => {
              setAccount(null);
              setBank(payoutBanks[0]?.code ?? "");
            }}
          >
            Ubah
          </button>
        </p>
      ) : null}
      {loaded && !account ? (
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            run("payout", async () => {
              await call("/me/payout-account", {
                body: {
                  koperasiId,
                  bank,
                  accountNumber: digits,
                  accountHolder,
                },
              });
              await load();
            });
          }}
        >
          <label>
            Bank
            <select value={bank} onChange={(e) => setBank(e.target.value)}>
              {payoutBanks.map((row) => (
                <option key={row.code} value={row.code}>
                  {row.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Nomor rekening (7–17 digit)
            <input
              inputMode="numeric"
              value={accountNumber}
              onChange={(e) => setAccountNumber(e.target.value)}
              aria-invalid={accountNumber !== "" && !numberValid}
            />
          </label>
          <label>
            Nama pemilik rekening
            <input
              required
              value={accountHolder}
              onChange={(e) => setAccountHolder(e.target.value)}
              placeholder="Sesuai buku tabungan"
            />
          </label>
          <button
            type="submit"
            className="button primary"
            disabled={busy !== null || !numberValid || accountHolder.length < 2}
          >
            {busy === "payout" ? "Menyimpan…" : "Simpan rekening"}
          </button>
        </form>
      ) : null}
    </section>
  );
}

async function sha256Hex(file: File): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    await file.arrayBuffer(),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

const DOC_KINDS = [
  ["nib", "NIB"],
  ["npwp", "NPWP"],
  ["akta", "Akta pendirian"],
  ["ktp_direktur", "KTP direktur"],
] as const;

/** NIB / member number (micro, §6.1) and legal documents (small, §6.2). Only file hashes leave the browser. */
function LegalForm({
  koperasiId,
  run,
  busy,
}: {
  koperasiId: string;
  run: Run;
  busy: string | null;
}) {
  const call = useApi();
  const [loaded, setLoaded] = useState(false);
  const [nib, setNib] = useState("");
  const [npwp, setNpwp] = useState("");
  const [memberNumber, setMemberNumber] = useState("");
  const [documents, setDocuments] = useState<
    Array<{ kind: string; fileName: string; sha256: string }>
  >([]);

  useEffect(() => {
    call<{
      nib: string | null;
      npwp: string | null;
      memberNumber: string | null;
      documents: typeof documents;
    }>(`/me/business-legal?koperasiId=${koperasiId}`)
      .then((row) => {
        setNib(row.nib ?? "");
        setNpwp(row.npwp ?? "");
        setMemberNumber(row.memberNumber ?? "");
        setDocuments(row.documents);
      })
      .finally(() => setLoaded(true));
  }, [call, koperasiId]);

  const saved = nib !== "" || memberNumber !== "";

  return (
    <details className="panel wide" open={loaded && !saved}>
      <summary>
        <strong>Legalitas usaha</strong>{" "}
        <span className="muted">
          {saved ? "· tersimpan" : "· NIB atau nomor anggota koperasi"}
        </span>
      </summary>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          run("legal", async () => {
            await call("/me/business-legal", {
              body: {
                koperasiId,
                ...(nib ? { nib } : {}),
                ...(npwp ? { npwp } : {}),
                ...(memberNumber ? { memberNumber } : {}),
                documents,
              },
            });
          });
        }}
      >
        <label>
          NIB (13 digit)
          <input
            value={nib}
            onChange={(e) => setNib(e.target.value.replace(/\D/g, ""))}
            inputMode="numeric"
            maxLength={13}
          />
        </label>
        <label>
          Nomor anggota koperasi
          <input
            value={memberNumber}
            onChange={(e) => setMemberNumber(e.target.value)}
          />
        </label>
        <label>
          NPWP (usaha kecil)
          <input
            value={npwp}
            onChange={(e) => setNpwp(e.target.value)}
            placeholder="00.000.000.0-000.000"
          />
        </label>
        <fieldset>
          <legend>Dokumen (usaha kecil)</legend>
          {DOC_KINDS.map(([kind, label]) => {
            const doc = documents.find((d) => d.kind === kind);
            return (
              <label key={kind} className="file-row">
                {label}
                <input
                  type="file"
                  onChange={async (event) => {
                    const file = event.target.files?.[0];
                    if (!file) return;
                    const sha256 = await sha256Hex(file);
                    setDocuments((current) => [
                      ...current.filter((d) => d.kind !== kind),
                      { kind, fileName: file.name, sha256 },
                    ]);
                  }}
                />
                {doc ? <span className="muted">✓ {doc.fileName}</span> : null}
              </label>
            );
          })}
          <span className="muted">
            Hanya sidik jari (SHA-256) dokumen yang dikirim; isinya tetap di
            perangkatmu (UU PDP).
          </span>
        </fieldset>
        <button
          type="submit"
          className="button"
          disabled={busy !== null || (nib !== "" && nib.length !== 13)}
        >
          {busy === "legal" ? "Menyimpan…" : "Simpan legalitas"}
        </button>
      </form>
    </details>
  );
}

function ConsentForm({
  missing,
  busy,
  onGrant,
}: {
  missing: string[];
  busy: boolean;
  onGrant: (kind: string) => void;
}) {
  return (
    <section className="panel">
      <h2>Persetujuan pemakaian data</h2>
      <p className="muted">
        Penarikan data lewat zkTLS butuh persetujuan eksplisitmu (UU PDP). Bisa
        dicabut kapan saja.
      </p>
      <div className="actions">
        {missing.map((kind) => (
          <button
            key={kind}
            type="button"
            className="button"
            disabled={busy}
            onClick={() => onGrant(kind)}
          >
            {kind === "cashflow_scoring"
              ? "Setujui pemakaian data arus kas"
              : "Setujui pengecekan riwayat kredit"}
          </button>
        ))}
      </div>
    </section>
  );
}

const CONSENT_LABEL: Record<string, string> = {
  cashflow_scoring: "Pemakaian data arus kas",
  credit_history_review: "Pengecekan riwayat kredit",
};

/** Granted consents, each revocable at any time (UU PDP, §8.3). */
function ActiveConsents({
  consents,
  busy,
  onRevoke,
}: {
  consents: ConsentView[];
  busy: string | null;
  onRevoke: (id: string) => void;
}) {
  return (
    <details className="panel wide">
      <summary>
        <strong>Persetujuan data aktif</strong>{" "}
        <span className="muted">· {consents.length}</span>
      </summary>
      <ul className="reasons">
        {consents.map((consent) => (
          <li key={consent.id}>
            {CONSENT_LABEL[consent.kind] ?? consent.kind} · diberikan{" "}
            {formatDateIso(consent.grantedAt)}{" "}
            <button
              type="button"
              className="button small"
              disabled={busy !== null}
              onClick={() => onRevoke(consent.id)}
            >
              {busy === `revoke:${consent.id}` ? "Mencabut…" : "Cabut"}
            </button>
          </li>
        ))}
      </ul>
      <p className="muted small">
        Setelah dicabut, datamu tidak dipakai untuk penilaian baru sampai kamu
        menyetujuinya lagi.
      </p>
    </details>
  );
}

function ApplicationForm({
  busy,
  onSubmit,
}: {
  busy: boolean;
  onSubmit: (body: {
    segment: Segment;
    amount: number;
    tenorDays: number;
    purpose: string;
  }) => void;
}) {
  const [segment, setSegment] = useState<Segment>("micro");
  const params = SEGMENT_PARAMS[segment];
  const [amount, setAmount] = useState("5000000");
  const [days, setDays] = useState(30);
  const [purpose, setPurpose] = useState("Tambah stok dagangan");
  const principal = Number(amount.replace(/\D/g, ""));
  const amountError = validatePrincipal(segment, principal);
  const tenorDays = Math.min(
    Math.max(days, params.minTenorDays),
    params.maxTenorDays,
  );
  const simulations = useMemo(
    () =>
      amountError
        ? null
        : (segment === "micro"
            ? (["A", "B", "C"] as const)
            : (["A", "B"] as const)
          ).map((grade) => ({
            grade,
            ...simulate(segment, principal, grade, tenorDays),
          })),
    [amountError, principal, segment, tenorDays],
  );

  return (
    <section className="panel wide">
      <h2>Ajukan pembiayaan</h2>
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit({ segment, amount: principal, tenorDays, purpose });
        }}
      >
        <fieldset>
          <legend>Segmen</legend>
          <div className="segmented">
            {(["micro", "small"] as const).map((value) => (
              <label
                key={value}
                className={segment === value ? "selected" : undefined}
              >
                <input
                  type="radio"
                  name="segment"
                  checked={segment === value}
                  onChange={() => {
                    setSegment(value);
                    setAmount(value === "micro" ? "5000000" : "56000000");
                    setDays(value === "micro" ? 30 : 60);
                  }}
                />
                {SEGMENT_LABEL[value]}
              </label>
            ))}
          </div>
        </fieldset>
        <label>
          {segment === "small"
            ? "Dana yang diminta (maks. 70% nilai faktur)"
            : "Jumlah pinjaman"}{" "}
          (Rp)
          <input
            inputMode="numeric"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            aria-invalid={amountError !== null}
          />
          <span className={amountError ? "error" : "muted"}>
            {amountError ??
              `${formatRupiah(params.minPrincipal)} – ${formatRupiah(params.maxPrincipal)}`}
          </span>
        </label>
        <label>
          Tenor: {tenorDays} hari
          <input
            type="range"
            min={params.minTenorDays}
            max={params.maxTenorDays}
            step={segment === "micro" ? 7 : 15}
            value={tenorDays}
            onChange={(e) => setDays(Number(e.target.value))}
          />
          <span className="muted">
            {segment === "micro"
              ? "Cicilan mingguan."
              : "Dilunasi sekali di akhir termin faktur."}
          </span>
        </label>
        <label>
          Tujuan
          <input
            required
            value={purpose}
            onChange={(e) => setPurpose(e.target.value)}
          />
        </label>

        {simulations ? (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Grade</th>
                  <th>Bunga / tahun</th>
                  <th>
                    {segment === "micro"
                      ? "Cicilan / minggu"
                      : "Bayar di akhir"}
                  </th>
                  <th>Total bunga</th>
                </tr>
              </thead>
              <tbody>
                {simulations.map((row) => (
                  <tr key={row.grade}>
                    <td>
                      <span className={`grade grade-${row.grade}`}>
                        {row.grade}
                      </span>
                    </td>
                    <td>{formatBps(row.aprBps)}</td>
                    <td>{formatRupiah(row.schedule[0]?.amount ?? 0)}</td>
                    <td>{formatRupiah(row.totalInterest)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="muted">
              Grade ditentukan dari verifikasi arus kas. A disetujui otomatis;{" "}
              {segment === "micro"
                ? "B dan C ditinjau koperasi; D ditolak."
                : "B ditinjau koperasi; C (khusus usaha mikro) dan D ditolak."}
            </p>
          </div>
        ) : null}

        <button
          type="submit"
          className="button primary"
          disabled={busy || amountError !== null}
        >
          {busy ? "Mengirim…" : "Ajukan"}
        </button>
      </form>
    </section>
  );
}

function ApplicationPanel({
  application,
  financing,
  params,
  persona,
  busy,
  run,
  onNew,
}: {
  application: ApplicationView;
  financing: FinancingView | null;
  params: LendingParams;
  persona: PersonaId;
  busy: string | null;
  run: Run;
  onNew: () => void;
}) {
  const call = useApi();
  const loan = financing?.loan ?? null;
  const small = application.segment === "small";
  const needsInvoice = small && !financing?.invoice?.verified;

  return (
    <section className="panel wide">
      <h2>Pengajuan {small ? "pembiayaan faktur" : "pinjaman mikro"}</h2>
      <dl className="facts">
        <dt>Ref</dt>
        <dd>
          <code>{application.applicationRef}</code>
        </dd>
        <dt>Diminta</dt>
        <dd>{formatRupiah(application.amount)}</dd>
        <dt>Tenor</dt>
        <dd>{application.tenorDays ?? application.tenorWeeks * 7} hari</dd>
        <dt>Tanggal</dt>
        <dd>{application.applicationDate}</dd>
      </dl>

      {small ? (
        <InvoiceForm
          applicationId={application.id}
          invoice={financing?.invoice ?? null}
          busy={busy}
          run={run}
        />
      ) : null}

      {!loan ? (
        <Proofs
          application={application}
          persona={persona}
          busy={busy}
          run={run}
          call={call}
          blocked={needsInvoice}
          reclaim={params.integrations.reclaim}
        />
      ) : (
        <>
          <h3>Status pembiayaan</h3>
          <LoanDetail loan={loan} />
          {loan.status === "under_review" ? (
            <p className="notice">
              Grade {loan.grade}: petugas koperasi akan melakukan verifikasi
              lapangan sebelum memutuskan.
            </p>
          ) : null}
          {loan.status === "awaiting_funding" ? (
            <p className="notice">
              Disetujui. Menunggu modal Junior koperasi dan likuiditas Senior
              Pool; dana cair otomatis begitu tersedia.
            </p>
          ) : null}
          {loan.status === "active" ? (
            params.integrations.xendit ? (
              <QrisPay
                loanId={loan.id}
                outstanding={loan.outstanding}
                demoTools={params.demoTools}
                busy={busy}
                run={run}
              />
            ) : (
              <PayForm
                loanId={loan.id}
                outstanding={loan.outstanding}
                busy={busy}
                run={run}
              />
            )
          ) : null}
          {CLOSED.has(loan.status) ? (
            <button type="button" className="button primary" onClick={onNew}>
              Ajukan pembiayaan baru
            </button>
          ) : null}
        </>
      )}
    </section>
  );
}

function InvoiceForm({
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
      <div className="inline-panel">
        <h3>Faktur ✓ terverifikasi</h3>
        <p className="muted">
          {invoice.number} · {invoice.offTaker} · {formatRupiah(invoice.amount)}{" "}
          · tempo {invoice.dueDays} hari
        </p>
      </div>
    );
  }

  return (
    <div className="inline-panel">
      <h3>Faktur / Purchase Order</h3>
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
        <label>
          Nomor faktur
          <input
            required
            value={number}
            onChange={(e) => setNumber(e.target.value)}
            placeholder="INV-2026-001"
          />
        </label>
        <label>
          Pihak pembayar (off-taker)
          <input
            required
            value={offTaker}
            onChange={(e) => setOffTaker(e.target.value)}
            placeholder="PT Distributor Ritel"
          />
        </label>
        <label>
          Nilai faktur (Rp)
          <input
            inputMode="numeric"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
        <label>
          Tanggal faktur
          <input
            type="date"
            value={issueDate}
            onChange={(e) => setIssueDate(e.target.value)}
          />
        </label>
        <label>
          Tempo (hari)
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
          className="button primary"
          disabled={busy !== null}
        >
          {busy === "invoice"
            ? "Memverifikasi…"
            : "Simpan & verifikasi via e-Faktur (tiruan)"}
        </button>
        <span className="muted">
          Demo: verifikasi zkTLS ke portal e-Faktur disimulasikan.
        </span>
      </form>
    </div>
  );
}

function Proofs({
  application,
  persona,
  busy,
  run,
  call,
  blocked,
  reclaim,
}: {
  application: ApplicationView;
  persona: PersonaId;
  busy: string | null;
  run: Run;
  call: ApiCall;
  blocked: boolean;
  reclaim: LendingParams["integrations"]["reclaim"];
}) {
  const { getAccessToken } = usePrivy();
  const [sent, setSent] = useState<Record<string, boolean>>({});
  const [score, setScore] = useState<ScoreView | null>(null);

  useEffect(() => {
    call<ScoreView>(`/applications/${application.id}/scores`)
      .then(setScore)
      .catch(() => {});
  }, [application.id, call]);

  const startReclaim = (kind: string) =>
    run(`reclaim:${kind}`, async () => {
      const session = await call<{ requestUrl: string }>(
        `/applications/${application.id}/reclaim`,
        { body: { kind } },
      );
      window.open(session.requestUrl, "_blank", "noopener");
    });

  const sendProof = (service: string) =>
    run(`proof:${service}`, async () => {
      const token = await getAccessToken();
      if (!token) throw new Error("Sesi kedaluwarsa. Masuk ulang.");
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

  const usesReclaim = PROOFS.some((proof) => reclaim[proof.kind]);

  const computeScore = () =>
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
    <>
      <h3>Buktikan arus kas (zkTLS)</h3>
      <p className="muted">
        {usesReclaim
          ? "Verifikasi dilakukan lewat Reclaim di tab baru. Rekening bank wajib."
          : `Masuk ke layanan tiruan sebagai persona ${PERSONA_LABELS[persona]}; bukti ditandatangani tanpa membagikan kata sandi. Rekening bank wajib.`}
      </p>
      <div className="actions">
        {PROOFS.map((proof) =>
          reclaim[proof.kind] ? (
            <button
              key={proof.service}
              type="button"
              className="button"
              disabled={busy !== null}
              onClick={() => startReclaim(proof.kind)}
            >
              Verifikasi {proof.label} via Reclaim
              {proof.required ? " *" : ""}
            </button>
          ) : (
            <button
              key={proof.service}
              type="button"
              className="button"
              disabled={busy !== null}
              onClick={() => sendProof(proof.service)}
            >
              {sent[proof.service] ? "✓ " : ""}
              {proof.label}
              {proof.required ? " *" : ""}
            </button>
          ),
        )}
      </div>
      {usesReclaim ? (
        <div className="actions">
          <button
            type="button"
            className="button"
            disabled={busy !== null}
            onClick={() => run("refresh", async () => {})}
          >
            {busy === "refresh" ? "Memeriksa…" : "Periksa lagi"}
          </button>
          <span className="muted">
            Selesaikan di Reclaim, lalu kembali dan tekan Periksa lagi.
          </span>
        </div>
      ) : null}
      {blocked ? (
        <p className="notice">
          Verifikasi faktur dulu sebelum menghitung skor.
        </p>
      ) : null}
      <button
        type="button"
        className="button primary"
        disabled={busy !== null || blocked}
        onClick={computeScore}
      >
        {busy === "score" ? "Menghitung…" : "Hitung skor ICS & ajukan"}
      </button>
      {score ? <ScoreCard score={score} /> : null}
    </>
  );
}

function ScoreCard({ score }: { score: ScoreView }) {
  return (
    <div className="summary">
      <h3>Skor ICS</h3>
      <dl className="facts">
        <dt>Peringkat</dt>
        <dd>
          <span className={`grade grade-${score.grade}`}>{score.grade}</span> ·
          skor {score.score}
        </dd>
        <dt>Rekomendasi</dt>
        <dd>
          {RECOMMENDATION_LABEL[score.recommendation] ?? score.recommendation}
        </dd>
      </dl>
      <ul className="bars">
        {Object.entries(score.subscores).map(([key, value]) => (
          <li key={key}>
            <span>{SUBSCORE_LABEL[key] ?? key}</span>
            <progress max={100} value={value} />
            <span>{value}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** QRIS payment through Xendit: create a dynamic QR, then wait for the webhook. */
function QrisPay({
  loanId,
  outstanding,
  demoTools,
  busy,
  run,
}: {
  loanId: string;
  outstanding: number;
  demoTools: boolean;
  busy: string | null;
  run: Run;
}) {
  const call = useApi();
  const [amount, setAmount] = useState(String(outstanding));
  const [qr, setQr] = useState<QrisView | null>(null);
  const [image, setImage] = useState<string | null>(null);
  const value = Number(amount.replace(/\D/g, "")) || 0;

  const create = () =>
    run("qris", async () => {
      const view = await call<QrisView>(`/loans/${loanId}/qris`, {
        body: { amount: value },
      });
      setQr(view);
      setImage(await QRCode.toDataURL(view.qrString));
    });

  const simulate = () =>
    run("qris-sim", async () => {
      if (!qr) return;
      await call(`/demo/qris/${encodeURIComponent(qr.referenceId)}/simulate`, {
        body: {},
      });
      // The Xendit test-mode callback lands asynchronously; give it a moment.
      await new Promise((resolve) => setTimeout(resolve, 3000));
    });

  return (
    <div className="inline-panel">
      <h3>Bayar via QRIS</h3>
      {qr && image ? (
        <>
          <Image
            className="qr"
            src={image}
            alt="Kode QRIS pembayaran cicilan"
            width={240}
            height={240}
            unoptimized
          />
          <p className="muted">
            Scan dengan aplikasi bank/e-wallet. Nominal{" "}
            {formatRupiah(qr.amount)}. Berlaku untuk satu pembayaran.
          </p>
          <div className="actions">
            <button
              type="button"
              className="button primary"
              disabled={busy !== null}
              onClick={() => run("refresh", async () => {})}
            >
              {busy === "refresh" ? "Memeriksa…" : "Saya sudah bayar — periksa"}
            </button>
            {demoTools ? (
              <button
                type="button"
                className="button"
                disabled={busy !== null}
                onClick={simulate}
              >
                {busy === "qris-sim"
                  ? "Memproses…"
                  : "Simulasikan pembayaran (test mode)"}
              </button>
            ) : null}
            <button
              type="button"
              className="button"
              disabled={busy !== null}
              onClick={() => {
                setQr(null);
                setImage(null);
              }}
            >
              Buat QR baru
            </button>
          </div>
        </>
      ) : (
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            create();
          }}
        >
          <label>
            Jumlah (Rp)
            <input
              inputMode="numeric"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
            />
            <span className="muted">
              Sisa tagihan {formatRupiah(outstanding)}.
            </span>
          </label>
          <button
            type="submit"
            className="button primary"
            disabled={busy !== null || value <= 0}
          >
            {busy === "qris" ? "Membuat QR…" : "Buat QRIS"}
          </button>
        </form>
      )}
    </div>
  );
}

function PayForm({
  loanId,
  outstanding,
  busy,
  run,
}: {
  loanId: string;
  outstanding: number;
  busy: string | null;
  run: Run;
}) {
  const call = useApi();
  const [amount, setAmount] = useState("");
  const value = Number(amount.replace(/\D/g, "")) || 0;
  return (
    <form
      className="form inline-panel"
      onSubmit={(event) => {
        event.preventDefault();
        run("pay", async () => {
          await call(`/loans/${loanId}/payments`, { body: { amount: value } });
          setAmount("");
        });
      }}
    >
      <h3>Bayar cicilan dari kartu</h3>
      <label>
        Jumlah (Rp)
        <input
          inputMode="numeric"
          value={amount}
          onChange={(e) => setAmount(e.target.value)}
          placeholder={String(outstanding)}
        />
      </label>
      <div className="actions">
        <button
          type="submit"
          className="button primary"
          disabled={busy !== null || value <= 0}
        >
          {busy === "pay" ? "Membayar…" : "Bayar"}
        </button>
        <button
          type="button"
          className="button"
          onClick={() => setAmount(String(outstanding))}
        >
          Lunasi semua ({formatRupiah(outstanding)})
        </button>
      </div>
    </form>
  );
}

/**
 * Mock neobank virtual card (PRD §3.4) with the QRIS revenue split (§7.1).
 * `splitOnly` keeps just the split simulation, for when money moves via Xendit.
 */
function NeobankPanel({
  busy,
  run,
  splitOnly = false,
}: {
  busy: string | null;
  run: Run;
  splitOnly?: boolean;
}) {
  const call = useApi();
  const [card, setCard] = useState<NeobankView | null>(null);
  const [sale, setSale] = useState("500000");
  const [topup, setTopup] = useState("1000000");
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(
    () =>
      call<NeobankView>("/neobank")
        .then(setCard)
        .catch(() => {}),
    [call],
  );
  useEffect(() => {
    load();
  }, [load]);

  const act = (label: string, action: () => Promise<void>) =>
    run(label, async () => {
      await action();
      await load();
    });

  if (!card) return null;
  return (
    <section className="panel wide">
      <h2>
        {splitOnly
          ? "Simulasi potong otomatis QRIS (demo)"
          : "Kartu virtual Neobank (tiruan)"}
      </h2>
      <div className="card-face">
        <span>No. rekening {card.accountNumber}</span>
        <strong>{formatRupiah(card.balance)}</strong>
      </div>
      <div className="grid-2">
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            act("qris", async () => {
              const result = await call<{
                toBalance: number;
                toInstallment: number;
              }>("/neobank/qris-sale", {
                body: { amount: Number(sale.replace(/\D/g, "")) },
              });
              setNote(
                `Penjualan QRIS: ${formatRupiah(result.toBalance)} ke saldo, ${formatRupiah(result.toInstallment)} otomatis ke cicilan.`,
              );
            });
          }}
        >
          <label>
            Simulasikan penjualan QRIS (Rp)
            <input
              inputMode="numeric"
              value={sale}
              onChange={(e) => setSale(e.target.value)}
            />
            <span className="muted">
              10% otomatis dipotong untuk cicilan aktif.
            </span>
          </label>
          <button type="submit" className="button" disabled={busy !== null}>
            Terima pembayaran QRIS
          </button>
        </form>
        {splitOnly ? null : (
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              act("topup", async () => {
                await call("/neobank/topup", {
                  body: { amount: Number(topup.replace(/\D/g, "")) },
                });
                setNote(null);
              });
            }}
          >
            <label>
              Setor tunai (Rp)
              <input
                inputMode="numeric"
                value={topup}
                onChange={(e) => setTopup(e.target.value)}
              />
            </label>
            <button type="submit" className="button" disabled={busy !== null}>
              Setor
            </button>
          </form>
        )}
      </div>
      {note ? <p className="notice">{note}</p> : null}
      {card.transactions.length > 0 ? (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Tanggal</th>
                <th>Jenis</th>
                <th>Jumlah</th>
              </tr>
            </thead>
            <tbody>
              {card.transactions.slice(0, 10).map((row) => (
                <tr key={row.id}>
                  <td>{formatDateIso(row.createdAt)}</td>
                  <td>
                    {row.note ?? NEOBANK_KIND_LABEL[row.kind] ?? row.kind}
                  </td>
                  <td className={row.amount < 0 ? "error" : undefined}>
                    {formatRupiah(row.amount)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </section>
  );
}

async function swatch(color: string): Promise<Blob> {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("canvas tidak tersedia");
  context.fillStyle = color;
  context.fillRect(0, 0, 64, 64);
  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, "image/png"),
  );
  if (!blob) throw new Error("gagal membuat gambar");
  return blob;
}
