"use client";

import { pendingTopup } from "@/lib/direct";
import { useApi } from "@/lib/use-api";
import type { WalletView } from "@/lib/wallet";
import type { Run } from "../borrower/run";

export interface QrCode {
  /** The top-up waiting to be paid. */
  id: string;
  /** The code drawn as an image. */
  image: string;
}

/** A QRIS code to pay, and the news once it has been paid. */
export function QrPay({
  qr,
  wallet,
  busy,
  run,
  demoTools,
  label,
  paidText,
}: {
  qr: QrCode;
  wallet: WalletView | null;
  busy: string | null;
  run: Run;
  /** Test mode: the code can be marked as paid. */
  demoTools: boolean;
  /** What the code pays for, for people who cannot see it. */
  label: string;
  paidText: string;
}) {
  const call = useApi();
  if (!pendingTopup(wallet, qr.id)) {
    return <p className="notice success">{paidText}</p>;
  }
  return (
    <figure className="qr">
      {/* A data URL made in the browser: next/image adds nothing here. */}
      <img src={qr.image} alt={label} width={240} />
      <figcaption className="muted">
        Pindai dengan aplikasi bank atau dompet digital. Halaman ini berubah
        sendiri setelah dibayar.
      </figcaption>
      {demoTools ? (
        <button
          type="button"
          className="button small"
          disabled={busy !== null}
          onClick={() =>
            run("topup-sim", async () => {
              await call(`/wallet/topups/${qr.id}/simulate`, { body: {} });
            })
          }
        >
          {busy === "topup-sim" ? "Memproses…" : "Mode tes: tandai terbayar"}
        </button>
      ) : null}
    </figure>
  );
}
