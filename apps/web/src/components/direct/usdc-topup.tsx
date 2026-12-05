"use client";

import { useWallets } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import {
  swapErrorMessage,
  swapProblem,
  type UsdcInfo,
  usdcEstimate,
  usdcUnits,
} from "@/lib/wallet";

const FAUCET = "https://faucet.circle.com";

/** Funding the saldo with USDC: see the price, sign, done. */
export function UsdcTopupView({
  wallets,
  from,
  onFrom,
  info,
  raw,
  onRaw,
  quote,
  busy,
  message,
  onQuote,
  onSwap,
}: {
  /** Addresses the lender can pay from. */
  wallets: string[];
  from: string | null;
  onFrom: (address: string) => void;
  info: UsdcInfo | null;
  raw: string;
  onRaw: (value: string) => void;
  /** The fixed price, once asked for. */
  quote: { idr: number } | null;
  busy: boolean;
  message: string | null;
  onQuote: () => void;
  onSwap: () => void;
}) {
  const units = usdcUnits(raw);
  const problem = info
    ? swapProblem({
        units,
        balance: info.balance,
        idrPerUsdc: info.idrPerUsdc,
      })
    : null;
  const estimate = info ? usdcEstimate(raw, info.idrPerUsdc) : null;
  return (
    <details className="fold usdc">
      <summary>Isi saldo pakai USDC</summary>
      <div className="form">
        {wallets.length > 1 ? (
          <label>
            Bayar dari
            <select value={from ?? ""} onChange={(e) => onFrom(e.target.value)}>
              {wallets.map((address) => (
                <option key={address} value={address}>
                  {address.slice(0, 8)}…{address.slice(-6)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {from ? (
          <p className="muted address">Alamat dompetmu: {from}</p>
        ) : (
          <p className="notice">Dompet belum siap. Muat ulang halaman.</p>
        )}
        <p className="muted">
          Ini jaringan uji Base Sepolia, jadi USDC-nya tidak bernilai uang.
          Ambil gratis di{" "}
          <a href={FAUCET} target="_blank" rel="noreferrer">
            faucet.circle.com
          </a>{" "}
          ke alamat di atas.
        </p>
        {info ? (
          <>
            <label>
              Jumlah USDC
              <input
                inputMode="decimal"
                value={raw}
                onChange={(e) => onRaw(e.target.value)}
                placeholder="10"
              />
              <span className="muted">
                {info.balance !== null
                  ? `Punyamu ${(Number(info.balance) / 1_000_000).toLocaleString("id-ID", { maximumFractionDigits: 6 })} USDC. `
                  : ""}
                Kurs {formatRupiah(Math.floor(info.idrPerUsdc))}
                {" ("}
                {info.idrPerUsdc.toLocaleString("id-ID")} per USDC, dari
                CoinGecko).
              </span>
            </label>
            {quote ? (
              <div className="estimate">
                <span className="muted">
                  Masuk saldo (harga berlaku 10 menit)
                </span>
                <strong>{formatRupiah(quote.idr)}</strong>
              </div>
            ) : estimate !== null ? (
              <div className="estimate">
                <span className="muted">Perkiraan masuk saldo</span>
                <strong>{formatRupiah(estimate)}</strong>
              </div>
            ) : null}
            {raw !== "" && problem ? <p className="error">{problem}</p> : null}
            <button
              type="button"
              className="button block"
              disabled={busy || !from || problem !== null}
              onClick={quote ? onSwap : onQuote}
            >
              {busy
                ? "Memproses…"
                : quote
                  ? "Tanda tangani dan tukar"
                  : "Lihat harga"}
            </button>
            <span className="muted">
              Kamu cukup tanda tangan. Biaya jaringan kami yang bayar.
            </span>
          </>
        ) : null}
        {message ? (
          <p className="notice" role="status">
            {message}
          </p>
        ) : null}
      </div>
    </details>
  );
}

interface Quote {
  from: string;
  units: number;
  idr: number;
  validBefore: number;
  typedData: unknown;
}

export function UsdcTopup({
  onDone,
  dari,
}: {
  onDone: () => void;
  /** The wallet to pay from when the lender signed in with one; otherwise the first. */
  dari?: string;
}) {
  const call = useApi();
  const { wallets } = useWallets();
  const [chosen, setChosen] = useState<string | null>(dari ?? null);
  const wallet =
    wallets.find((row) => row.address === chosen) ?? wallets[0] ?? null;
  const from = wallet?.address ?? null;
  const [info, setInfo] = useState<UsdcInfo | null>(null);
  const [raw, setRaw] = useState("");
  const [quote, setQuote] = useState<Quote | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const load = useCallback(async () => {
    const query = from ? `?from=${from}` : "";
    setInfo(await call<UsdcInfo>(`/wallet/usdc${query}`));
  }, [call, from]);

  useEffect(() => {
    load().catch((cause) => setMessage(swapErrorMessage(cause)));
  }, [load]);

  async function attempt(action: () => Promise<void>) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
    } catch (cause) {
      setQuote(null);
      setMessage(swapErrorMessage(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <UsdcTopupView
      wallets={wallets.map((row) => row.address)}
      from={from}
      onFrom={(address) => {
        setChosen(address);
        setQuote(null);
      }}
      info={info}
      raw={raw}
      onRaw={(value) => {
        setRaw(value);
        setQuote(null);
        setMessage(null);
      }}
      quote={quote}
      busy={busy}
      message={message}
      onQuote={() =>
        attempt(async () => {
          const units = usdcUnits(raw);
          if (!from || units === null) return;
          await load();
          const priced = await call<Omit<Quote, "from" | "units">>(
            "/wallet/usdc/quotes",
            { body: { from, units } },
          );
          setQuote({ ...priced, from, units });
        })
      }
      onSwap={() =>
        attempt(async () => {
          if (!wallet || !quote || !info) return;
          await wallet.switchChain(info.chainId);
          const provider = await wallet.getEthereumProvider();
          const signature = await provider.request({
            method: "eth_signTypedData_v4",
            params: [quote.from, JSON.stringify(quote.typedData)],
          });
          // The server refuses any field beyond the quoted terms and the signature.
          const { from: payer, units, idr, validBefore } = quote;
          const result = await call<{ status: string }>("/wallet/usdc/swaps", {
            body: { from: payer, units, idr, validBefore, signature },
          });
          setQuote(null);
          setRaw("");
          setMessage(
            result.status === "succeeded"
              ? `Berhasil. ${formatRupiah(quote.idr)} masuk saldo.`
              : result.status === "failed"
                ? "Penukaran gagal. USDC kamu tidak berpindah."
                : "Sedang diproses. Saldo masuk sendiri setelah selesai.",
          );
          onDone();
          await load();
        })
      }
    />
  );
}
