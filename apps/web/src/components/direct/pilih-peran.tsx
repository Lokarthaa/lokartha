"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { MIN_CONTRIBUTION } from "@/lib/landing";
import { formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import { Dekor } from "../ui/dekor";
import { SignIn } from "./sign-in";

const PERAN = [
  {
    id: "pinjam",
    href: "/apply",
    judul: "Aku mau meminjam",
    isi: "Untuk usaha yang butuh modal",
    tab: "langit",
  },
  {
    id: "danai",
    href: "/lend",
    judul: "Aku mau mendanai",
    isi: `Danai usaha kecil, mulai ${formatRupiah(MIN_CONTRIBUTION)}`,
    tab: "rumput",
  },
] as const;

/** After signing in: two big tiles, one choice, then Lanjut (docs/DESIGN.md 18.2). */
export function PilihPeran() {
  const { ready, authenticated } = usePrivy();
  const router = useRouter();
  const [pilihan, setPilihan] = useState<(typeof PERAN)[number] | null>(null);
  if (!ready) return <Loading label="Menyiapkan…" />;
  if (!authenticated) return <SignIn side="borrower" />;
  return (
    <section className="masuk">
      <Dekor name="topi" size={64} className="dekor-ilustrasi" />
      <h1>Kamu mau apa?</h1>
      <fieldset className="peran">
        <legend className="visually-hidden">Pilih satu</legend>
        {PERAN.map((peran) => (
          <label
            key={peran.id}
            className="petak"
            data-tab={peran.tab}
            data-dipilih={pilihan?.id === peran.id ? "" : undefined}
          >
            <input
              type="radio"
              name="peran"
              className="visually-hidden"
              checked={pilihan?.id === peran.id}
              onChange={() => setPilihan(peran)}
            />
            <span className="petak-judul">{peran.judul}</span>
            <span>{peran.isi}</span>
          </label>
        ))}
      </fieldset>
      <button
        type="button"
        className="button primary block"
        disabled={pilihan === null}
        onClick={() => pilihan && router.push(pilihan.href)}
      >
        Lanjut
      </button>
    </section>
  );
}
