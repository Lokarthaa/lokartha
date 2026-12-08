"use client";

import { type ConnectedWallet, useWallets } from "@privy-io/react-auth";
import { useCallback, useEffect, useRef, useState } from "react";
import { type Address, encodeFunctionData, type Hex, parseAbi } from "viem";
import { type Terjemah, useBahasa, useT } from "@/components/d/bahasa";
import { TransaksiBerhasil } from "@/components/d/berhasil";
import { Ikon } from "@/components/d/ikon";
import { useIzinSaldo } from "@/components/saldo-wallet-bind";
import { errorMessage } from "@/lib/api";
import type { Teks } from "@/lib/bahasa";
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
  /** Where a deposit goes: custody, or the saldo wallet once the saldo is on chain. */
  depositTo?: Address;
  balance: string | null;
}

/** MockIDRX has 2 decimals: 100 units are one Rupiah. */
const rupiahDari = (units: string | null): number =>
  units === null ? 0 : Number(BigInt(units) / 100n);

const pendek = (alamat: string): string =>
  `${alamat.slice(0, 6)}…${alamat.slice(-4)}`;

const MESSAGES: Record<string, Teks> = {
  WALLET_NOT_BOUND: {
    id: "Wallet ini belum terhubung ke akunmu.",
    en: "This wallet isn't linked to your account yet.",
  },
  DEPOSIT_NOT_FOUND: {
    id: "Transaksinya belum terbaca di jaringan. Coba lagi sebentar.",
    en: "The transaction isn't on the network yet. Try again in a moment.",
  },
  DEPOSIT_NOT_YOURS: {
    id: "Transaksi ini bukan dari wallet yang terhubung ke akunmu.",
    en: "This transaction isn't from the wallet linked to your account.",
  },
  SALDO_WALLET_NOT_BOUND: {
    id: "Saldomu sedang disiapkan. Coba lagi sebentar.",
    en: "Your balance is still being set up. Try again in a moment.",
  },
  INSUFFICIENT_BALANCE: {
    id: "Saldo di Lokartha tidak cukup.",
    en: "Your Lokartha balance isn't enough.",
  },
  PAYOUT_FAILED: {
    id: "Pengiriman ke wallet gagal. Saldomu tidak berkurang.",
    en: "Sending to the wallet failed. Your balance didn't change.",
  },
  CHAIN_UNAVAILABLE: {
    id: "Jaringan belum bisa dihubungi. Coba lagi sebentar.",
    en: "We can't reach the network right now. Try again in a moment.",
  },
};
const pesanDari = (cause: unknown, t: Terjemah): string => {
  const code =
    cause instanceof Error && "code" in cause
      ? String((cause as { code: unknown }).code)
      : "";
  const kenal = MESSAGES[code];
  if (kenal) return t(kenal);
  const text = String((cause as { message?: unknown })?.message ?? cause);
  if (/reject|denied|cancel/i.test(text))
    return t(
      "Kamu membatalkan permintaan di wallet.",
      "You cancelled the request in your wallet.",
    );
  return t(errorMessage(cause), errorMessage(cause, "en"));
};

/**
 * Sends IDRX from the lender's wallet to custody and has the server count it.
 * Returns false when the network is still processing it, so the saldo arrives a little later.
 */
