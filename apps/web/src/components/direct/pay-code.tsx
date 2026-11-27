"use client";

import { PAYOUT_DESTINATIONS } from "@lokartha/shared";
import QRCode from "qrcode";
import { pendingTopup } from "@/lib/direct";
import { useApi } from "@/lib/use-api";
import type { WalletView } from "@/lib/wallet";
import type { Run } from "../borrower/run";

/** One way to pay in: a QRIS code, or a virtual account to transfer to. */
export interface PaymentCode {
  /** The money movement waiting to be paid. */
  id: string;
  /** A QRIS code drawn as an image. */
  image?: string;
  bank?: string | null;
  accountNumber?: string | null;
}

/** What the API answers when asked for a way to pay. */
export interface CreatedPayment {
  id: string;
  qrString: string | null;
  bank: string | null;
  accountNumber: string | null;
}

export async function paymentCode(
  created: CreatedPayment,
): Promise<PaymentCode> {
  return created.qrString
    ? {
        id: created.id,
        image: await QRCode.toDataURL(created.qrString, {
          margin: 1,
          width: 240,
        }),
      }
    : {
        id: created.id,
        bank: created.bank,
        accountNumber: created.accountNumber,
      };
}

export const bankName = (code: string): string =>
  PAYOUT_DESTINATIONS[code as keyof typeof PAYOUT_DESTINATIONS]?.name ?? code;

/** Shows how to pay, and the news once it has been paid. */
export function PayCode({
  code,
  wallet,
  busy,
  run,
  demoTools,
  label,
  paidText,
}: {
  code: PaymentCode;
  wallet: WalletView | null;
  busy: string | null;
  run: Run;
  /** Test mode: the payment can be marked as made. */
  demoTools: boolean;
  /** What is being paid, for people who cannot see the code. */
  label: string;
  paidText: string;
}) {
  const call = useApi();
  if (!pendingTopup(wallet, code.id) && wallet !== null) {
    return <p className="notice success">{paidText}</p>;
  }
  return (
    <figure className="qr">
      {code.image ? (
        // A data URL made in the browser: next/image adds nothing here.
        <img src={code.image} alt={`Kode QR: ${label}`} width={240} />
      ) : (
        <div className="estimate">
          <span className="muted">
            Transfer ke virtual account {bankName(code.bank ?? "")}
          </span>
          <strong className="address">{code.accountNumber}</strong>
        </div>
      )}
      <figcaption className="muted">
        {code.image
          ? "Pindai dengan aplikasi bank atau dompet digital."
          : "Transfer persis sebesar nominalnya dari bank mana saja."}{" "}
        Halaman ini berubah sendiri setelah dibayar.
      </figcaption>
      {demoTools ? (
        <button
          type="button"
          className="button small"
          disabled={busy !== null}
          onClick={() =>
            run("topup-sim", async () => {
              await call(`/wallet/topups/${code.id}/simulate`, { body: {} });
            })
          }
        >
          {busy === "topup-sim" ? "Memproses…" : "Mode tes: tandai terbayar"}
        </button>
      ) : null}
    </figure>
  );
}
