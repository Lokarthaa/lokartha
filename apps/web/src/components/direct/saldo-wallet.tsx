"use client";

import { type ConnectedWallet, useWallets } from "@privy-io/react-auth";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Address, encodeFunctionData, type Hex, parseAbi } from "viem";
import { Ikon } from "@/components/d/ikon";
import { errorMessage } from "@/lib/api";
import { formatDay, formatRupiah } from "@/lib/loan";
import { type ApiCall, useApi } from "@/lib/use-api";
import { transferTitle, type WalletTransfer } from "@/lib/wallet";
import { digitsOf } from "../ui/rupiah-input";
import { UsdcTopup } from "./usdc-topup";

const TRANSFER = parseAbi([
  "function transfer(address to, uint256 value) returns (bool)",
]);
const titik = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });
const CEPAT = [
  { nilai: 100_000, kata: "Rp100rb" },
  { nilai: 500_000, kata: "Rp500rb" },
  { nilai: 1_000_000, kata: "Rp1jt" },
];

interface InfoIdrx {
  chainId: number;
  token: Address;
  custody: Address;
  balance: string | null;
}

/** MockIDRX has 2 decimals: 100 units are one Rupiah. */
const rupiahDari = (units: string | null): number =>
  units === null ? 0 : Number(BigInt(units) / 100n);

const pendek = (alamat: string): string =>
  `${alamat.slice(0, 6)}…${alamat.slice(-4)}`;

const MESSAGES: Record<string, string> = {
  WALLET_NOT_BOUND: "Wallet ini belum terhubung ke akunmu.",
  DEPOSIT_NOT_FOUND:
    "Transaksinya belum terbaca di jaringan. Coba lagi sebentar.",
  DEPOSIT_NOT_YOURS:
    "Transaksi ini bukan dari wallet yang terhubung ke akunmu.",
  INSUFFICIENT_BALANCE: "Saldo di Lokartha tidak cukup.",
  PAYOUT_FAILED: "Pengiriman ke wallet gagal. Saldomu tidak berkurang.",
  CHAIN_UNAVAILABLE: "Jaringan belum bisa dihubungi. Coba lagi sebentar.",
};
const pesanDari = (cause: unknown): string => {
  const code =
    cause instanceof Error && "code" in cause
      ? String((cause as { code: unknown }).code)
      : "";
  if (MESSAGES[code]) return MESSAGES[code];
  const text = String((cause as { message?: unknown })?.message ?? cause);
  if (/reject|denied|cancel/i.test(text))
    return "Kamu membatalkan permintaan di wallet.";
  return errorMessage(cause);
};

/**
 * Sends IDRX from the lender's wallet to custody and has the server count it.
 * Returns false when the network is still processing it, so the saldo arrives a little later.
 */
