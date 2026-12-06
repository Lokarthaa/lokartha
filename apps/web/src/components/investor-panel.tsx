"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { errorMessage, type SeniorPoolView } from "@/lib/api";
import { formatBps, formatPercent, formatRupiah, formatUsdc } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import { AuthPanel } from "./auth-panel";
import { Loading } from "./loading";

function Intro() {
  const t = useT();
  return (
    <header className="hero compact">
      <h2>{t("Senior Pool", "Senior Pool")}</h2>
      <p className="lead">
        {t(
          "Setor USDC ke Senior Pool untuk mendanai 80–85% setiap pinjaman UMKM. Imbal hasil tetap dan dibayar lebih dulu; koperasi menyerap kerugian pertama lewat modal Junior.",
          "Deposit USDC into the Senior Pool to fund 80–85% of every small business loan. The yield is fixed and paid first; cooperatives absorb first losses through Junior capital.",
        )}
      </p>
    </header>
  );
}

export function InvestorPanel() {
  const { ready, authenticated } = usePrivy();
  if (!ready) return <Loading />;
  if (!authenticated) {
    return (
      <>
        <Intro />
        <AuthPanel />
      </>
    );
  }
  return <Pool />;
}

function Pool() {
  const t = useT();
  const call = useApi();
  const [pool, setPool] = useState<SeniorPoolView | null>(null);
  const [amount, setAmount] = useState("1000");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      call<SeniorPoolView>("/senior-pool")
        .then(setPool)
        .catch((cause) => setError(errorMessage(cause))),
    [call],
  );
  useEffect(() => {
    load();
  }, [load]);

  const move = async (kind: "deposit" | "withdraw") => {
    setBusy(kind);
    setError(null);
    try {
      await call(`/senior-pool/${kind}`, {
        body: { amountUsdc: Number(amount.replace(",", ".")) },
      });
      await load();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  if (!pool) {
    return (
      <>
        <Intro />
        {error ? (
          <p className="notice error">{error}</p>
        ) : (
          <p className="muted">{t("Memuat…", "Loading…")}</p>
        )}
      </>
    );
  }
  const usdc = (rp: number) => formatUsdc(rp / pool.idrPerUsdc);
  const { portfolio, position } = pool;
  const gain = position.value + position.withdrawn - position.deposited;

  return (
    <>
      <Intro />
      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}

      <div className="grid-2">
        <section className="panel">
          <h2>{t("Posisi saya", "My position")}</h2>
          <dl className="facts">
            <dt>{t("Nilai", "Value")}</dt>
            <dd>
              <strong>{usdc(position.value)}</strong> (
              {formatRupiah(position.value)})
            </dd>
            <dt>{t("Disetor", "Deposited")}</dt>
            <dd>{usdc(position.deposited)}</dd>
            <dt>{t("Ditarik", "Withdrawn")}</dt>
            <dd>{usdc(position.withdrawn)}</dd>
            <dt>{t("Hasil", "Return")}</dt>
            <dd className={gain < 0 ? "error" : undefined}>{usdc(gain)}</dd>
          </dl>
          <div className="actions">
            <input
              className="input-inline"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              aria-label={t("Jumlah USDC", "USDC amount")}
            />
            <button
              type="button"
              className="button primary"
              disabled={busy !== null}
              onClick={() => move("deposit")}
            >
              {busy === "deposit"
                ? t("Menyetor…", "Depositing…")
                : t("Setor USDC", "Deposit USDC")}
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
          <p className="muted">
            {t(
              `Kurs 1 USDC = ${formatRupiah(pool.idrPerUsdc)}, dari CoinGecko. Penarikan dibatasi kas pool yang belum tersalurkan.`,
              `Rate 1 USDC = ${formatRupiah(pool.idrPerUsdc)}, from CoinGecko. Withdrawals are limited to pool cash not yet deployed.`,
            )}
          </p>
        </section>

        <section className="panel">
          <h2>{t("Kondisi pool", "Pool status")}</h2>
          <dl className="facts">
            <dt>{t("Imbal hasil Senior", "Senior yield")}</dt>
            <dd>
              {formatBps(pool.seniorRateBps)} /{" "}
              {t("tahun (tetap)", "year (fixed)")}
            </dd>
            <dt>{t("Total aset (NAV)", "Total assets (NAV)")}</dt>
            <dd>{usdc(pool.nav)}</dd>
            <dt>{t("Kas tersedia", "Available cash")}</dt>
            <dd>{usdc(pool.cash)}</dd>
            <dt>{t("Tersalurkan", "Deployed")}</dt>
            <dd>{usdc(pool.outstanding)}</dd>
            <dt>{t("Harga per unit", "Price per unit")}</dt>
            <dd>{pool.sharePrice.toFixed(4)}</dd>
            <dt>{t("Pinjaman aktif", "Active loans")}</dt>
            <dd>
              {t(
                `${pool.activeLoans} dari ${pool.koperasiCount} koperasi`,
                `${pool.activeLoans} across ${pool.koperasiCount} cooperatives`,
              )}
            </dd>
          </dl>
        </section>
      </div>

      <section className="panel wide" aria-labelledby="risk">
        <h2 id="risk">
          {t("Perlindungan kerugian pertama", "First-loss protection")}
        </h2>
        <dl className="facts">
          <dt>{t("Portofolio aktif (V₀)", "Active portfolio (V₀)")}</dt>
          <dd>{formatRupiah(portfolio.total)}</dd>
          <dt>{t("Senior (P_S)", "Senior (P_S)")}</dt>
          <dd>{formatRupiah(portfolio.senior)}</dd>
          <dt>{t("Junior koperasi (P_J)", "Cooperative Junior (P_J)")}</dt>
          <dd>{formatRupiah(portfolio.junior)}</dd>
          <dt>{t("Bunga rata-rata debitur", "Average borrower rate")}</dt>
          <dd>{formatBps(portfolio.weightedAprBps)}</dd>
          <dt>{t("Ambang gagal bayar L_D*", "Default threshold L_D*")}</dt>
          <dd>
            <strong>
              {portfolio.total > 0
                ? formatPercent(portfolio.firstLossThreshold)
                : "–"}
            </strong>
          </dd>
          <dt>{t("Ditutup modal Junior", "Covered by Junior capital")}</dt>
          <dd>{formatRupiah(pool.recoveredFromJunior)}</dd>
          <dt>{t("Pinjaman lunas", "Loans repaid")}</dt>
          <dd>{formatRupiah(pool.closed.repaid ?? 0)}</dd>
          <dt>{t("Pinjaman macet", "Loans defaulted")}</dt>
          <dd>{formatRupiah(pool.closed.defaulted ?? 0)}</dd>
        </dl>
        <p className="muted">
          {t(
            "Selama rasio gagal bayar portofolio tidak melewati L_D* = 1 − P_S(1 + r_S) / V₀(1 + r_avg), pokok dan bunga Senior terlindungi penuh. Setiap pembayaran dialirkan ke Senior lebih dulu (waterfall); Junior menerima sisanya.",
            "As long as the portfolio default rate stays below L_D* = 1 − P_S(1 + r_S) / V₀(1 + r_avg), Senior principal and interest are fully protected. Every payment flows to Senior first (waterfall); Junior gets the rest.",
          )}
        </p>
      </section>
    </>
  );
}
