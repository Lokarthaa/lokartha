"use client";

import { useWallets } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { TransaksiBerhasil } from "@/components/d/berhasil";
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
  const t = useT();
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
      <summary>{t("Isi saldo pakai USDC", "Top up with USDC")}</summary>
      <div className="form">
        {wallets.length > 1 ? (
          <label>
            {t("Bayar dari", "Pay from")}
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
          <p className="muted address">
            {t("Alamat dompetmu", "Your wallet address")}: {from}
          </p>
        ) : (
          <p className="notice">
            {t(
              "Dompet belum siap. Muat ulang halaman.",
              "Your wallet isn't ready. Reload the page.",
            )}
          </p>
        )}
        <p className="muted">
          {t(
            "Ini jaringan uji Base Sepolia, jadi USDC-nya tidak bernilai uang. Ambil gratis di",
            "This is the Base Sepolia test network, so its USDC has no real value. Get some free at",
          )}{" "}
          <a href={FAUCET} target="_blank" rel="noreferrer">
            faucet.circle.com
          </a>{" "}
          {t("ke alamat di atas.", "to the address above.")}
        </p>
        {info ? (
          <>
            <label>
              {t("Jumlah USDC", "USDC amount")}
              <input
                inputMode="decimal"
                value={raw}
                onChange={(e) => onRaw(e.target.value)}
                placeholder="10"
              />
              <span className="muted">
                {info.balance !== null
                  ? t(
                      `Punyamu ${(Number(info.balance) / 1_000_000).toLocaleString("id-ID", { maximumFractionDigits: 6 })} USDC. `,
                      `You have ${(Number(info.balance) / 1_000_000).toLocaleString("en-GB", { maximumFractionDigits: 6 })} USDC. `,
                    )
                  : ""}
                {t("Kurs", "Rate")} {formatRupiah(Math.floor(info.idrPerUsdc))}
                {" ("}
                {info.idrPerUsdc.toLocaleString("id-ID")}{" "}
                {t("per USDC, dari CoinGecko).", "per USDC, from CoinGecko).")}
              </span>
            </label>
            {quote ? (
              <div className="estimate">
                <span className="muted">
                  {t(
                    "Masuk saldo (harga berlaku 10 menit)",
                    "Into your balance (price holds for 10 minutes)",
                  )}
                </span>
                <strong>{formatRupiah(quote.idr)}</strong>
              </div>
            ) : estimate !== null ? (
              <div className="estimate">
                <span className="muted">
                  {t("Perkiraan masuk saldo", "Estimated into your balance")}
                </span>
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
                ? t("Memproses…", "Processing…")
                : quote
                  ? t("Tanda tangani dan tukar", "Sign and swap")
                  : t("Lihat harga", "See the price")}
            </button>
            <span className="muted">
              {t(
                "Kamu cukup tanda tangan. Biaya jaringan kami yang bayar.",
                "You only sign. We pay the network fee.",
              )}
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
  const t = useT();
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
  const [bukti, setBukti] = useState<{
    idr: number;
    usdc: number;
    selesai: boolean;
    txHash: string | null;
  } | null>(null);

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
    <>
      {bukti ? (
        <TransaksiBerhasil
          judul={
            bukti.selesai
              ? t("USDC berhasil ditukar", "USDC swapped")
              : t("Penukaran terkirim", "Swap sent")
          }
          jumlah={bukti.idr}
          pesan={
            bukti.selesai
              ? t(
                  `${formatRupiah(bukti.idr)} sudah masuk saldo.`,
                  `${formatRupiah(bukti.idr)} is in your balance.`,
                )
              : t(
                  "Saldo bertambah sendiri begitu jaringan selesai memprosesnya.",
                  "Your balance updates once the network has processed it.",
                )
          }
          label={t("Masuk ke saldo", "Added to balance")}
          rincian={[
            [t("Cara", "Method"), t("Tukar USDC", "USDC swap")],
            [t("Dari", "From"), `${bukti.usdc} USDC`],
          ]}
          txHash={bukti.txHash}
          tombol={t("Selesai", "Done")}
          onTutup={() => setBukti(null)}
        />
      ) : null}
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
            const result = await call<{
              status: string;
              txHash?: string | null;
            }>("/wallet/usdc/swaps", {
              body: { from: payer, units, idr, validBefore, signature },
            });
            setQuote(null);
            setRaw("");
            if (result.status === "failed") {
              setMessage(
                t(
                  "Penukaran gagal. USDC kamu tidak berpindah.",
                  "The swap failed. Your USDC didn't move.",
                ),
              );
            } else {
              setBukti({
                idr: quote.idr,
                usdc: units / 1_000_000,
                selesai: result.status === "succeeded",
                txHash: result.txHash ?? null,
              });
            }
            onDone();
            await load();
          })
        }
      />
    </>
  );
}
