"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useState } from "react";
import { Layar } from "@/components/d/layar";
import { SegmentedControl } from "@/components/hantui/segmented-control";
import type { DirectLoan } from "@/lib/direct";
import { formatDay, formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import { JENIS, skemaOf } from "../ui/map";
import { SignIn } from "./sign-in";
import { useOverview } from "./use-overview";

type Saring = "semua" | "lunas" | "batal";

const SELESAI: Record<
  "repaid" | "cancelled" | "rejected" | "defaulted",
  { kata: string; chip: string; saring: Exclude<Saring, "semua"> | null }
> = {
  repaid: { kata: "Lunas", chip: "c-r", saring: "lunas" },
  cancelled: { kata: "Dibatalkan", chip: "", saring: "batal" },
  rejected: { kata: "Belum disetujui", chip: "", saring: "batal" },
  defaulted: { kata: "Macet", chip: "c-t", saring: null },
};

const selesai = (
  loan: DirectLoan,
): loan is DirectLoan & { status: keyof typeof SELESAI } =>
  loan.status in SELESAI;

/** Loans that are over: paid off, cancelled, or not approved (design Peminjam-Riwayat). */
export function Riwayat() {
  const { ready, authenticated } = usePrivy();
  if (ready && !authenticated) return <SignIn side="borrower" />;
  return (
    <Layar
      peran="peminjam"
      judul="Riwayat"
      sub="Pinjaman yang sudah selesai atau dibatalkan."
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
      <SegmentedControl<Saring>
        label="Tampilkan"
        value={saring}
        onValueChange={setSaring}
        options={[
          { value: "semua", label: "Semua" },
          { value: "lunas", label: "Lunas" },
          { value: "batal", label: "Dibatalkan" },
        ]}
      />
      {tampil.length === 0 ? (
        <div className="empty">
          <p className="b">Belum ada di sini</p>
          <p className="k">
            Pinjaman yang sudah lunas atau dibatalkan akan tersimpan di halaman
            ini.
          </p>
          <p>
            <Link className="link" href="/apply">
              Ke Rak
            </Link>
          </p>
        </div>
      ) : (
        <ul className="daftar-berkas">
          {tampil.map((loan) => {
            const info = SELESAI[loan.status];
            const skema = skemaOf(loan.product);
            return (
              <li key={loan.id}>
                <div className={skema === "daisy" ? "berkas d" : "berkas a"}>
                  <div className="isi">
                    <div className="bag">
                      <span className="chip c-l">{JENIS[skema]}</span>
                      <span className={`chip ${info.chip}`}>{info.kata}</span>
                    </div>
                    <p className="j4 j riwayat-nama">{loan.businessName}</p>
                    <p className="n j3">{formatRupiah(loan.amount)}</p>
                    <p className="k redup">
                      {loan.status === "repaid"
                        ? `Dikembalikan ${formatRupiah(loan.totalDue)}. `
                        : ""}
                      Diajukan {formatDay(loan.createdAt)}
                    </p>
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
