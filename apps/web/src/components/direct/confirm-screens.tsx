"use client";

import { PAYOUT_DESTINATIONS, VIRTUAL_ACCOUNT_BANKS } from "@lokartha/shared";
import { useState } from "react";
import { formatDay, formatRupiah } from "@/lib/loan";

/** What `GET /buyer-invoices/:id` answers. */
export interface BuyerInvoice {
  status: "waiting" | "confirmed" | "denied" | "closed";
  /** The signed-in account is the one that answered. */
  mine: boolean;
  sellerName: string;
  buyerName: string;
  invoiceAmount: number;
  issueDate: string;
  dueDate: string;
  owed: number;
  /** The money has been paid out and the invoice can be paid. */
  paying: boolean;
  paid: boolean;
  account: {
    id: string;
    bank: string;
    accountNumber: string;
    amount: number;
  } | null;
  /** Test mode: a payment can be marked as made. */
  demo: boolean;
}

function Facts({ invoice }: { invoice: BuyerInvoice }) {
  return (
    <dl className="facts">
      <dt>Dari</dt>
      <dd>{invoice.sellerName}</dd>
      <dt>Kepada</dt>
      <dd>{invoice.buyerName}</dd>
      <dt>Nilai faktur</dt>
      <dd>
        <strong>{formatRupiah(invoice.invoiceAmount)}</strong>
      </dd>
      <dt>Terbit</dt>
      <dd>{formatDay(invoice.issueDate)}</dd>
      <dt>Jatuh tempo</dt>
      <dd>{formatDay(invoice.dueDate)}</dd>
    </dl>
  );
}

const bankName = (code: string): string =>
  PAYOUT_DESTINATIONS[code as keyof typeof PAYOUT_DESTINATIONS]?.name ?? code;

/** The buyer's page: confirm the invoice is real, later pay it. */
export function InvoiceConfirmView({
  invoice,
  busy,
  onAnswer,
  onPay,
  onSimulate,
}: {
  invoice: BuyerInvoice;
  busy: string | null;
  onAnswer: (agree: boolean) => void;
  onPay: (bank: string) => void;
  onSimulate: () => void;
}) {
  const [agreed, setAgreed] = useState(false);
  const [bank, setBank] = useState<string>(VIRTUAL_ACCOUNT_BANKS[0]);

  if (invoice.status === "waiting") {
    return (
      <section className="task">
        <h2>Konfirmasi faktur</h2>
        <p className="muted">
          {invoice.sellerName} menyatakan {invoice.buyerName} belum membayar
          faktur ini, dan ingin mencairkan sebagian nilainya lebih dulu.
        </p>
        <Facts invoice={invoice} />
        <label className="agree">
          <input
            type="checkbox"
            checked={agreed}
            onChange={(event) => setAgreed(event.target.checked)}
          />
          <span>
            Saya berwenang mewakili {invoice.buyerName}. Faktur ini benar, belum
            dibayar, dan akan dibayar lewat nomor yang tampil di halaman ini.
          </span>
        </label>
        <button
          type="button"
          className="button primary block"
          disabled={busy !== null || !agreed}
          onClick={() => onAnswer(true)}
        >
          {busy === "answer" ? "Mengirim…" : "Benar, faktur ini milik mereka"}
        </button>
        <button
          type="button"
          className="button block"
          disabled={busy !== null}
          onClick={() => onAnswer(false)}
        >
          Bukan, ada yang salah
        </button>
        <p className="muted small">
          Kamu tidak perlu mendaftar. Halaman ini hanya untuk faktur ini.
        </p>
      </section>
    );
  }

  if (invoice.status !== "confirmed" || !invoice.mine) {
    return (
      <section className="task">
        <h2>Faktur tidak bisa diproses</h2>
        <p className="muted">
          {invoice.status === "denied"
            ? "Faktur ini sudah ditandai tidak benar."
            : invoice.status === "confirmed"
              ? "Faktur ini sudah dikonfirmasi dari akun lain."
              : "Tautan ini sudah tidak berlaku. Minta penjual mengirim ulang."}
        </p>
      </section>
    );
  }

  return (
    <section className="task">
      <h2>{invoice.paid ? "Faktur sudah dibayar" : "Bayar faktur"}</h2>
      <Facts invoice={invoice} />
      {invoice.paid ? (
        <p className="notice success">
          Pembayaran sudah diterima. Tidak ada lagi yang perlu dilakukan.
        </p>
      ) : !invoice.paying ? (
        <p className="notice">
          Terima kasih, faktur sudah dikonfirmasi. Nomor pembayaran muncul di
          sini setelah dananya cair. Simpan tautan ini.
        </p>
      ) : invoice.account ? (
        <>
          <div className="estimate">
            <span className="muted">
              Transfer ke virtual account {bankName(invoice.account.bank)}
            </span>
            <strong className="address">{invoice.account.accountNumber}</strong>
            <span>{formatRupiah(invoice.account.amount)}</span>
          </div>
          <p className="muted small">
            Halaman ini berubah sendiri setelah dibayar.
          </p>
          {invoice.demo ? (
            <button
              type="button"
              className="button small"
              disabled={busy !== null}
              onClick={onSimulate}
            >
              Mode tes: tandai terbayar
            </button>
          ) : null}
        </>
      ) : (
        <div className="form">
          <label>
            Bayar lewat bank
            <select
              value={bank}
              onChange={(event) => setBank(event.target.value)}
            >
              {VIRTUAL_ACCOUNT_BANKS.map((code) => (
                <option key={code} value={code}>
                  {bankName(code)}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="button primary block"
            disabled={busy !== null}
            onClick={() => onPay(bank)}
          >
            {busy === "pay" ? "Membuat…" : "Buat nomor pembayaran"}
          </button>
        </div>
      )}
    </section>
  );
}
