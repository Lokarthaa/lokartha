"use client";

import {
  PAYOUT_DESTINATION_CODES,
  PAYOUT_DESTINATIONS,
  type PayoutDestination,
} from "@lokartha/shared";
import { useState } from "react";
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
  { label: "Dompet digital", wallet: true },
  { label: "Bank", wallet: false },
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
      className="form"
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
      <h2>Kirim uang</h2>
      <p className="muted">
        Bayar supplier, atau pindahkan ke rekening dan dompet digital kamu
        sendiri.
      </p>
      <label>
        Tujuan
        <select
          value={bank}
          onChange={(e) => setBank(e.target.value as PayoutDestination)}
        >
          {GROUPS.map((group) => (
            <optgroup key={group.label} label={group.label}>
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
      </label>
      <label>
        {toWallet ? "Nomor HP penerima" : "Nomor rekening penerima"}
        <input
          inputMode="numeric"
          value={accountNumber}
          onChange={(e) => setAccountNumber(e.target.value)}
          placeholder={toWallet ? "081234567890" : "1234567890"}
        />
      </label>
      <label>
        Nama penerima
        <input
          maxLength={120}
          value={accountHolder}
          onChange={(e) => setAccountHolder(e.target.value)}
          placeholder="Toko Grosir Jaya"
        />
      </label>
      <label>
        Nominal (Rp)
        <input
          inputMode="numeric"
          value={raw}
          onChange={(e) => setRaw(e.target.value)}
        />
        <span className="muted">Saldo kamu {formatRupiah(balance)}.</span>
      </label>
      <label>
        Catatan untuk penerima (boleh dikosongkan)
        <input
          maxLength={60}
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="Bayar stok beras"
        />
      </label>
      {touched && problem ? <p className="error">{problem}</p> : null}
      <button
        type="submit"
        className="button primary block"
        disabled={busy !== null || problem !== null}
      >
        {busy === "withdraw" ? "Mengirim…" : `Kirim ${formatRupiah(amount)}`}
      </button>
      <button type="button" className="link" onClick={onCancel}>
        Batal
      </button>
    </form>
  );
}
