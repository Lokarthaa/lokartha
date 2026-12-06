"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
import { Layar } from "@/components/d/layar";
import { NumberTicker } from "@/components/hantui/number-ticker";
import type { LendingParams } from "@/lib/api";
import { running } from "@/lib/direct";
import { formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import { BingkaiCtx, RepayingCard } from "./borrower-screens";
import { Gerbang } from "./pilih-peran";
import { useOverview } from "./use-overview";
import { WalletPanel } from "./wallet-panel";

const KEPALA = {
  judul: "Bayar",
  sub: "Cicilan dan uang keluar dari saldomu.",
};

/** The borrower's Bayar tab: the installment due, and money in or out of the saldo. */
export function Bayar() {
  const { ready } = usePrivy();
  if (!ready) {
    return (
      <Layar peran="peminjam" {...KEPALA} hias="matahari">
        <Loading label="Menyiapkan…" />
      </Layar>
    );
  }
  return (
    <Gerbang peran="borrower">
      <Isi />
    </Gerbang>
  );
}

function Isi() {
  const { overview, wallet, error, busy, run, call } = useOverview();
  const [demoTools, setDemoTools] = useState(false);
  const [pilih, setPilih] = useState<string | null>(null);
  useEffect(() => {
    call<LendingParams>("/lending/params")
      .then((params) => setDemoTools(params.demoTools))
      .catch(() => {});
  }, [call]);

  if (!overview || !wallet) {
    return (
      <Layar peran="peminjam" {...KEPALA} hias="matahari">
        {error ? (
          <p className="notice error" role="alert">
            {error}
          </p>
        ) : (
          <Loading label="Memuat…" />
        )}
      </Layar>
    );
  }
  const semua = running(overview.borrowing);
  const berjalan = semua.find((loan) => loan.id === pilih) ?? semua[0];
  const atas = (
    <>
      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}
      <div className="kartu p bayar-saldo">
        <p className="k redup">Saldo kamu</p>
        <p className="n bayar-angka">
          <NumberTicker value={wallet.balance} prefix="Rp" trigger="mount" />
        </p>
        <p className="kk redup">
          {semua.length > 0
            ? `Sisa yang harus dibayar ${formatRupiah(
                semua.reduce((total, loan) => total + loan.outstanding, 0),
              )}.`
            : "Tidak ada cicilan yang berjalan."}
        </p>
      </div>
      {semua.length > 1 ? (
        <div className="pil">
          {semua.map((loan) => (
            <button
              key={loan.id}
              type="button"
              className={loan.id === berjalan?.id ? "on" : undefined}
              aria-pressed={loan.id === berjalan?.id}
              onClick={() => setPilih(loan.id)}
            >
              {loan.businessName} · {formatRupiah(loan.amount)}
            </button>
          ))}
        </div>
      ) : null}
    </>
  );
  const bawah = (
    <>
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

  // A running loan brings its own page, so the saldo and the money tools ride in it.
  if (berjalan) {
    return (
      <BingkaiCtx.Provider value={{ atas, bawah }}>
        <RepayingCard
          key={berjalan.id}
          loan={berjalan}
          busy={busy}
          run={run}
          balance={wallet.balance}
          kepala={KEPALA}
        />
      </BingkaiCtx.Provider>
    );
  }
  return (
    <Layar peran="peminjam" {...KEPALA} hias="matahari">
      <div className="isi-tumpuk borrower">
        {atas}
        <div className="kartu p">
          <p className="b">Belum ada cicilan</p>
          <p className="bantu">
            Begitu pengajuanmu terkumpul penuh dan cair, cicilannya muncul di
            sini.
          </p>
        </div>
        {bawah}
      </div>
    </Layar>
  );
}