export async function setorDariWallet(
  call: ApiCall,
  wallet: ConnectedWallet,
  info: { chainId: number; token: Address; custody: Address },
  rupiah: number,
): Promise<boolean> {
  await wallet.switchChain(info.chainId);
  const provider = await wallet.getEthereumProvider();
  const data = encodeFunctionData({
    abi: TRANSFER,
    functionName: "transfer",
    args: [info.custody, BigInt(rupiah) * 100n],
  });
  const hash = (await provider.request({
    method: "eth_sendTransaction",
    params: [{ from: wallet.address, to: info.token, data }],
  })) as Hex;
  // The network may need a few seconds before it knows the transfer.
  for (let percobaan = 0; percobaan < 15; percobaan++) {
    try {
      await call("/wallet/deposits", { body: { txHash: hash } });
      return true;
    } catch (cause) {
      if ((cause as { code?: string }).code !== "DEPOSIT_NOT_FOUND")
        throw cause;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  return false;
}

/** Signs the challenge so the account owns this wallet; does nothing if it already does. */
export async function pastikanTerhubung(
  call: ApiCall,
  wallet: ConnectedWallet,
): Promise<void> {
  const me = await call<{ walletAddress: string | null }>("/me");
  if (me.walletAddress?.toLowerCase() === wallet.address.toLowerCase()) return;
  const { message } = await call<{ message: string }>("/me/wallet/challenge", {
    body: {},
  });
  const provider = await wallet.getEthereumProvider();
  const signature = await provider.request({
    method: "personal_sign",
    params: [message, wallet.address],
  });
  await call("/me/wallet", { body: { address: wallet.address, signature } });
}

/**
 * Binds the wallet a lender signed in with to their account as soon as they
 * arrive, once per page, so no one is asked to "connect" by hand. A refused
 * signature or a wallet bound elsewhere is left to the button and its message.
 */
export function useIkatOtomatis(
  call: ApiCall,
  wallet: ConnectedWallet | null,
  onDone?: () => void,
): void {
  const dicoba = useRef<string | null>(null);
  const address = wallet?.address ?? null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once per wallet address
  useEffect(() => {
    if (!wallet || dicoba.current === wallet.address) return;
    dicoba.current = wallet.address;
    pastikanTerhubung(call, wallet)
      .then(() => onDone?.())
      .catch(() => {});
  }, [address]);
}

/** The wallet the lender signed in with: Privy's own embedded wallet is not one of theirs. */
export function useWalletSendiri(): ConnectedWallet | null {
  const { wallets } = useWallets();
  return wallets.find((row) => row.walletClientType !== "privy") ?? null;
}

/**
 * Saldo for a lender who signed in with their own wallet: what the wallet holds in MockIDRX, and
 * moving it in and out of the saldo Lokartha lends from. No payment page, no bank.
 */
export function SaldoWallet({
  wallet,
  saldo,
  boundAddress,
  transfers = [],
  onDone,
}: {
  wallet: ConnectedWallet;
  /** The saldo at Lokartha, in Rupiah. */
  saldo: number;
  /** The wallet bound to the account; null until it signs the challenge. */
  boundAddress: string | null;
  /** Recent movements of the saldo, newest first. */
  transfers?: WalletTransfer[];
  onDone: () => void;
}) {
  const call = useApi();
  const [info, setInfo] = useState<InfoIdrx | null>(null);
  const [mode, setMode] = useState<"setor" | "tarik">("setor");
  const [amount, setAmount] = useState("500000");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const nominal = Number(digitsOf(amount)) || 0;
  const bound =
    boundAddress !== null &&
    boundAddress.toLowerCase() === wallet.address.toLowerCase();
  const diWallet = rupiahDari(info?.balance ?? null);
  const batas = mode === "setor" ? diWallet : saldo;
  const salah = nominal < 1 || nominal > batas;

  const load = useCallback(async () => {
    setInfo(await call<InfoIdrx>(`/wallet/idrx?address=${wallet.address}`));
  }, [call, wallet.address]);
  useEffect(() => {
    load().catch((cause) => setMessage(pesanDari(cause)));
  }, [load]);

  async function attempt(action: () => Promise<string | null>) {
    setBusy(true);
    setMessage(null);
    try {
      setMessage(await action());
      onDone();
      await load();
    } catch (cause) {
      setMessage(pesanDari(cause));
    } finally {
      setBusy(false);
    }
  }

  const hubungkan = () =>
    attempt(async () => {
      const { message: text } = await call<{ message: string }>(
        "/me/wallet/challenge",
        { body: {} },
      );
      const provider = await wallet.getEthereumProvider();
      const signature = await provider.request({
        method: "personal_sign",
        params: [text, wallet.address],
      });
      await call("/me/wallet", {
        body: { address: wallet.address, signature },
      });
      return "Wallet terhubung ke akunmu.";
    });

  const setor = () =>
    attempt(async () => {
      if (!info) return null;
      const done = await setorDariWallet(call, wallet, info, nominal);
      if (done) setAmount("");
      return done
        ? `${formatRupiah(nominal)} masuk ke saldo Lokartha.`
        : "Transaksi terkirim. Saldo masuk sendiri begitu jaringan selesai memprosesnya.";
    });

  const tarik = () =>
    attempt(async () => {
      const result = await call<{ status: string }>(
        "/wallet/withdrawals/wallet",
        { body: { amount: nominal } },
      );
      setAmount("");
      return result.status === "succeeded"
        ? `${formatRupiah(nominal)} dikirim ke wallet kamu.`
        : "Sedang dikirim ke wallet. Saldo wallet bertambah begitu selesai.";
    });

  return (
    <section className="dompet" aria-labelledby="wallet-judul">
      <div className="kartu p dompet-kepala">
        <h2 id="wallet-judul" className="kk b redup">
          Wallet kamu · {pendek(wallet.address)}
        </h2>
        <p className="n">{formatRupiah(diWallet)}</p>
        <p className="bantu">
          Token IDRX di wallet ini. Yang kamu danai diambil dari saldo Lokartha,
          jadi setor dulu kalau mau mendanai.
        </p>
      </div>

      {bound ? (
        <>
          <div className="pil">
            <button
              type="button"
              className={mode === "setor" ? "on" : undefined}
              aria-pressed={mode === "setor"}
              onClick={() => setMode("setor")}
            >
              Setor dari wallet
            </button>
            <button
              type="button"
              className={mode === "tarik" ? "on" : undefined}
              aria-pressed={mode === "tarik"}
              onClick={() => setMode("tarik")}
            >
              Tarik ke wallet
            </button>
          </div>
          <div className="kartu p">
            <label className="lbl" htmlFor="nominal-wallet">
              Nominal
            </label>
            <input
              id="nominal-wallet"
              className="inp"
              inputMode="numeric"
              autoComplete="off"
              value={nominal ? titik.format(nominal) : ""}
              aria-invalid={nominal > 0 && salah}
              onChange={(event) => setAmount(digitsOf(event.target.value))}
            />
            <div className="dompet-cepat">
              {CEPAT.map((pilihan) => (
                <button
                  key={pilihan.nilai}
                  type="button"
                  className={nominal === pilihan.nilai ? "chip c-n" : "chip"}
                  aria-pressed={nominal === pilihan.nilai}
                  onClick={() => setAmount(String(pilihan.nilai))}
                >
                  {pilihan.kata}
                </button>
              ))}
            </div>
            <p className="bantu">
              {mode === "setor"
                ? `Paling banyak ${formatRupiah(diWallet)}, sebesar yang ada di wallet. Kamu menyetujui satu transaksi di wallet-mu dan membayar biaya jaringannya.`
                : `Paling banyak ${formatRupiah(saldo)}, sebesar saldo Lokartha. Dikirim ke ${pendek(wallet.address)}, tanpa biaya.`}
            </p>
          </div>
          <button
            type="button"
            className="button primary btn btn-lebar"
            disabled={busy || salah}
            onClick={mode === "setor" ? setor : tarik}
          >
            {busy
              ? "Memproses…"
              : mode === "setor"
                ? `Setor ${formatRupiah(nominal)}`
                : `Tarik ${formatRupiah(nominal)}`}
          </button>
        </>
      ) : (
        <div className="kartu p">
          <p className="b">Hubungkan wallet ke akunmu</p>
          <p className="bantu">
            Satu tanda tangan, gratis dan tanpa transaksi. Ini membuktikan
            wallet {pendek(wallet.address)} milikmu, supaya setoran dan
            penarikan hanya lewat wallet ini.
            {boundAddress
              ? ` Akunmu terhubung ke wallet lain (${pendek(boundAddress)}); sambungkan wallet itu untuk setor dan tarik.`
              : ""}
          </p>
          {boundAddress ? null : (
            <button
              type="button"
              className="button primary btn btn-lebar"
              disabled={busy}
              onClick={hubungkan}
            >
              <Ikon nama="orang" />{" "}
              {busy ? "Menunggu tanda tangan…" : "Hubungkan wallet"}
            </button>
          )}
        </div>
      )}

      {message ? (
        <p className="notice" role="status">
          {message}
        </p>
      ) : null}

      <UsdcTopup dari={wallet.address} onDone={onDone} />

      {transfers.length > 0 ? (
        <>
          <div className="bag">
            <h2>Riwayat</h2>
          </div>
          <div className="kartu p akun-daftar">
            {transfers.slice(0, 8).map((row) => (
              <div key={row.id} className="li">
                <span
                  className={row.kind === "topup" ? "ico l" : "ico"}
                  aria-hidden="true"
                >
                  <Ikon nama={row.kind === "topup" ? "unduh" : "kirim"} />
                </span>
                <span className="t">
                  <b>{transferTitle(row)}</b>
                  <span>
                    {row.status === "succeeded"
                      ? ""
                      : row.status === "failed"
                        ? "Gagal · "
                        : "Menunggu · "}
                    {formatDay(row.createdAt)}
                  </span>
                </span>
                <b className="a">
                  {row.kind === "topup" ? "+" : "−"}
                  {formatRupiah(row.amount)}
                </b>
              </div>
            ))}
          </div>
        </>
      ) : null}
    </section>
  );
}
