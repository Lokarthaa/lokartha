"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import type { UsdcInfo } from "@/lib/wallet";
import { useWalletSendiri } from "./saldo-wallet";

/** What a lender's own wallet holds, shown on the Rak so they need not open Saldo to see it. */
export function DompetRingkas() {
  const call = useApi();
  const wallet = useWalletSendiri();
  const alamat = wallet?.address ?? null;
  const [idrx, setIdrx] = useState<number | null>(null);
  const [usdc, setUsdc] = useState<UsdcInfo | null>(null);

  useEffect(() => {
    if (!alamat) return;
    call<{ balance: string | null }>(`/wallet/idrx?address=${alamat}`)
      .then((r) =>
        setIdrx(r.balance === null ? null : Number(BigInt(r.balance) / 100n)),
      )
      .catch(() => {});
    call<UsdcInfo>(`/wallet/usdc?from=${alamat}`)
      .then(setUsdc)
      .catch(() => {});
  }, [call, alamat]);

  if (!alamat) return null;
  const jumlahUsdc =
    usdc?.balance != null ? Number(usdc.balance) / 1_000_000 : null;
  return (
    <div className="kartu p dompet-ringkas">
      <p className="k redup">
        Wallet kamu · {alamat.slice(0, 6)}…{alamat.slice(-4)}
      </p>
      <div className="dompet-ringkas-baris">
        <div>
          <span className="k redup">IDRX</span>
          <b className="n">{idrx === null ? "…" : formatRupiah(idrx)}</b>
        </div>
        <div>
          <span className="k redup">USDC</span>
          <b className="n">
            {jumlahUsdc === null
              ? "…"
              : `${jumlahUsdc.toLocaleString("id-ID", { maximumFractionDigits: 2 })}`}
          </b>
          {jumlahUsdc !== null && usdc ? (
            <span className="k redup">
              ≈ {formatRupiah(Math.floor(jumlahUsdc * usdc.idrPerUsdc))}
            </span>
          ) : null}
        </div>
      </div>
      <Link className="btn btn-garis btn-k" href="/saldo">
        Setor atau tukar USDC
      </Link>
    </div>
  );
}
