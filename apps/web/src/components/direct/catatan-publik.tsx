"use client";

import { useEffect, useState } from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import type { Teks } from "@/lib/bahasa";
import { formatDay, formatRupiah } from "@/lib/loan";

/** GET /direct-loans/:id/public-record: what the indexer read from the book. */
export interface CatatanPublikData {
  available: boolean;
  record: {
    status: string;
    principal: number;
    funded: number;
    repaid: number;
    lenderCount: number;
  } | null;
  events: Array<{
    kind: string;
    amount: number | null;
    account: string | null;
    blockNumber: number;
    at: string;
  }>;
}

export type MuatCatatan = (loanId: string) => Promise<CatatanPublikData>;

const KEJADIAN: Record<string, Teks> = {
  created: { id: "Dicatat", en: "Recorded" },
  rate: { id: "Bunga ditetapkan", en: "Rate set" },
  funded: { id: "Didanai", en: "Funded" },
  activated: { id: "Dana cair", en: "Paid out" },
  repaid: { id: "Cicilan dibayar", en: "Installment paid" },
  closed: { id: "Lunas", en: "Paid off" },
  defaulted: { id: "Ditandai macet", en: "Marked as defaulted" },
  cancelled: { id: "Dibatalkan", en: "Cancelled" },
  expired: { id: "Waktu habis", en: "Expired" },
  claimed: { id: "Hasil diambil", en: "Returns taken" },
  refunded: { id: "Uang dikembalikan", en: "Refunded" },
};

/**
 * A loan's public record on Base Sepolia, read through the Envio indexer.
 * Lender side only. Shows nothing until there is something to show.
 */
export function CatatanPublik({
  loanId,
  muat,
}: {
  loanId: string;
  muat?: MuatCatatan;
}) {
  const t = useT();
  const { bahasa: bhs } = useBahasa();
  const [data, setData] = useState<CatatanPublikData | null>(null);
  useEffect(() => {
    if (!muat) return;
    let aktif = true;
    muat(loanId)
      .then((hasil) => {
        if (aktif) setData(hasil);
      })
      .catch(() => {});
    return () => {
      aktif = false;
    };
  }, [loanId, muat]);
  if (!data?.available || data.events.length === 0) return null;
  return (
    <section
      className="kartu p catatan-publik"
      aria-labelledby="catatan-publik"
    >
      <h2 id="catatan-publik" className="j4">
        {t("Catatan publik di Base Sepolia", "Public record on Base Sepolia")}
      </h2>
      {data.record ? (
        <p className="k redup">
          {t(
            `Terkumpul ${formatRupiah(data.record.funded)} dari ${formatRupiah(data.record.principal)} oleh ${data.record.lenderCount} pendanaan; dibayar kembali ${formatRupiah(data.record.repaid)}.`,
            `${formatRupiah(data.record.funded)} of ${formatRupiah(data.record.principal)} raised in ${data.record.lenderCount} fundings; ${formatRupiah(data.record.repaid)} paid back.`,
          )}
        </p>
      ) : null}
      <ol className="catatan-publik-daftar">
        {data.events.map((event) => (
          <li key={`${event.blockNumber}-${event.kind}-${event.at}`}>
            <span className="b">
              {KEJADIAN[event.kind]
                ? t(KEJADIAN[event.kind] as Teks)
                : event.kind}
              {event.amount !== null ? ` · ${formatRupiah(event.amount)}` : ""}
            </span>
            <a
              className="k redup"
              href={`https://sepolia.basescan.org/block/${event.blockNumber}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              {formatDay(event.at, bhs)} · {t("blok", "block")}{" "}
              {event.blockNumber.toLocaleString("id-ID")}
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
}
