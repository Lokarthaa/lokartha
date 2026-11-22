"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { errorMessage, type SeniorPoolView } from "@/lib/api";
import { formatBps, formatPercent, formatRupiah, formatUsdc } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import { AuthPanel } from "./auth-panel";

function Intro() {
  return (
    <header className="hero compact">
      <p className="eyebrow">Investor · Senior Tranche</p>
      <h1>Senior Pool</h1>
      <p className="lead">
        Setor USDC ke Senior Pool untuk mendanai 80–85% setiap pinjaman UMKM.
        Imbal hasil tetap dan dibayar lebih dulu; koperasi menyerap kerugian
        pertama lewat modal Junior.
      </p>
    </header>
  );
}

export function InvestorPanel() {
  const { ready, authenticated } = usePrivy();
  if (!ready) return <p className="muted">Memuat…</p>;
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
          <p className="muted">Memuat…</p>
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
          <h2>Posisi saya</h2>
          <dl className="facts">
            <dt>Nilai</dt>
            <dd>
              <strong>{usdc(position.value)}</strong> (
              {formatRupiah(position.value)})
            </dd>
            <dt>Disetor</dt>
            <dd>{usdc(position.deposited)}</dd>
            <dt>Ditarik</dt>
            <dd>{usdc(position.withdrawn)}</dd>
            <dt>Hasil</dt>
            <dd className={gain < 0 ? "error" : undefined}>{usdc(gain)}</dd>
          </dl>
          <div className="actions">
            <input
              className="input-inline"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              aria-label="Jumlah USDC"
            />
            <button
              type="button"
              className="button primary"
              disabled={busy !== null}
              onClick={() => move("deposit")}
            >
              {busy === "deposit" ? "Menyetor…" : "Setor USDC"}
            </button>
            <button
              type="button"
              className="button"
              disabled={busy !== null}
              onClick={() => move("withdraw")}
            >
              Tarik
            </button>
          </div>
          <p className="muted">
            Kurs tiruan 1 USDC = {formatRupiah(pool.idrPerUsdc)}. Penarikan
            dibatasi kas pool yang belum tersalurkan.
          </p>
        </section>

        <section className="panel">
          <h2>Kondisi pool</h2>
          <dl className="facts">
            <dt>Imbal hasil Senior</dt>
            <dd>{formatBps(pool.seniorRateBps)} / tahun (tetap)</dd>
            <dt>Total aset (NAV)</dt>
            <dd>{usdc(pool.nav)}</dd>
            <dt>Kas tersedia</dt>
            <dd>{usdc(pool.cash)}</dd>
            <dt>Tersalurkan</dt>
            <dd>{usdc(pool.outstanding)}</dd>
            <dt>Harga per unit</dt>
            <dd>{pool.sharePrice.toFixed(4)}</dd>
            <dt>Pinjaman aktif</dt>
            <dd>
              {pool.activeLoans} dari {pool.koperasiCount} koperasi
            </dd>
          </dl>
        </section>
      </div>

      <section className="panel wide" aria-labelledby="risk">
        <h2 id="risk">Perlindungan kerugian pertama</h2>
        <dl className="facts">
          <dt>Portofolio aktif (V₀)</dt>
          <dd>{formatRupiah(portfolio.total)}</dd>
          <dt>Senior (P_S)</dt>
          <dd>{formatRupiah(portfolio.senior)}</dd>
          <dt>Junior koperasi (P_J)</dt>
          <dd>{formatRupiah(portfolio.junior)}</dd>
          <dt>Bunga rata-rata debitur</dt>
          <dd>{formatBps(portfolio.weightedAprBps)}</dd>
          <dt>Ambang gagal bayar L_D*</dt>
          <dd>
            <strong>
              {portfolio.total > 0
                ? formatPercent(portfolio.firstLossThreshold)
                : "–"}
            </strong>
          </dd>
          <dt>Ditutup modal Junior</dt>
          <dd>{formatRupiah(pool.recoveredFromJunior)}</dd>
          <dt>Pinjaman lunas</dt>
          <dd>{formatRupiah(pool.closed.repaid ?? 0)}</dd>
          <dt>Pinjaman macet</dt>
          <dd>{formatRupiah(pool.closed.defaulted ?? 0)}</dd>
        </dl>
        <p className="muted">
          Selama rasio gagal bayar portofolio tidak melewati L_D* = 1 − P_S(1 +
          r_S) / V₀(1 + r_avg), pokok dan bunga Senior terlindungi penuh. Setiap
          pembayaran dialirkan ke Senior lebih dulu (waterfall); Junior menerima
          sisanya.
        </p>
      </section>
    </>
  );
}
