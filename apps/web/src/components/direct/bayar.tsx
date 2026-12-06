"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
import { Layar } from "@/components/d/layar";
import { NumberTicker } from "@/components/hantui/number-ticker";
import type { LendingParams } from "@/lib/api";
import { formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import { RepayingCard } from "./borrower-screens";
import { Gerbang } from "./pilih-peran";
import { useOverview } from "./use-overview";
import { WalletPanel } from "./wallet-panel";

/** The borrower's Bayar tab: the installment due, and money in or out of the saldo. */
export function Bayar() {
  return (
    <Gerbang peran="borrower">
      <IsiBayar />
    </Gerbang>
  );
}

function IsiBayar() {
  const { ready } = usePrivy();
  return (
    <Layar
      peran="peminjam"
      judul="Bayar"
      sub="Cicilan dan uang keluar dari saldomu."
      hias="matahari"
    >
      {ready ? <Isi /> : <Loading label="Menyiapkan…" />}
    </Layar>
  );
}

function Isi() {
  const { overview, wallet, error, busy, run, call } = useOverview();
  const [demoTools, setDemoTools] = useState(false);
  useEffect(() => {
    call<LendingParams>("/lending/params")
      .then((params) => setDemoTools(params.demoTools))
      .catch(() => {});
  }, [call]);

  if (!overview || !wallet) {
    return error ? (
      <p className="notice error" role="alert">
        {error}
      </p>
    ) : (
      <Loading label="Memuat…" />
    );
  }
  const berjalan = overview.borrowing.filter(
    (loan) => loan.status === "active" || loan.status === "defaulted",
  );
  const sisa = berjalan.reduce((sum, loan) => sum + loan.outstanding, 0);

  return (
    <>
      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="melayang kartu p bayar-saldo">
        <p className="k redup">Saldo kamu</p>
        <p className="n bayar-angka">
          <NumberTicker value={wallet.balance} prefix="Rp" trigger="mount" />
        </p>
        <p className="kk redup">
          {berjalan.length > 0
            ? `Sisa yang harus dibayar ${formatRupiah(sisa)}.`
            : "Tidak ada cicilan yang berjalan."}
        </p>
      </div>

      <div className="bag">
        <h2>Cicilan</h2>
      </div>
      {berjalan.length > 0 ? (
        berjalan.map((loan) => (
          <RepayingCard
            key={loan.id}
            loan={loan}
            busy={busy}
            run={run}
            balance={wallet.balance}
          />
        ))
      ) : (
        <div className="kartu p">
          <p className="b">Belum ada cicilan</p>
          <p className="bantu">
            Begitu pengajuanmu terkumpul penuh dan cair, cicilannya muncul di
            sini.
          </p>
        </div>
      )}

      <div className="bag">
        <h2>Isi saldo dan kirim uang</h2>
      </div>
      <WalletPanel
        wallet={wallet}
        busy={busy}
        run={run}
        demoTools={demoTools}
        kepala={false}
        tarikLabel="Kirim ke bank"
      />
    </>
  );
}
