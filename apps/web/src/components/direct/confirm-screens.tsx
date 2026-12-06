"use client";

import { PAYOUT_DESTINATIONS, VIRTUAL_ACCOUNT_BANKS } from "@lokartha/shared";
import { type ReactNode, useState } from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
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
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  return (
    <div className="berkas d melayang faktur-map">
      <dl className="isi">
        <div className="bar">
          <dt>{t("Penjual", "Seller")}</dt>
          <dd>{invoice.sellerName}</dd>
        </div>
        <div className="bar">
          <dt>{t("Pembeli", "Buyer")}</dt>
          <dd>{invoice.buyerName}</dd>
        </div>
        <div className="bar">
          <dt>{t("Nilai", "Value")}</dt>
          <dd>{formatRupiah(invoice.invoiceAmount)}</dd>
        </div>
        <div className="bar">
          <dt>{t("Terbit", "Issued")}</dt>
          <dd>{formatDay(invoice.issueDate, bhs)}</dd>
        </div>
        <div className="bar">
          <dt>{t("Jatuh tempo", "Due")}</dt>
          <dd>{formatDay(invoice.dueDate, bhs)}</dd>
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
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const [agreed, setAgreed] = useState(false);
  const [bank, setBank] = useState<string>(VIRTUAL_ACCOUNT_BANKS[0]);
  const [disalin, setDisalin] = useState(false);

  if (invoice.status === "waiting") {
    return (
      <Pembeli
        judul={t("Faktur ini milik mereka?", "Is this invoice theirs?")}
        sub={t(
          `${invoice.sellerName} meminta dana dengan faktur ini.`,
          `${invoice.sellerName} is asking for funding against this invoice.`,
        )}
        aksi={
          <>
            <button
              type="button"
              className="button primary btn btn-lebar"
              disabled={busy !== null || !agreed}
              onClick={() => onAnswer(true)}
            >
              {busy === "answer"
                ? t("Mengirim…", "Sending…")
                : t(
                    "Benar, faktur ini milik mereka",
                    "Yes, this invoice is theirs",
                  )}
            </button>
            <button
              type="button"
              className="button btn btn-garis btn-lebar"
              disabled={busy !== null}
              onClick={() => onAnswer(false)}
            >
              {t("Bukan, ada yang salah", "No, something's wrong")}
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
            {t(
              `Saya berwenang mewakili ${invoice.buyerName}. Faktur ini benar, belum dibayar, dan akan dibayar lewat nomor yang tampil di halaman ini.`,
              `I'm authorised to act for ${invoice.buyerName}. This invoice is genuine, not yet paid, and will be paid to the number shown on this page.`,
            )}
          </span>
        </label>
        <p className="k redup">
          {t(
            "Kamu tidak perlu mendaftar. Masuk hanya dipakai untuk mencatat siapa yang menjawab.",
            "You don't need to register. Signing in only records who answered.",
          )}
        </p>
      </Pembeli>
    );
  }

  if (invoice.status !== "confirmed" || !invoice.mine) {
    return (
      <Pembeli
        judul={t(
          "Faktur tidak bisa diproses",
          "This invoice can't be processed",
        )}
        sub={
          invoice.status === "denied"
            ? t(
                "Faktur ini sudah ditandai tidak benar.",
                "This invoice was already marked as not genuine.",
              )
            : invoice.status === "confirmed"
              ? t(
                  "Faktur ini sudah dikonfirmasi dari akun lain.",
                  "This invoice was already confirmed from another account.",
                )
              : t(
                  "Tautan ini sudah tidak berlaku. Minta penjual mengirim ulang.",
                  "This link no longer works. Ask the seller to send it again.",
                )
        }
      >
        {atas}
        <Facts invoice={invoice} />
      </Pembeli>
    );
  }

  if (invoice.paid) {
    return (
      <Pembeli
        judul={t("Faktur sudah dibayar", "Invoice paid")}
        sub={t("Terima kasih.", "Thank you.")}
      >
        {atas}
        <div className="info">
          <Ikon nama="centang" />
          <span>
            {t(
              "Pembayaran sudah diterima. Tidak ada lagi yang perlu dilakukan.",
              "The payment was received. There's nothing more to do.",
            )}
          </span>
        </div>
        <Facts invoice={invoice} />
      </Pembeli>
    );
  }

  if (!invoice.paying) {
    return (
      <Pembeli
        judul={t("Terima kasih", "Thank you")}
        sub={t(
          "Faktur sudah dikonfirmasi. Nomor pembayaran muncul di sini setelah dananya cair.",
          "Invoice confirmed. The payment number shows up here once the funds are paid out.",
        )}
      >
        {atas}
        <Facts invoice={invoice} />
        <div className="info">
          <Ikon nama="info" />
          <span>
            {t(
              "Simpan tautan ini untuk membayar saat jatuh tempo.",
              "Keep this link to pay when it's due.",
            )}
          </span>
        </div>
      </Pembeli>
    );
  }

  if (invoice.account) {
    const nomor = invoice.account.accountNumber;
    return (
      <Pembeli
        judul={t("Terima kasih", "Thank you")}
        sub={t(
          "Ini cara membayar faktur saat jatuh tempo.",
          "Here's how to pay the invoice when it's due.",
        )}
      >
        {atas}
        <div className="kartu p bayar-faktur">
          <p className="k redup">
            {t("Bayar sebelum", "Pay before")} {formatDay(invoice.dueDate, bhs)}
          </p>
          <p className="n">{formatRupiah(invoice.account.amount)}</p>
          <div className="bayar-va">
            <div>
              <p className="kk redup">
                {t(
                  `Virtual account ${bankName(invoice.account.bank)} khusus faktur ini`,
                  `${bankName(invoice.account.bank)} virtual account for this invoice only`,
                )}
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
              <Ikon nama="salin" />{" "}
              {disalin ? t("Tersalin", "Copied") : t("Salin", "Copy")}
            </button>
          </div>
        </div>
        <div className="info">
          <Ikon nama="info" />
          <span>
            {t(
              "Nomor ini hanya untuk faktur ini. Jangan dipakai untuk pembayaran lain. Halaman ini berubah sendiri setelah dibayar.",
              "This number is for this invoice only. Don't use it for other payments. This page updates by itself once it's paid.",
            )}
          </span>
        </div>
        {invoice.demo ? (
          <button
            type="button"
            className="btn btn-k btn-garis"
            disabled={busy !== null}
            onClick={onSimulate}
          >
            {t("Mode tes: tandai terbayar", "Test mode: mark as paid")}
          </button>
        ) : null}
      </Pembeli>
    );
  }

  return (
    <Pembeli
      judul={t("Terima kasih", "Thank you")}
      sub={t(
        "Pilih bank untuk membayar faktur saat jatuh tempo.",
        "Choose a bank to pay the invoice when it's due.",
      )}
      aksi={
        <button
          type="button"
          className="button primary btn btn-lebar"
          disabled={busy !== null}
          onClick={() => onPay(bank)}
        >
          {busy === "pay"
            ? t("Membuat…", "Creating…")
            : t("Buat nomor pembayaran", "Create a payment number")}
        </button>
      }
    >
      {atas}
      <Facts invoice={invoice} />
      <div className="kartu p">
        <label className="lbl" htmlFor="bank-faktur">
          {t("Bayar lewat bank", "Pay through bank")}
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
        <p className="bantu">
          {t(
            "Nomor pembayaran khusus untuk faktur ini.",
            "A payment number just for this invoice.",
          )}
        </p>
      </div>
    </Pembeli>
  );
}
