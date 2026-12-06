"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useT } from "@/components/d/bahasa";
import {
  type ApplicationView,
  type CapitalView,
  errorMessage,
  type KoperasiLoanRow,
  type Me,
  type MemberView,
  ROLE_LABEL,
  STAFF_ROLES,
  type StaffRole,
} from "@/lib/api";
import {
  formatDateIso,
  loanStatusLabel,
  shortId,
  statusLabel,
} from "@/lib/labels";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import { AuthPanel } from "./auth-panel";
import { Loading } from "./loading";
import { WalletBinding } from "./wallet-binding";

interface StaffSeat {
  koperasiId: string;
  koperasiSlug: string;
  role: StaffRole;
}

export function KoperasiDashboard() {
  const t = useT();
  const { ready, authenticated } = usePrivy();
  if (!ready) return <Loading />;
  if (!authenticated) {
    return (
      <>
        <header className="hero compact">
          <h2>{t("Masuk dulu", "Sign in first")}</h2>
          <p className="lead">
            {t(
              "Halaman ini khusus staf koperasi.",
              "This page is for cooperative staff only.",
            )}
          </p>
        </header>
        <AuthPanel />
      </>
    );
  }
  return <StaffHome />;
}

function StaffHome() {
  const t = useT();
  const call = useApi();
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);

  const loadMe = useCallback(
    () =>
      call<Me>("/me")
        .then(setMe)
        .catch((cause) => setError(errorMessage(cause))),
    [call],
  );
  useEffect(() => {
    loadMe();
  }, [loadMe]);

  const seats = useMemo<StaffSeat[]>(
    () =>
      (me?.memberships ?? [])
        .filter(
          (row) =>
            row.status === "active" &&
            (STAFF_ROLES as readonly string[]).includes(row.role),
        )
        .map((row) => ({
          koperasiId: row.koperasiId,
          koperasiSlug: row.koperasiSlug,
          role: row.role as StaffRole,
        })),
    [me],
  );

  if (error && !me) {
    return (
      <p className="notice" role="alert">
        {error}
      </p>
    );
  }
  if (!me)
    return <Loading label={t("Memuat akun…", "Loading account…")} lines={2} />;

  const seat =
    seats.find((row) => row.koperasiId === selected) ?? seats[0] ?? null;

  return (
    <>
      <header className="hero compact">
        <h2>
          {seat ? seat.koperasiSlug : t("Akses ditolak", "Access denied")}
        </h2>
        {seat ? (
          <p className="lead">
            {t(
              `Masuk sebagai ${t(ROLE_LABEL[seat.role] ?? { id: seat.role, en: seat.role })}. Data di sini dibaca langsung dari API, dengan hak akses sesuai peranmu.`,
              `Signed in as ${t(ROLE_LABEL[seat.role] ?? { id: seat.role, en: seat.role })}. The data here is read straight from the API, with access matching your role.`,
            )}
          </p>
        ) : null}
      </header>

      {seats.length === 0 ? (
        <section className="panel">
          <p className="muted">
            {t(
              "Akunmu belum terdaftar sebagai staf koperasi mana pun. Minta admin mencantumkan ID akun ini sebagai petugas, manajer, atau pengawas saat membuat koperasi:",
              "Your account isn't registered as staff of any cooperative. Ask an admin to list this account ID as an officer, manager, or supervisor when creating a cooperative:",
            )}
          </p>
          <code>{me.id}</code>
        </section>
      ) : null}

      {seats.length > 1 ? (
        <label className="inline-select">
          {t("Koperasi", "Cooperative")}{" "}
          <select
            value={seat?.koperasiId}
            onChange={(event) => setSelected(event.target.value)}
          >
            {seats.map((row) => (
              <option key={row.koperasiId} value={row.koperasiId}>
                {row.koperasiSlug} ·{" "}
                {t(ROLE_LABEL[row.role] ?? { id: row.role, en: row.role })}
              </option>
            ))}
          </select>
        </label>
      ) : null}

      {seats.length > 0 ? (
        <section className="panel wide">
          <h2>{t("Akun staf", "Staff account")}</h2>
          <dl className="facts">
            <dt>{t("ID akun", "Account ID")}</dt>
            <dd>
              <code>{me.id}</code>
            </dd>
          </dl>
          <WalletBinding boundAddress={me.walletAddress} onBound={loadMe} />
        </section>
      ) : null}

      {seat ? <PortfolioView key={`p-${seat.koperasiId}`} seat={seat} /> : null}
      {seat && seat.role !== "koperasi_supervisor" ? (
        <SeatView key={seat.koperasiId} seat={seat} />
      ) : null}
    </>
  );
}

