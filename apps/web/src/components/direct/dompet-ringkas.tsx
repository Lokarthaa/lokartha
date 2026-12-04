"use client";

import { usePrivy, useWallets } from "@privy-io/react-auth";
import Link from "next/link";
import { useEffect, useState } from "react";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import type { UsdcInfo } from "@/lib/wallet";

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
      <p className="k redup">
        {alamat.slice(0, 6)}…{alamat.slice(-4)}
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

/** The wallets a lender has connected and what each holds, on the Rak. */
export function DompetRingkas() {
  const { wallets } = useWallets();
  const { connectWallet } = usePrivy();
  const milik = wallets.filter((row) => row.walletClientType !== "privy");
  return (
    <div className="kartu p dompet-ringkas">
      <p className="b">Wallet kamu</p>
      {milik.length === 0 ? (
        <p className="bantu">
          Belum ada wallet tersambung. Sambungkan untuk melihat IDRX dan USDC.
        </p>
      ) : (
        milik.map((row) => (
          <BarisWallet key={row.address} alamat={row.address} />
        ))
      )}
      <div className="dompet-ringkas-aksi">
        <button
          type="button"
          className="btn btn-garis btn-k"
          onClick={() => connectWallet()}
        >
          {milik.length === 0 ? "Sambungkan wallet" : "Sambungkan wallet lain"}
        </button>
        <Link className="btn btn-garis btn-k" href="/saldo">
          Setor atau tukar USDC
        </Link>
      </div>
    </div>
  );
}
