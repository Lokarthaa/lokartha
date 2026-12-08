"use client";

import { useEffect, useState } from "react";
import { type Terjemah, useBahasa, useT } from "@/components/d/bahasa";
import { hashShort, type OnchainTransaction, txUrl } from "@/lib/direct";
import { formatDay, formatRupiah } from "@/lib/loan";
import { useApi } from "@/lib/use-api";

function judul(row: OnchainTransaction, t: Terjemah, awam: boolean): string {
  switch (row.kind) {
    case "fund":
      return t("Mendanai", "Funded");
    case "claim":
      return t("Ambil hasil ke wallet", "Returns to wallet");
    case "refund":
      return t("Dana kembali ke wallet", "Refund to wallet");
    case "create":
      return awam
        ? t("Pengajuan dicatat", "Application recorded")
        : t("Pengajuan dicatat onchain", "Request recorded on chain");
    case "repay":
      return awam
        ? t("Cicilan dicatat", "Payment recorded")
        : t("Cicilan masuk ke buku", "Repayment into the book");
    case "deposit":
      return t("Wallet ke saldo", "Wallet to balance");
    case "withdraw":
      return t("Saldo ke wallet", "Balance to wallet");
    case "swap":
      return t("Tukar USDC ke saldo", "USDC swapped to balance");
    case "topup":
      return t("Isi saldo", "Top-up");
    case "payout":
      return t("Uang keluar dari saldo", "Paid out of balance");
  }
}

/** Borrowers see only their own loan's steps, in plain words. */
const UNTUK_AWAM: ReadonlyArray<OnchainTransaction["kind"]> = [
  "create",
  "repay",
];

/**
 * Every transaction behind the user's money, each linked to the explorer. A
 * lender sees the hash with a copy button; a borrower (`awam`) only a link to
 * the proof, with no technical words.
 */
export function BuktiOnchain({ awam = false }: { awam?: boolean }) {
  const t = useT();
  const { bahasa } = useBahasa();
  const call = useApi();
  const [rows, setRows] = useState<OnchainTransaction[] | null>(null);
  const [disalin, setDisalin] = useState<string | null>(null);

  useEffect(() => {
    let aktif = true;
    call<OnchainTransaction[]>("/onchain-transactions")
      .then((hasil) => {
        if (aktif) setRows(hasil);
      })
      .catch(() => {});
    return () => {
      aktif = false;
    };
  }, [call]);

  useEffect(() => {
    if (!disalin) return;
    const id = window.setTimeout(() => setDisalin(null), 1800);
    return () => window.clearTimeout(id);
  }, [disalin]);

  const tampil = (rows ?? []).filter(
    (row) => !awam || UNTUK_AWAM.includes(row.kind),
  );
  if (tampil.length === 0) return null;

  const salin = async (hash: string) => {
    try {
      await navigator.clipboard.writeText(hash);
      setDisalin(hash);
    } catch {
      setDisalin(null);
    }
  };

  return (
    <section className="kartu p catatan-publik" aria-labelledby="bukti-onchain">
      <h2 id="bukti-onchain" className="j4">
        {awam
          ? t("Bukti transaksi", "Transaction proofs")
          : t("Transaksi onchain", "On-chain transactions")}
      </h2>
      <p className="k redup">
        {awam
          ? t(
              "Setiap catatan bisa dicek siapa saja lewat tautan buktinya.",
              "Anyone can check each record through its proof link.",
            )
          : t(
              "Semua transaksi di Base Sepolia yang menyangkut uangmu. Klik untuk melihatnya di BaseScan.",
              "Every Base Sepolia transaction behind your money. Click to see it on BaseScan.",
            )}
      </p>
      <ol className="catatan-publik-daftar">
        {tampil.map((row) => {
          const url = txUrl(row.txHash);
          const status =
            row.status === "failed"
              ? t("Gagal", "Failed")
              : row.status === "pending" || !url
                ? t("Sedang diproses", "Processing")
                : null;
          return (
            <li key={`${row.kind}-${row.id}`}>
              <span className="b">
                {judul(row, t, awam)}
                {row.businessName ? ` · ${row.businessName}` : ""}
                {row.amount !== null ? ` · ${formatRupiah(row.amount)}` : ""}
              </span>
              <span className="k redup">
                {formatDay(row.createdAt, bahasa)}
                {status ? ` · ${status}` : ""}
                {url && row.txHash ? (
                  awam ? (
                    <>
                      {" · "}
                      <a href={url} target="_blank" rel="noopener noreferrer">
                        {t("Lihat bukti", "See proof")}
                      </a>
                    </>
                  ) : (
                    <>
                      {" · "}
                      <a href={url} target="_blank" rel="noopener noreferrer">
                        <code>{hashShort(row.txHash)}</code>
                      </a>{" "}
                      <button
                        type="button"
                        className="link"
                        onClick={() => salin(row.txHash as string)}
                      >
                        {disalin === row.txHash
                          ? t("Disalin", "Copied")
                          : t("Salin hash", "Copy hash")}
                      </button>
                    </>
                  )
                ) : null}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