export async function setorDariWallet(
  call: ApiCall,
  wallet: ConnectedWallet,
  info: {
    chainId: number;
    token: Address;
    custody: Address;
    depositTo?: Address;
  },
  rupiah: number,
  /** Told the transfer's hash as soon as the wallet sent it. */
  onHash?: (hash: Hex) => void,
): Promise<boolean> {
  await wallet.switchChain(info.chainId);
  const provider = await wallet.getEthereumProvider();
  const data = encodeFunctionData({
    abi: TRANSFER,
    functionName: "transfer",
    args: [info.depositTo ?? info.custody, BigInt(rupiah) * 100n],
  });
  const hash = (await provider.request({
    method: "eth_sendTransaction",
    params: [{ from: wallet.address, to: info.token, data }],
  })) as Hex;
  onHash?.(hash);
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
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const call = useApi();
  const izin = useIzinSaldo();
  const [info, setInfo] = useState<InfoIdrx | null>(null);
  const [mode, setMode] = useState<"setor" | "tarik">("setor");
  const [amount, setAmount] = useState("500000");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [bukti, setBukti] = useState<{
    arah: "setor" | "tarik";
    jumlah: number;
    selesai: boolean;
    txHash: string | null;
  } | null>(null);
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
    load().catch((cause) => setMessage(pesanDari(cause, t)));
  }, [load, t]);

  async function attempt(action: () => Promise<string | null>) {
    setBusy(true);
    setMessage(null);
    try {
      setMessage(await action());
      onDone();
      await load();
    } catch (cause) {
      setMessage(pesanDari(cause, t));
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
      return t("Wallet terhubung ke akunmu.", "Wallet linked to your account.");
    });

  const setor = () =>
    attempt(async () => {
      if (!info) return null;
      let txHash: string | null = null;
      const done = await setorDariWallet(call, wallet, info, nominal, (h) => {
        txHash = h;
      });
      if (done) setAmount("");
      setBukti({ arah: "setor", jumlah: nominal, selesai: done, txHash });
      return done
        ? t(
            `${formatRupiah(nominal)} masuk ke saldo Lokartha.`,
            `${formatRupiah(nominal)} went into your Lokartha balance.`,
          )
        : t(
            "Transaksi terkirim. Saldo masuk sendiri begitu jaringan selesai memprosesnya.",
            "Transaction sent. Your balance updates once the network has processed it.",
          );
    });

  const tarik = () =>
    attempt(async () => {
      const authorization = await izin("transfer", nominal);
      const result = await call<{ status: string; txHash?: string }>(
        "/wallet/withdrawals/wallet",
        {
          body: {
            amount: nominal,
            ...(authorization ? { authorization } : {}),
          },
        },
      );
      setAmount("");
      setBukti({
        arah: "tarik",
        jumlah: nominal,
        selesai: result.status === "succeeded",
        txHash: result.txHash ?? null,
      });
      return result.status === "succeeded"
        ? t(
            `${formatRupiah(nominal)} dikirim ke wallet kamu.`,
            `${formatRupiah(nominal)} sent to your wallet.`,
          )
        : t(
            "Sedang dikirim ke wallet. Saldo wallet bertambah begitu selesai.",
            "Sending to your wallet. Its balance goes up once it's done.",
          );
    });

  return (
    <section className="dompet" aria-labelledby="wallet-judul">
      {bukti ? (
        <TransaksiBerhasil
          judul={
            bukti.selesai
              ? t("Transaksi berhasil", "Transaction successful")
              : t("Transaksi terkirim", "Transaction sent")
          }
          jumlah={bukti.jumlah}
          pesan={
            bukti.arah === "setor"
              ? bukti.selesai
                ? t(
                    "Uangnya sudah masuk ke saldo Lokartha.",
                    "The money is in your Lokartha balance.",
                  )
                : t(
                    "Saldo bertambah sendiri begitu jaringan selesai memprosesnya.",
                    "Your balance updates once the network has processed it.",
                  )
              : bukti.selesai
                ? t(
                    "Uangnya sudah dikirim ke wallet kamu.",
                    "The money has been sent to your wallet.",
                  )
                : t(
                    "Sedang dikirim ke wallet. Saldo wallet bertambah begitu selesai.",
                    "Sending to your wallet. Its balance goes up once it's done.",
                  )
          }
          rincian={[
            [
              t("Jenis", "Type"),
              bukti.arah === "setor"
                ? t("Dari wallet ke saldo", "Wallet to balance")
                : t("Dari saldo ke wallet", "Balance to wallet"),
            ],
            [t("Wallet", "Wallet"), pendek(wallet.address)],
          ]}
          txHash={bukti.txHash}
          tombol={t("Selesai", "Done")}
          onTutup={() => setBukti(null)}
        />
      ) : null}
      <div className="kartu p dompet-kepala">
        <h2 id="wallet-judul" className="kk b redup">
          {t("Wallet kamu", "Your wallet")} · {pendek(wallet.address)}
        </h2>
        <p className="n">{formatRupiah(diWallet)}</p>
        <p className="bantu">
          {t(
            "Token IDRX di wallet ini. Yang kamu danai diambil dari saldo Lokartha, jadi setor dulu kalau mau mendanai.",
            "The IDRX tokens in this wallet. Funding comes out of your Lokartha balance, so deposit first if you want to fund.",
          )}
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
              {t("Setor dari wallet", "Deposit from wallet")}
            </button>
            <button
              type="button"
              className={mode === "tarik" ? "on" : undefined}
              aria-pressed={mode === "tarik"}
              onClick={() => setMode("tarik")}
            >
              {t("Tarik ke wallet", "Withdraw to wallet")}
            </button>
          </div>
          <div className="kartu p">
            <label className="lbl" htmlFor="nominal-wallet">
              {t("Nominal", "Amount")}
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
                ? t(
                    `Paling banyak ${formatRupiah(diWallet)}, sebesar yang ada di wallet. Kamu menyetujui satu transaksi di wallet-mu dan membayar biaya jaringannya.`,
                    `Up to ${formatRupiah(diWallet)}, what's in the wallet. You approve one transaction in your wallet and pay its network fee.`,
                  )
                : t(
                    `Paling banyak ${formatRupiah(saldo)}, sebesar saldo Lokartha. Dikirim ke ${pendek(wallet.address)}, tanpa biaya.`,
                    `Up to ${formatRupiah(saldo)}, your Lokartha balance. Sent to ${pendek(wallet.address)}, free.`,
                  )}
            </p>
          </div>
          <button
            type="button"
            className="button primary btn btn-lebar"
            disabled={busy || salah}
            onClick={mode === "setor" ? setor : tarik}
          >
            {busy
              ? t("Memproses…", "Processing…")
              : mode === "setor"
                ? t(
                    `Setor ${formatRupiah(nominal)}`,
                    `Deposit ${formatRupiah(nominal)}`,
                  )
                : t(
                    `Tarik ${formatRupiah(nominal)}`,
                    `Withdraw ${formatRupiah(nominal)}`,
                  )}
          </button>
        </>
      ) : (
        <div className="kartu p">
          <p className="b">
            {t("Hubungkan wallet ke akunmu", "Link a wallet to your account")}
          </p>
          <p className="bantu">
            {t(
              <>
                Satu tanda tangan, gratis dan tanpa transaksi. Ini membuktikan
                wallet {pendek(wallet.address)} milikmu, supaya setoran dan
                penarikan hanya lewat wallet ini.
              </>,
              <>
                One signature, free and with no transaction. It proves wallet{" "}
                {pendek(wallet.address)} is yours, so deposits and withdrawals
                only go through this wallet.
              </>,
            )}
            {boundAddress
              ? t(
                  ` Akunmu terhubung ke wallet lain (${pendek(boundAddress)}); sambungkan wallet itu untuk setor dan tarik.`,
                  ` Your account is linked to another wallet (${pendek(boundAddress)}); connect that one to deposit and withdraw.`,
                )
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
              {busy
                ? t("Menunggu tanda tangan…", "Waiting for signature…")
                : t("Hubungkan wallet", "Link wallet")}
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
        <div className="riwayat-transfer">
          <div className="bag">
            <h2>{t("Riwayat", "History")}</h2>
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
                  <b>{transferTitle(row, bhs)}</b>
                  <span>
                    {row.status === "succeeded"
                      ? ""
                      : row.status === "failed"
                        ? t("Gagal · ", "Failed · ")
                        : t("Menunggu · ", "Pending · ")}
                    {formatDay(row.createdAt, bhs)}
                  </span>
                </span>
                <b className="a">
                  {row.kind === "topup" ? "+" : "−"}
                  {formatRupiah(row.amount)}
                </b>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}
