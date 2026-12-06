"use client";

import {
  PAYOUT_DESTINATION_CODES,
  PAYOUT_DESTINATIONS,
  type PayoutDestination,
} from "@lokartha/shared";
import { useState } from "react";
import { useT } from "@/components/d/bahasa";
import { formatRupiah } from "@/lib/loan";
import { transferProblem } from "@/lib/wallet";

export interface Transfer {
  amount: number;
  bank: PayoutDestination;
  accountNumber: string;
  accountHolder: string;
  note?: string;
}

const GROUPS = [
  { label: { id: "Dompet digital", en: "E-wallets" }, wallet: true },
  { label: { id: "Bank", en: "Banks" }, wallet: false },
];

/** Sends saldo to a supplier, or to one's own bank account or e-wallet. */
export function SendForm({
  balance,
  busy,
  onSend,
  onCancel,
}: {
  balance: number;
  busy: string | null;
  onSend: (transfer: Transfer) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [bank, setBank] = useState<PayoutDestination>("BCA");
  const [raw, setRaw] = useState("");
  const [accountNumber, setAccountNumber] = useState("");
  const [accountHolder, setAccountHolder] = useState("");
  const [note, setNote] = useState("");
  const amount = Number(raw.replace(/\D/g, "")) || 0;
  const number = accountNumber.replace(/[\s-]/g, "");
  const problem = transferProblem({
    channel: bank,
    amount,
    accountNumber: number,
    accountHolder,
    balance,
  });
  const toWallet = PAYOUT_DESTINATIONS[bank].wallet;
  const touched = raw !== "" || accountNumber !== "" || accountHolder !== "";

  return (
    <form
      className="kirim-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (problem) return;
        onSend({
          amount,
          bank,
          accountNumber: number,
          accountHolder: accountHolder.trim(),
          ...(note.trim() ? { note: note.trim() } : {}),
        });
      }}
    >
      <h2 className="j4 j">{t("Kirim uang", "Send money")}</h2>
      <p className="k redup">
        {t(
          "Bayar supplier, atau pindahkan ke rekening dan dompet digital kamu sendiri.",
          "Pay a supplier, or move money to your own bank account or e-wallet.",
        )}
      </p>
      <div>
        <label className="lbl" htmlFor="kirim-tujuan">
          {t("Tujuan", "Send to")}
        </label>
        <select
          id="kirim-tujuan"
          className="inp"
          value={bank}
          onChange={(e) => setBank(e.target.value as PayoutDestination)}
        >
          {GROUPS.map((group) => (
            <optgroup key={group.label.id} label={t(group.label)}>
              {PAYOUT_DESTINATION_CODES.filter(
                (code) => PAYOUT_DESTINATIONS[code].wallet === group.wallet,
              ).map((code) => (
                <option key={code} value={code}>
                  {PAYOUT_DESTINATIONS[code].name}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </div>
      <div>
        <label className="lbl" htmlFor="kirim-nomor">
          {toWallet
            ? t("Nomor HP penerima", "Recipient's phone number")
            : t("Nomor rekening penerima", "Recipient's account number")}
        </label>
        <input
          id="kirim-nomor"
          className="inp s"
          inputMode="numeric"
          value={accountNumber}
          onChange={(e) => setAccountNumber(e.target.value)}
          placeholder={toWallet ? "081234567890" : "1234567890"}
        />
      </div>
      <div>
        <label className="lbl" htmlFor="kirim-nama">
          {t("Nama penerima", "Recipient's name")}
        </label>
        <input
          id="kirim-nama"
          className="inp s"
          maxLength={120}
          value={accountHolder}
          onChange={(e) => setAccountHolder(e.target.value)}
          placeholder={t("Toko Grosir Jaya", "Toko Grosir Jaya")}
        />
      </div>
      <div>
        <label className="lbl" htmlFor="kirim-nominal">
          Nominal
        </label>
        <input
          id="kirim-nominal"
          className="inp"
          inputMode="numeric"
          autoComplete="off"
          value={amount ? amount.toLocaleString("id-ID") : ""}
          onChange={(e) => setRaw(e.target.value.replace(/\D/g, ""))}
        />
        <p className="bantu">
          {t(
            <>Paling banyak {formatRupiah(balance)}, saldo kamu sekarang.</>,
            <>Up to {formatRupiah(balance)}, your current balance.</>,
          )}
        </p>
      </div>
      <div>
        <label className="lbl" htmlFor="kirim-catatan">
          {t(
            "Catatan untuk penerima (boleh dikosongkan)",
            "Note for the recipient (optional)",
          )}
        </label>
        <input
          id="kirim-catatan"
          className="inp s"
          maxLength={60}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder={t("Bayar stok beras", "Paying for rice stock")}
        />
      </div>
      {touched && problem ? (
        <p className="bantu salah" role="alert">
          {problem}
        </p>
      ) : null}
      <button
        type="submit"
        className="button primary btn btn-lebar"
        disabled={busy !== null || problem !== null}
      >
        {busy === "withdraw"
          ? t(t("Mengirim…", "Sending…"), "Sending…")
          : t(`Kirim ${formatRupiah(amount)}`, `Send ${formatRupiah(amount)}`)}
      </button>
      <button type="button" className="link" onClick={onCancel}>
        {t("Batal", "Cancel")}
      </button>
    </form>
  );
}