function SeatView({ seat }: { seat: StaffSeat }) {
  const t = useT();
  const call = useApi();
  const [members, setMembers] = useState<MemberView[] | null>(null);
  const [applications, setApplications] = useState<ApplicationView[] | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [memberRows, applicationRows] = await Promise.all([
      call<MemberView[]>(`/koperasi/${seat.koperasiId}/memberships`),
      call<ApplicationView[]>(
        `/applications?koperasiId=${encodeURIComponent(seat.koperasiId)}`,
      ),
    ]);
    setMembers(memberRows);
    setApplications(applicationRows);
  }, [call, seat.koperasiId]);

  useEffect(() => {
    load().catch((cause) => setError(errorMessage(cause)));
  }, [load]);

  const approve = async (id: string) => {
    setBusy(id);
    setError(null);
    try {
      await call(`/memberships/${id}/approve`, { body: {} });
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const pending = members?.filter((row) => row.status === "pending") ?? [];
  const active = members?.filter((row) => row.status === "active") ?? [];
  const isManager = seat.role === "koperasi_manager";

  return (
    <>
      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}

      <section aria-labelledby="pending">
        <div className="section-head">
          <h2 id="pending">
            {t("Permintaan keanggotaan", "Membership requests")}
          </h2>
          <button
            type="button"
            className="link"
            onClick={() =>
              load().catch((cause) => setError(errorMessage(cause)))
            }
          >
            {t("Muat ulang", "Reload")}
          </button>
        </div>
        {members === null ? (
          <p className="muted">{t("Memuat…", "Loading…")}</p>
        ) : pending.length === 0 ? (
          <p className="muted">
            {t("Tidak ada permintaan yang menunggu.", "No requests waiting.")}
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t("Usaha", "Business")}</th>
                  <th>{t("Alamat", "Address")}</th>
                  <th>{t("Diminta", "Requested")}</th>
                  <th>{t("Aksi", "Action")}</th>
                </tr>
              </thead>
              <tbody>
                {pending.map((row) => (
                  <tr key={row.id}>
                    <td className="text-left">
                      <strong>{row.businessName ?? "–"}</strong>
                      <br />
                      <span className="muted">{row.businessType}</span>
                    </td>
                    <td className="text-left wrap">{row.address ?? "–"}</td>
                    <td>{formatDateIso(row.createdAt)}</td>
                    <td>
                      {isManager ? (
                        <button
                          type="button"
                          className="button small primary"
                          disabled={busy !== null}
                          onClick={() => approve(row.id)}
                        >
                          {busy === row.id
                            ? t("Menyetujui…", "Approving…")
                            : t("Setujui", "Approve")}
                        </button>
                      ) : (
                        <span className="muted">
                          {t("Menunggu manajer", "Waiting for manager")}
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {members !== null ? (
          <p className="muted">{active.length} anggota peminjam aktif.</p>
        ) : null}
      </section>

      <section aria-labelledby="applications">
        <h2 id="applications">{t("Semua pengajuan", "All applications")}</h2>
        {applications === null ? (
          <p className="muted">{t("Memuat…", "Loading…")}</p>
        ) : applications.length === 0 ? (
          <p className="muted">
            {t("Belum ada pengajuan.", "No applications yet.")}
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t("Ref", "Ref")}</th>
                  <th>{t("Tujuan", "Purpose")}</th>
                  <th>{t("Jumlah", "Amount")}</th>
                  <th>{t("Tenor", "Term")}</th>
                  <th>{t("Tanggal", "Date")}</th>
                  <th>{t("Status", "Status")}</th>
                </tr>
              </thead>
              <tbody>
                {applications.map((row) => (
                  <tr key={row.id}>
                    <td className="text-left">
                      <Link href={`/koperasi/${row.id}`}>
                        <code>{shortId(row.applicationRef)}</code>
                      </Link>
                    </td>
                    <td className="text-left wrap">{row.purpose}</td>
                    <td>{formatRupiah(row.amount)}</td>
                    <td>
                      {row.tenorWeeks} {t("minggu", "weeks")}
                    </td>
                    <td>{row.applicationDate}</td>
                    <td>{statusLabel(row.status, t)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  );
}

/** Junior capital (PRD §5.1), the financing book with days past due (§7.2) and the blacklist. */
function PortfolioView({ seat }: { seat: StaffSeat }) {
  const t = useT();
  const call = useApi();
  const [capital, setCapital] = useState<CapitalView | null>(null);
  const [loans, setLoans] = useState<KoperasiLoanRow[] | null>(null);
  const [banned, setBanned] = useState<
    Array<{ reason: string; reportedAt: string; businessName: string | null }>
  >([]);
  const [amount, setAmount] = useState("10000000");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<"all" | "review" | "overdue">("all");
  const isManager = seat.role === "koperasi_manager";

  const load = useCallback(async () => {
    const base = `/koperasi/${seat.koperasiId}`;
    const [c, l, b] = await Promise.all([
      call<CapitalView>(`${base}/capital`),
      call<KoperasiLoanRow[]>(`${base}/loans`),
      call<typeof banned>(`${base}/blacklist`),
    ]);
    setCapital(c);
    setLoans(l);
    setBanned(b);
  }, [call, seat.koperasiId]);

  useEffect(() => {
    load().catch((cause) => setError(errorMessage(cause)));
  }, [load]);

  const move = async (kind: "deposit" | "withdraw") => {
    setBusy(kind);
    setError(null);
    try {
      await call(`/koperasi/${seat.koperasiId}/capital/${kind}`, {
        body: { amount: Number(amount.replace(/\D/g, "")) },
      });
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const shown = (loans ?? []).filter((row) =>
    filter === "review"
      ? row.status === "under_review" || row.status === "awaiting_funding"
      : filter === "overdue"
        ? row.daysPastDue > 0
        : true,
  );

  return (
    <>
      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}
      <section className="panel wide" aria-labelledby="capital">
        <h2 id="capital">
          {t("Modal Junior (first-loss)", "Junior capital (first-loss)")}
        </h2>
        {capital ? (
          <dl className="facts">
            <dt>{t("Saldo tersedia", "Available balance")}</dt>
            <dd>
              <strong>{formatRupiah(capital.balance)}</strong>
            </dd>
            <dt>{t("Tersalurkan", "Deployed")}</dt>
            <dd>{formatRupiah(capital.deployed)}</dd>
            <dt>{t("Diterima kembali", "Returned")}</dt>
            <dd>{formatRupiah(capital.totals.return ?? 0)}</dd>
            <dt>{t("Menutup kerugian", "Covering losses")}</dt>
            <dd>{formatRupiah(-(capital.totals.cover_loss ?? 0))}</dd>
          </dl>
        ) : (
          <p className="muted">{t("Memuat…", "Loading…")}</p>
        )}
        <p className="muted">
          {t(
            "Setiap pinjaman didanai Junior 20% (mikro) / 15% (kecil) dari saldo ini, sisanya dari Senior Pool. Kerugian ditutup modal ini lebih dulu.",
            "Each loan is funded 20% (micro) / 15% (small) Junior from this balance, the rest from the Senior Pool. Losses are covered by this capital first.",
          )}
        </p>
        {isManager ? (
          <div className="actions">
            <input
              className="input-inline"
              inputMode="numeric"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              aria-label={t("Jumlah (Rp)", "Amount (Rp)")}
            />
            <button
              type="button"
              className="button primary"
              disabled={busy !== null}
              onClick={() => move("deposit")}
            >
              {busy === "deposit"
                ? t("Menyetor…", "Depositing…")
                : t("Setor modal", "Deposit capital")}
            </button>
            <button
              type="button"
              className="button"
              disabled={busy !== null}
              onClick={() => move("withdraw")}
            >
              {t("Tarik", "Withdraw")}
            </button>
          </div>
        ) : null}
      </section>

      <section aria-labelledby="book">
        <div className="section-head">
          <h2 id="book">{t("Pembiayaan", "Financing")}</h2>
          <select
            value={filter}
            onChange={(e) => setFilter(e.target.value as typeof filter)}
            aria-label={t("Saring", "Filter")}
          >
            <option value="all">{t("Semua", "All")}</option>
            <option value="review">
              {t("Perlu tindakan", "Needs action")}
            </option>
            <option value="overdue">{t("Terlambat", "Overdue")}</option>
          </select>
        </div>
        {loans === null ? (
          <p className="muted">{t("Memuat…", "Loading…")}</p>
        ) : shown.length === 0 ? (
          <p className="muted">
            {t("Belum ada pembiayaan.", "No financing yet.")}
          </p>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t("Usaha", "Business")}</th>
                  <th>{t("Segmen", "Segment")}</th>
                  <th>{t("Grade", "Grade")}</th>
                  <th>{t("Pokok", "Principal")}</th>
                  <th>{t("Sisa", "Outstanding")}</th>
                  <th>{t("DPD", "DPD")}</th>
                  <th>{t("Status", "Status")}</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((row) => (
                  <tr key={row.id}>
                    <td className="text-left">
                      <Link href={`/koperasi/${row.applicationId}`}>
                        {row.businessName ?? shortId(row.applicationRef)}
                      </Link>
                    </td>
                    <td className="text-left">
                      {row.segment === "small"
                        ? t("Kecil", "Small")
                        : t("Mikro", "Micro")}
                    </td>
                    <td>
                      <span className={`grade grade-${row.grade}`}>
                        {row.grade}
                      </span>
                    </td>
                    <td>{formatRupiah(row.principal)}</td>
                    <td>{formatRupiah(row.outstanding)}</td>
                    <td className={row.daysPastDue > 0 ? "error" : undefined}>
                      {row.daysPastDue > 0
                        ? `${row.daysPastDue} · T${row.escalationLevel}`
                        : "–"}
                    </td>
                    <td className="text-left">
                      {loanStatusLabel(row.status, t)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {banned.length > 0 ? (
        <section aria-labelledby="banned">
          <h2 id="banned">{t("Daftar hitam", "Blacklist")}</h2>
          <ul className="reasons">
            {banned.map((row) => (
              <li key={`${row.businessName}-${row.reportedAt}`}>
                <strong>{row.businessName ?? "–"}</strong> ·{" "}
                {formatDateIso(row.reportedAt)} — {row.reason}{" "}
                {t(
                  "(dilaporkan ke FDC AFPI & Pusdafil OJK)",
                  "(reported to FDC AFPI & Pusdafil OJK)",
                )}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
