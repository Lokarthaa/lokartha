"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useState } from "react";
import { Layar } from "@/components/d/layar";
import type { DirectLoan } from "@/lib/direct";
import { formatDay, formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import { Gerbang } from "./pilih-peran";
import { useOverview } from "./use-overview";

type Saring = "semua" | "lunas" | "batal";

const SELESAI: Record<
  "repaid" | "cancelled" | "rejected" | "defaulted",
  {
    kata: string;
    chip: string;
    saring: Exclude<Saring, "semua"> | null;
    tgl: string;
  }
> = {
  repaid: { kata: "Lunas", chip: "c-r", saring: "lunas", tgl: "Lunas" },
  cancelled: {
    kata: "Tidak terkumpul",
    chip: "",
    saring: "batal",
    tgl: "Dibatalkan",
  },
  rejected: {
    kata: "Belum disetujui",
    chip: "",
    saring: "batal",
    tgl: "Diajukan",
  },
  defaulted: { kata: "Macet", chip: "c-t", saring: null, tgl: "Diajukan" },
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
  const { ready } = usePrivy();
  return (
    <Layar
      peran="peminjam"
      judul="Riwayat"
      sub="Pinjaman yang sudah selesai atau dibatalkan."
      hias="pesawat"
    >
      {ready ? <DaftarRiwayat /> : <Loading label="Menyiapkan…" />}
    </Layar>
  );
}

function DaftarRiwayat() {
  const { overview, error } = useOverview();
  const [saring, setSaring] = useState<Saring>("semua");
  if (!overview) {
    return error ? (
      <p className="notice error" role="alert">
        {error}
      </p>
    ) : (
      <Loading label="Memuat riwayat…" />
    );
  }
  const semua = overview.borrowing
    .filter(selesai)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  const tampil = semua.filter(
    (loan) => saring === "semua" || SELESAI[loan.status].saring === saring,
  );

  return (
    <>
      <div className="pil">
        {SARING.map(([kunci, kata]) => (
          <button
            key={kunci}
            type="button"
            className={saring === kunci ? "on" : undefined}
            aria-pressed={saring === kunci}
            onClick={() => setSaring(kunci)}
          >
            {kata}
          </button>
        ))}
      </div>
      {tampil.length === 0 ? (
        <div className="kartu p kosong-kartu">
          <b>Belum ada di sini</b>
          <p className="k redup">
            Pinjaman yang sudah lunas atau dibatalkan akan tersimpan di halaman
            ini.
          </p>
          <Link className="btn btn-garis btn-k" href="/apply">
            Ke Rak
          </Link>
        </div>
      ) : (
        tampil.map((loan) => {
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
                  <b>{namaPinjaman(loan)}</b>
                  <span className={`chip ${info.chip}`}>{info.kata}</span>
                </div>
                <div className="riwayat-baris">
                  <span className="n">{formatRupiah(loan.amount)}</span>
                  <span className="k redup">
                    {info.tgl} {formatDay(tanggalSelesai(loan))}
                  </span>
                </div>
              </div>
            </div>
          );
        })
      )}
    </>
  );
}

const SARING: Array<[Saring, string]> = [
  ["semua", "Semua"],
  ["lunas", "Lunas"],
  ["batal", "Dibatalkan"],
];

/** "Faktur CV Maju Bersama" or "Modal usaha", as the design names them. */
const namaPinjaman = (loan: DirectLoan): string =>
  loan.product === "invoice" && loan.invoice
    ? `Faktur ${loan.invoice.buyerName}`
    : "Modal usaha";

/** The last payment day of a repaid loan; otherwise the day it was asked. */
function tanggalSelesai(loan: DirectLoan): string {
  if (loan.status !== "repaid") return loan.createdAt;
  const tanggal = loan.installments.map((row) => row.dueDate).sort();
  return tanggal[tanggal.length - 1] ?? loan.createdAt;
}
