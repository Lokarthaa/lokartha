"use client";

import { PAYOUT_DESTINATIONS, VIRTUAL_ACCOUNT_BANKS } from "@lokartha/shared";
import { type ReactNode, useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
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

/** The invoice in a daisy folder, as the buyer sees it. */
function Facts({ invoice }: { invoice: BuyerInvoice }) {
  return (
    <div className="berkas d melayang faktur-map">
      <dl className="isi">
        <div className="bar">
          <dt>Penjual</dt>
          <dd>{invoice.sellerName}</dd>
        </div>
        <div className="bar">
          <dt>Pembeli</dt>
          <dd>{invoice.buyerName}</dd>
        </div>
        <div className="bar">
          <dt>Nilai</dt>
          <dd>{formatRupiah(invoice.invoiceAmount)}</dd>
        </div>
        <div className="bar">
          <dt>Terbit</dt>
          <dd>{formatDay(invoice.issueDate)}</dd>
        </div>
        <div className="bar">
          <dt>Jatuh tempo</dt>
          <dd>{formatDay(invoice.dueDate)}</dd>
        </div>
      </dl>
    </div>
  );
}

const bankName = (code: string): string =>
  PAYOUT_DESTINATIONS[code as keyof typeof PAYOUT_DESTINATIONS]?.name ?? code;

/** The frame of the buyer's page (design Pembeli-Konfirmasi). */
function Pembeli({
  judul,
  sub,
  aksi,
  children,
}: {
  judul: string;
  sub?: string;
  aksi?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Layar
      peran="umum"
      menu={false}
      judul={judul}
      sub={sub}
      hias="pesawat"
      aksi={aksi}
    >
      {children}
    </Layar>
  );
}

/** The buyer's page: confirm the invoice is real, later pay it. */
export function InvoiceConfirmView({
  invoice,
  busy,
  onAnswer,
  onPay,
  onSimulate,
  atas,
}: {
  invoice: BuyerInvoice;
  busy: string | null;
  onAnswer: (agree: boolean) => void;
  onPay: (bank: string) => void;
  onSimulate: () => void;
  /** An error from the last action. */
  atas?: ReactNode;
}) {
  const [agreed, setAgreed] = useState(false);
  const [bank, setBank] = useState<string>(VIRTUAL_ACCOUNT_BANKS[0]);
  const [disalin, setDisalin] = useState(false);

  if (invoice.status === "waiting") {
    return (
      <Pembeli
        judul="Faktur ini milik mereka?"
        sub={`${invoice.sellerName} meminta dana dengan faktur ini.`}
        aksi={
          <>
            <button
              type="button"
              className="button primary btn btn-lebar"
              disabled={busy !== null || !agreed}
              onClick={() => onAnswer(true)}
            >
              {busy === "answer"
                ? "Mengirim…"
                : "Benar, faktur ini milik mereka"}
            </button>
            <button
              type="button"
              className="button btn btn-garis btn-lebar"
              disabled={busy !== null}
              onClick={() => onAnswer(false)}
            >
              Bukan, ada yang salah
            </button>
          </>
        }
      >
        {atas}
        <Facts invoice={invoice} />
        <label className="cek">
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
        <p className="k redup">
          Kamu tidak perlu mendaftar. Masuk hanya dipakai untuk mencatat siapa
          yang menjawab.
        </p>
      </Pembeli>
    );
  }

  if (invoice.status !== "confirmed" || !invoice.mine) {
    return (
      <Pembeli
        judul="Faktur tidak bisa diproses"
        sub={
          invoice.status === "denied"
            ? "Faktur ini sudah ditandai tidak benar."
            : invoice.status === "confirmed"
              ? "Faktur ini sudah dikonfirmasi dari akun lain."
              : "Tautan ini sudah tidak berlaku. Minta penjual mengirim ulang."
        }
      >
        {atas}
        <Facts invoice={invoice} />
      </Pembeli>
    );
  }

  if (invoice.paid) {
    return (
      <Pembeli judul="Faktur sudah dibayar" sub="Terima kasih.">
        {atas}
        <div className="info">
          <Ikon nama="centang" />
          <span>
            Pembayaran sudah diterima. Tidak ada lagi yang perlu dilakukan.
          </span>
        </div>
        <Facts invoice={invoice} />
      </Pembeli>
    );
  }

  if (!invoice.paying) {
    return (
      <Pembeli
        judul="Terima kasih"
        sub="Faktur sudah dikonfirmasi. Nomor pembayaran muncul di sini setelah dananya cair."
      >
        {atas}
        <Facts invoice={invoice} />
        <div className="info">
          <Ikon nama="info" />
          <span>Simpan tautan ini untuk membayar saat jatuh tempo.</span>
        </div>
      </Pembeli>
    );
  }

  if (invoice.account) {
    const nomor = invoice.account.accountNumber;
    return (
      <Pembeli
        judul="Terima kasih"
        sub="Ini cara membayar faktur saat jatuh tempo."
      >
        {atas}
        <div className="kartu p bayar-faktur">
          <p className="k redup">Bayar sebelum {formatDay(invoice.dueDate)}</p>
          <p className="n">{formatRupiah(invoice.account.amount)}</p>
          <div className="bayar-va">
            <div>
              <p className="kk redup">
                Virtual account {bankName(invoice.account.bank)} khusus faktur
                ini
              </p>
              <p className="n">{nomor}</p>
            </div>
            <button
              type="button"
              className="btn btn-k btn-putih"
              onClick={() => {
                navigator.clipboard
                  ?.writeText(nomor)
                  .then(() => setDisalin(true))
                  .catch(() => {});
              }}
            >
              <Ikon nama="salin" /> {disalin ? "Tersalin" : "Salin"}
            </button>
          </div>
        </div>
        <div className="info">
          <Ikon nama="info" />
          <span>
            Nomor ini hanya untuk faktur ini. Jangan dipakai untuk pembayaran
            lain. Halaman ini berubah sendiri setelah dibayar.
          </span>
        </div>
        {invoice.demo ? (
          <button
            type="button"
            className="btn btn-k btn-garis"
            disabled={busy !== null}
            onClick={onSimulate}
          >
            Mode tes: tandai terbayar
          </button>
        ) : null}
      </Pembeli>
    );
  }

  return (
    <Pembeli
      judul="Terima kasih"
      sub="Pilih bank untuk membayar faktur saat jatuh tempo."
      aksi={
        <button
          type="button"
          className="button primary btn btn-lebar"
          disabled={busy !== null}
          onClick={() => onPay(bank)}
        >
          {busy === "pay" ? "Membuat…" : "Buat nomor pembayaran"}
        </button>
      }
    >
      {atas}
      <Facts invoice={invoice} />
      <div className="kartu p">
        <label className="lbl" htmlFor="bank-faktur">
          Bayar lewat bank
        </label>
        <select
          id="bank-faktur"
          className="inp s"
          value={bank}
          onChange={(event) => setBank(event.target.value)}
        >
          {VIRTUAL_ACCOUNT_BANKS.map((code) => (
            <option key={code} value={code}>
              {bankName(code)}
            </option>
          ))}
        </select>
        <p className="bantu">Nomor pembayaran khusus untuk faktur ini.</p>
      </div>
    </Pembeli>
  );
}
