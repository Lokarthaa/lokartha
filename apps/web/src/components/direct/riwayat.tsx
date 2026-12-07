"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useState } from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import { Layar } from "@/components/d/layar";
import type { Teks } from "@/lib/bahasa";
import type { DirectLoan } from "@/lib/direct";
import { formatDay, formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import { Gerbang } from "./pilih-peran";
import { useOverview } from "./use-overview";

type Saring = "semua" | "lunas" | "batal";

const SELESAI: Record<
  "repaid" | "cancelled" | "rejected" | "defaulted",
  {
    kata: Teks;
    chip: string;
    saring: Exclude<Saring, "semua"> | null;
    tgl: Teks;
  }
> = {
  repaid: {
    kata: { id: "Lunas", en: "Paid off" },
    chip: "c-r",
    saring: "lunas",
    tgl: { id: "Lunas", en: "Paid off" },
  },
  cancelled: {
    kata: { id: "Tidak terkumpul", en: "Not funded" },
    chip: "",
    saring: "batal",
    tgl: { id: "Dibatalkan", en: "Cancelled" },
  },
  rejected: {
    kata: { id: "Belum disetujui", en: "Not approved" },
    chip: "",
    saring: "batal",
    tgl: { id: "Diajukan", en: "Applied" },
  },
  defaulted: {
    kata: { id: "Macet", en: "Defaulted" },
    chip: "c-t",
    saring: null,
    tgl: { id: "Diajukan", en: "Applied" },
  },
};

const selesai = (
  loan: DirectLoan,
): loan is DirectLoan & { status: keyof typeof SELESAI } =>
  loan.status in SELESAI;

/** Loans that are over: paid off, cancelled, or not approved (design Peminjam-Riwayat). */
export function Riwayat() {
  return (
    <Gerbang peran="borrower">
      <IsiRiwayat />
    </Gerbang>
  );
}

function IsiRiwayat() {
  const t = useT();
  const { ready } = usePrivy();
  return (
    <Layar
      peran="peminjam"
      judul={t("Riwayat", "History")}
      sub={t(
        "Pinjaman yang sudah selesai atau dibatalkan.",
        "Loans that are finished or cancelled.",
      )}
      hias="pesawat"
    >
      {ready ? (
        <DaftarRiwayat />
      ) : (
        <Loading label={t("Menyiapkan…", "Getting ready…")} />
      )}
    </Layar>
  );
}

function DaftarRiwayat() {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const { overview, error } = useOverview();
  const [saring, setSaring] = useState<Saring>("semua");
  if (!overview) {
    return error ? (
      <p className="notice error" role="alert">
        {error}
      </p>
    ) : (
      <Loading label={t("Memuat riwayat…", "Loading history…")} />
    );
  }
  const semua = overview.borrowing
    .filter(selesai)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const tampil = semua.filter(
    (loan) => saring === "semua" || SELESAI[loan.status].saring === saring,
  );

  const pil = (
    <div className="pil riwayat-pil">
      {SARING.map(([kunci, kata]) => (
        <button
          key={kunci}
          type="button"
          className={saring === kunci ? "on" : undefined}
          aria-pressed={saring === kunci}
          onClick={() => setSaring(kunci)}
        >
          {t(kata)}
        </button>
      ))}
    </div>
  );
  const kosong = (
    <div className="kartu p kosong-kartu">
      <b>{t("Belum ada di sini", "Nothing here yet")}</b>
      <p className="k redup">
        {t(
          "Pinjaman yang sudah lunas atau dibatalkan akan tersimpan di halaman ini.",
          "Loans that are paid off or cancelled are kept on this page.",
        )}
      </p>
      <Link className="btn btn-garis btn-k" href="/beranda">
        {t("Ke Rak", "Go to Home")}
      </Link>
    </div>
  );

  return (
    <>
      <div className="hp-saja" style={{ display: "contents" }}>
        {pil}
        {tampil.length === 0
          ? kosong
          : tampil.map((loan) => {
              const info = SELESAI[loan.status];
              const map =
                loan.product === "invoice"
                  ? "berkas d"
                  : loan.status === "repaid"
                    ? "berkas"
                    : "berkas a";
              return (
                <div key={loan.id} className={map}>
                  <div className="isi">
                    <div className="bag">
                      <b>{t(namaPinjaman(loan))}</b>
                      <span className={`chip ${info.chip}`}>
                        {t(info.kata)}
                      </span>
                    </div>
                    <div className="riwayat-baris">
                      <span className="n">{formatRupiah(loan.amount)}</span>
                      <span className="k redup">
                        {t(info.tgl)} {formatDay(tanggalSelesai(loan), bhs)}
                      </span>
                    </div>
                  </div>
                </div>
              );
            })}
      </div>
      <section
        className="dk-kartu dk-saja"
        aria-label={t("Daftar riwayat", "History list")}
      >
        <div className="dk-h">
          {pil}
          <span className="kk redup">{tampil.length} pinjaman</span>
        </div>
        {tampil.length === 0 ? (
          <p className="k redup" style={{ marginTop: 16 }}>
            {t(
              "Pinjaman yang sudah lunas atau dibatalkan akan tersimpan di sini.",
              "Loans that are paid off or cancelled are kept here.",
            )}
          </p>
        ) : (
          <table className="dk-tabel" style={{ marginTop: 16 }}>
            <thead>
              <tr>
                <th scope="col">{t("Pinjaman", "Loan")}</th>
                <th scope="col">{t("Jumlah", "Amount")}</th>
                <th scope="col">{t("Tanggal", "Date")}</th>
                <th scope="col">{t("Status", "Status")}</th>
              </tr>
            </thead>
            <tbody>
              {tampil.map((loan) => {
                const info = SELESAI[loan.status];
                return (
                  <tr key={loan.id}>
                    <td>
                      <b>{t(namaPinjaman(loan))}</b>
                      <span className="kk redup" style={{ display: "block" }}>
                        {loan.product === "invoice"
                          ? t("Pendanaan faktur", "Invoice funding")
                          : t("Pinjaman usaha", "Business loan")}
                      </span>
                    </td>
                    <td className="b">{formatRupiah(loan.amount)}</td>
                    <td className="redup">
                      {t(info.tgl)} {formatDay(tanggalSelesai(loan), bhs)}
                    </td>
                    <td>
                      <span className={`chip ${info.chip}`}>
                        {t(info.kata)}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </section>
    </>
  );
}

const SARING: Array<[Saring, Teks]> = [
  ["semua", { id: "Semua", en: "All" }],
  ["lunas", { id: "Lunas", en: "Paid off" }],
  ["batal", { id: "Dibatalkan", en: "Cancelled" }],
];

/** "Faktur CV Maju Bersama" or "Modal usaha", as the design names them. */
const namaPinjaman = (loan: DirectLoan): Teks =>
  loan.product === "invoice" && loan.invoice
    ? {
        id: `Faktur ${loan.invoice.buyerName}`,
        en: `Invoice ${loan.invoice.buyerName}`,
      }
    : { id: "Modal usaha", en: "Working capital" };

/** The last payment day of a repaid loan; otherwise the day it was asked. */
function tanggalSelesai(loan: DirectLoan): string {
  if (loan.status !== "repaid") return loan.createdAt;
  const tanggal = loan.installments.map((row) => row.dueDate).sort();
  return tanggal[tanggal.length - 1] ?? loan.createdAt;
}
