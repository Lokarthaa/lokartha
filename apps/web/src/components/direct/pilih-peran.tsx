"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Ikon } from "@/components/d/ikon";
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
    ikon: "rak",
    ikonWarna: "l",
  },
  {
    id: "danai",
    href: "/lend",
    judul: "Aku mau mendanai",
    isi: `Danai usaha kecil, mulai ${formatRupiah(MIN_CONTRIBUTION)}`,
    label: "Pendana",
    chip: "c-d",
    ikon: "dompet",
    ikonWarna: "d",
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
      sub="Pilih satu dulu. Nanti bisa kamu ganti dari menu."
      aksi={
        <button
          type="button"
          className="button primary block"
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
            <label key={peran.id} className={on ? "opsi on" : "opsi"}>
              <input
                type="radio"
                name="peran"
                className="visually-hidden"
                checked={on}
                onChange={() => setPilihan(peran)}
              />
              <span className={`ico ${peran.ikonWarna}`} aria-hidden="true">
                <Ikon nama={peran.ikon} />
              </span>
              <span className="peran-teks">
                <span className={`chip ${peran.chip}`}>{peran.label}</span>
                <b className="j4 j">{peran.judul}</b>
                <span className="k redup">{peran.isi}</span>
              </span>
              <span className="radio" aria-hidden="true" />
            </label>
          );
        })}
      </fieldset>
    </Layar>
  );
}
