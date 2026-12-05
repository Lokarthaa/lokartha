"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useEffect, useState } from "react";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import type { UsdcInfo } from "@/lib/wallet";
import { useWalletSendiri } from "./saldo-wallet";

interface Isi {
  idrx: number | null;
  usdc: UsdcInfo | null;
}

/** One connected wallet and what it holds. */
function BarisWallet({ alamat }: { alamat: string }) {
  const call = useApi();
  const [isi, setIsi] = useState<Isi>({ idrx: null, usdc: null });
  useEffect(() => {
    call<{ balance: string | null }>(`/wallet/idrx?address=${alamat}`)
      .then((r) =>
        setIsi((now) => ({
          ...now,
          idrx: r.balance === null ? null : Number(BigInt(r.balance) / 100n),
        })),
      )
      .catch(() => {});
    call<UsdcInfo>(`/wallet/usdc?from=${alamat}`)
      .then((usdc) => setIsi((now) => ({ ...now, usdc })))
      .catch(() => {});
  }, [call, alamat]);
  const jumlah =
    isi.usdc?.balance != null ? Number(isi.usdc.balance) / 1_000_000 : null;
  return (
    <div className="dompet-ringkas-wallet">
      <p className="dompet-alamat">
        {alamat.slice(0, 6)} •••• {alamat.slice(-4)}
      </p>
      <div className="dompet-ringkas-baris">
        <div>
          <span className="k redup">IDRX</span>
          <b className="n">
            {isi.idrx === null ? "…" : formatRupiah(isi.idrx)}
          </b>
        </div>
        <div>
          <span className="k redup">USDC</span>
          <b className="n">
            {jumlah === null
              ? "…"
              : jumlah.toLocaleString("id-ID", { maximumFractionDigits: 2 })}
          </b>
          {jumlah !== null && isi.usdc ? (
            <span className="k redup">
              ≈ {formatRupiah(Math.floor(jumlah * isi.usdc.idrPerUsdc))}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** The wallet the lender connected, drawn as a card, with what it holds. */
export function DompetRingkas() {
  const { connectWallet } = usePrivy();
  const wallet = useWalletSendiri();
  if (!wallet) {
    return (
      <div className="kartu p dompet-ringkas">
        <p className="b">Punya wallet sendiri?</p>
        <p className="bantu">
          Sambungkan untuk melihat IDRX dan USDC, lalu danai langsung dari sana.
        </p>
        <button
          type="button"
          className="btn btn-garis btn-k"
          onClick={() => connectWallet()}
        >
          Sambungkan wallet
        </button>
      </div>
    );
  }
  return (
    <div className="dompet-kartu">
      <div className="dompet-kartu-atas">
        <span className="dompet-chip" aria-hidden="true" />
        <span className="dompet-jaringan">Base Sepolia</span>
      </div>
      <BarisWallet alamat={wallet.address} />
      <div className="dompet-ringkas-aksi">
        <Link className="btn btn-krem btn-k" href="/saldo">
          Setor atau tukar USDC
        </Link>
      </div>
    </div>
  );
}
