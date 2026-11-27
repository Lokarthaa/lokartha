"use client";

import { useCallback, useEffect, useState } from "react";
import type { NeobankView } from "@/lib/api";
import { CARD_KIND_LABEL } from "@/lib/borrower-copy";
import { formatDateIso } from "@/lib/labels";
import { formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";
import type { Run } from "./run";

const digits = (value: string) => Number(value.replace(/\D/g, "")) || 0;

/** The mock balance card: its history, and demo tools to put money on it. */
export function CardView({
  card,
  splitOnly,
  note,
  busy,
  onSale,
  onTopup,
}: {
  card: NeobankView;
  /** Money moves through the payment provider; only the sale demo applies. */
  splitOnly: boolean;
  note: string | null;
  busy: string | null;
  onSale: (amount: number) => void;
  onTopup: (amount: number) => void;
}) {
  const [sale, setSale] = useState("500000");
  const [topup, setTopup] = useState("1000000");

  return (
    <>
      {!splitOnly && card.transactions.length > 0 ? (
        <details className="fold">
          <summary>Riwayat saldo</summary>
          <ul className="rows">
            {card.transactions.slice(0, 10).map((row) => (
              <li key={row.id}>
                <span>
                  {CARD_KIND_LABEL[row.kind] ?? "Transaksi"}
                  <span className="muted">{formatDateIso(row.createdAt)}</span>
                </span>
                <span className={row.amount < 0 ? "error" : undefined}>
                  {formatRupiah(row.amount)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      <details className="fold">
        <summary>Alat demo</summary>
        <form
          className="form"
          onSubmit={(event) => {
            event.preventDefault();
            onSale(digits(sale));
          }}
        >
          <label>
            Contoh: pembeli bayar lewat QRIS (Rp)
            <input
              inputMode="numeric"
              value={sale}
              onChange={(e) => setSale(e.target.value)}
            />
            <span className="muted">10% otomatis dipakai bayar cicilan.</span>
          </label>
          <button
            type="submit"
            className="button block"
            disabled={busy !== null}
          >
            Terima pembayaran
          </button>
        </form>
        {splitOnly ? null : (
          <form
            className="form"
            onSubmit={(event) => {
              event.preventDefault();
              onTopup(digits(topup));
            }}
          >
            <label>
              Setor tunai (Rp)
              <input
                inputMode="numeric"
                value={topup}
                onChange={(e) => setTopup(e.target.value)}
              />
            </label>
            <button
              type="submit"
              className="button block"
              disabled={busy !== null}
            >
              Setor
            </button>
          </form>
        )}
        {note ? <p className="notice">{note}</p> : null}
      </details>
    </>
  );
}

export function BalanceCard({
  splitOnly,
  busy,
  run,
}: {
  splitOnly: boolean;
  busy: string | null;
  run: Run;
}) {
  const call = useApi();
  const [card, setCard] = useState<NeobankView | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(
    () =>
      call<NeobankView>("/neobank")
        .then(setCard)
        .catch(() => {}),
    [call],
  );
  // Loads on mount and after any action on the page, such as a repayment.
  useEffect(() => {
    if (busy === null) load();
  }, [busy, load]);

  if (!card) return null;
  return (
    <>
      {splitOnly ? null : (
        <div className="card-face">
          <span>Saldo kamu</span>
          <strong>{formatRupiah(card.balance)}</strong>
          <span>Rekening {card.accountNumber}</span>
        </div>
      )}
      <CardView
        card={card}
        splitOnly={splitOnly}
        note={note}
        busy={busy}
        onSale={(amount) =>
          run("sale", async () => {
            const result = await call<{
              toBalance: number;
              toInstallment: number;
            }>("/neobank/qris-sale", { body: { amount } });
            setNote(
              `Masuk saldo ${formatRupiah(result.toBalance)}, dipakai bayar cicilan ${formatRupiah(result.toInstallment)}.`,
            );
          })
        }
        onTopup={(amount) =>
          run("topup", async () => {
            await call("/neobank/topup", { body: { amount } });
            setNote(null);
          })
        }
      />
    </>
  );
}
