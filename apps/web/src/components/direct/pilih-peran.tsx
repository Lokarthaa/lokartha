"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Layar } from "@/components/d/layar";
import { MIN_CONTRIBUTION } from "@/lib/landing";
import { formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import { SignIn } from "./sign-in";

const PERAN = [
  {
    id: "pinjam",
    href: "/apply",
    judul: "Aku mau meminjam",
    isi: "Untuk usaha yang butuh modal",
    label: "Usaha",
    chip: "c-l",
    gambar: "/d/ilus-warung.svg",
  },
  {
    id: "danai",
    href: "/lend",
    judul: "Aku mau mendanai",
    isi: `Danai usaha kecil, mulai ${formatRupiah(MIN_CONTRIBUTION)}`,
    label: "Pendana",
    chip: "c-d",
    gambar: "/d/ilus-patungan.svg",
  },
] as const;

/** After signing in: two big options, one choice, then Lanjut (design Onb-Peran). */
export function PilihPeran() {
  const { ready, authenticated } = usePrivy();
  const router = useRouter();
  const [pilihan, setPilihan] = useState<(typeof PERAN)[number] | null>(null);
  if (!ready) return <Loading label="Menyiapkan…" />;
  if (!authenticated) return <SignIn side="borrower" />;
  return (
    <Layar
      peran="umum"
      judul="Kamu mau apa?"
      sub="Pilih satu. Nanti bisa kamu ganti dari menu."
      kembali="/"
      aksi={
        <button
          type="button"
          className="button primary btn btn-lebar"
          disabled={pilihan === null}
          onClick={() => pilihan && router.push(pilihan.href)}
        >
          Lanjut
        </button>
      }
    >
      <fieldset className="peran-pilih">
        <legend className="visually-hidden">Pilih satu</legend>
        {PERAN.map((peran) => {
          const on = pilihan?.id === peran.id;
          return (
            <label
              key={peran.id}
              className={on ? "opsi on peran-kartu" : "opsi peran-kartu"}
            >
              <input
                type="radio"
                name="peran"
                className="visually-hidden"
                checked={on}
                onChange={() => setPilihan(peran)}
              />
              <span className={`peran-gambar ${peran.id}`} aria-hidden="true">
                <img
                  src="/d/awan-3.svg"
                  alt=""
                  className={`peran-awan ${peran.id}`}
                />
                <img className="ilus" src={peran.gambar} alt="" />
              </span>
              <span className="peran-baris">
                <span className="radio" aria-hidden="true" />
                <span className="peran-teks">
                  <b>{peran.judul}</b>
                  <span className="k redup">{peran.isi}</span>
                </span>
                <span className={`chip ${peran.chip}`}>{peran.label}</span>
              </span>
            </label>
          );
        })}
      </fieldset>
      <p className="k redup">
        Mau meminjam dan mendanai? Pakai akun lain untuk peran kedua.
      </p>
    </Layar>
  );
}
