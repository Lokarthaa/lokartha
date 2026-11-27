"use client";

import Image from "next/image";
import QRCode from "qrcode";
import { useState } from "react";
import type { QrisView } from "@/lib/api";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import type { Run } from "./run";

interface PayProps {
  loanId: string;
  outstanding: number;
  /** Prefilled amount: the next installment. */
  suggested: number;
  busy: string | null;
  run: Run;
}

function AmountField({
  value,
  onChange,
  outstanding,
}: {
  value: string;
  onChange: (value: string) => void;
  outstanding: number;
}) {
  return (
    <>
      <label>
        Jumlah bayar (Rp)
        <input
          inputMode="numeric"
          value={value}
          onChange={(e) => onChange(e.target.value)}
        />
        <span className="muted">
          Sisa pinjaman {formatRupiah(outstanding)}.
        </span>
      </label>
      <button
        type="button"
        className="link"
        onClick={() => onChange(String(outstanding))}
      >
        Lunasi semua
      </button>
    </>
  );
}

const digits = (value: string) => Number(value.replace(/\D/g, "")) || 0;

/** Repayment from the mock balance card. */
export function CardPay({
  loanId,
  outstanding,
  suggested,
  busy,
  run,
}: PayProps) {
  const call = useApi();
  const [amount, setAmount] = useState(String(suggested));
  return (
    <form
      className="form pay"
      onSubmit={(event) => {
        event.preventDefault();
        run("pay", async () => {
          await call(`/loans/${loanId}/payments`, {
            body: { amount: digits(amount) },
          });
        });
      }}
    >
      <AmountField
        value={amount}
        onChange={setAmount}
        outstanding={outstanding}
      />
      <button
        type="submit"
        className="button primary block"
        disabled={busy !== null || digits(amount) <= 0}
      >
        {busy === "pay" ? "Membayar…" : "Bayar dari saldo"}
      </button>
    </form>
  );
}

/** Repayment by QRIS: make a one-off code, then wait for the payment to arrive. */
export function QrisPay({
  loanId,
  outstanding,
  suggested,
  demoTools,
  busy,
  run,
}: PayProps & { demoTools: boolean }) {
  const call = useApi();
  const [amount, setAmount] = useState(String(suggested));
  const [qr, setQr] = useState<QrisView | null>(null);
  const [image, setImage] = useState<string | null>(null);

  const create = () =>
    run("qris", async () => {
      const view = await call<QrisView>(`/loans/${loanId}/qris`, {
        body: { amount: digits(amount) },
      });
      setQr(view);
      setImage(await QRCode.toDataURL(view.qrString));
    });

  const simulate = () =>
    run("qris-sim", async () => {
      if (!qr) return;
      await call(`/demo/qris/${encodeURIComponent(qr.referenceId)}/simulate`, {
        body: {},
      });
      // The test-mode callback lands asynchronously; give it a moment.
      await new Promise((resolve) => setTimeout(resolve, 3000));
    });

  if (qr && image) {
    return (
      <div className="pay">
        <Image
          className="qr"
          src={image}
          alt="Kode QRIS untuk bayar cicilan"
          width={240}
          height={240}
          unoptimized
        />
        <p className="muted">
          Scan pakai aplikasi bank atau dompet digital. Jumlah{" "}
          {formatRupiah(qr.amount)}, untuk satu kali bayar.
        </p>
        <button
          type="button"
          className="button primary block"
          disabled={busy !== null}
          onClick={() => run("refresh", async () => {})}
        >
          {busy === "refresh" ? "Memeriksa…" : "Saya sudah bayar"}
        </button>
        <div className="actions">
          {demoTools ? (
            <button
              type="button"
              className="button small"
              disabled={busy !== null}
              onClick={simulate}
            >
              {busy === "qris-sim" ? "Memproses…" : "Contoh: tandai terbayar"}
            </button>
          ) : null}
          <button
            type="button"
            className="button small"
            disabled={busy !== null}
            onClick={() => {
              setQr(null);
              setImage(null);
            }}
          >
            Ganti jumlah
          </button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="form pay"
      onSubmit={(event) => {
        event.preventDefault();
        create();
      }}
    >
      <AmountField
        value={amount}
        onChange={setAmount}
        outstanding={outstanding}
      />
      <button
        type="submit"
        className="button primary block"
        disabled={busy !== null || digits(amount) <= 0}
      >
        {busy === "qris" ? "Membuat kode…" : "Tampilkan kode QRIS"}
      </button>
    </form>
  );
}
