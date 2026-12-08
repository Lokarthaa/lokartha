"use client";

import { useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Layar } from "@/components/d/layar";
import { NumberTicker } from "@/components/hantui/number-ticker";
import { useBayarCicilan } from "@/components/saldo-wallet-bind";
import type { LendingParams } from "@/lib/api";
import { nextInstallment } from "@/lib/borrower";
import { running } from "@/lib/direct";
import { formatHari, formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import { BingkaiCtx, RepayingCard } from "./borrower-screens";
import { BuktiOnchain } from "./bukti-onchain";
import type { ItemBayar } from "./lembar-uang";
import { Gerbang } from "./pilih-peran";
import { useOverview } from "./use-overview";
import { WalletPanel } from "./wallet-panel";

/** The Bayar tab's title and line, in the language in use. */
function useKepala() {
  const t = useT();
  return {
    judul: t("Bayar", "Pay"),
    sub: t(
      "Cicilan dan uang keluar dari saldomu.",
      "Payments, and money going out of your balance.",
    ),
  };
}

/** The borrower's Bayar tab: the installment due, and money in or out of the saldo. */
export function Bayar() {
  // Gerbang opens at once with the side seen before; Privy need not have loaded.
  return (
    <Gerbang peran="borrower">
      <Isi />
    </Gerbang>
  );
}

function Isi() {
  const t = useT();
  const KEPALA = useKepala();
  const { overview, wallet, error, busy, run, call } = useOverview();
  const bayarCicilan = useBayarCicilan();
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
          <Loading label={t("Memuat…", "Loading…")} />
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
        <p className="k redup">{t("Saldo kamu", "Your balance")}</p>
        <p className="n bayar-angka">
          <NumberTicker value={wallet.balance} prefix="Rp" trigger="mount" />
        </p>
        <p className="kk redup">
          {semua.length > 0
            ? `${t("Sisa yang harus dibayar", "Left to pay")} ${formatRupiah(
                semua.reduce((total, loan) => total + loan.outstanding, 0),
              )}.`
            : t("Tidak ada cicilan yang berjalan.", "No payments running.")}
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
  // Each running loan's next payment, payable from the saldo or the gateway.
  const cicilan: ItemBayar[] = semua.map((loan) => {
    const next = nextInstallment(loan.installments);
    const amount = (next?.amount ?? loan.outstanding) + loan.lateFee;
    const seq = loan.installments
      .filter((row) => row.status === "due")
      .sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0]?.seq;
    return {
      id: `cicilan-${loan.id}`,
      judul: seq
        ? t(
            `Cicilan ${seq} · ${loan.businessName}`,
            `Payment ${seq} · ${loan.businessName}`,
          )
        : t(`Cicilan · ${loan.businessName}`, `Payment · ${loan.businessName}`),
      sub: next
        ? t(
            `Jatuh tempo ${formatHari(next.dueDate, "id")}`,
            `Due ${formatHari(next.dueDate, "en")}`,
          )
        : t("Sisa pinjaman", "Rest of the loan"),
      ikon: "kalender",
      warna: "var(--langit-muda)",
      nominal: amount,
      cicilan: {
        amount,
        onSaldo: async () => {
          await bayarCicilan(loan.id, amount);
        },
        onHalaman: async () => {
          const { origin, pathname } = window.location;
          const created = await call<{ paymentUrl: string }>(
            `/direct-loans/${loan.id}/payments/checkout`,
            { body: { amount, returnUrl: `${origin}${pathname}` } },
          );
          window.location.assign(created.paymentUrl);
        },
      },
    };
  });
  const bawah = (
    <>
      <div className="bag">
        <h2>{t("Isi saldo dan kirim uang", "Top up and send money")}</h2>
      </div>
      <WalletPanel
        wallet={wallet}
        busy={busy}
        run={run}
        demoTools={demoTools}
        tarikLabel={t("Kirim ke bank", "Send to bank")}
        bayarItems={cicilan}
        awam
      />
      <BuktiOnchain awam />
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
          <p className="b">{t("Belum ada cicilan", "No payments yet")}</p>
          <p className="bantu">
            {t(
              "Begitu pengajuanmu terkumpul penuh dan cair, cicilannya muncul di sini.",
              "Once your application is fully funded and paid out, its payments show up here.",
            )}
          </p>
        </div>
        {bawah}
      </div>
    </Layar>
  );
}
