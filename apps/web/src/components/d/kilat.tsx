"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { dengarKabar, type KabarKilat } from "@/lib/kabar-kilat";
import { useT } from "./bahasa";
import { Ikon } from "./ikon";

/** How long a piece of news stays on screen. */
const TAMPIL_MS = 8_000;

/** News told the moment it happens (a score out, money from a lender), at the bottom of any page. */
export function Kilat() {
  const t = useT();
  const [daftar, setDaftar] = useState<KabarKilat[]>([]);
  useEffect(
    () =>
      dengarKabar((baru) => {
        setDaftar((lama) => [
          ...lama.filter((item) => !baru.some((b) => b.id === item.id)),
          ...baru,
        ]);
        for (const item of baru) {
          window.setTimeout(
            () => setDaftar((lama) => lama.filter((row) => row.id !== item.id)),
            TAMPIL_MS,
          );
        }
      }),
    [],
  );
  if (daftar.length === 0) return null;
  return (
    <div className="kilat" role="status" aria-live="polite">
      {daftar.map((item) => (
        <div key={item.id} className="kilat-item">
          <span className="kilat-ikon" aria-hidden="true">
            <Ikon nama="lonceng" />
          </span>
          <Link href={item.ke} className="kilat-isi">
            <b>{t(item.judul)}</b>
            <span>{t(item.isi)}</span>
          </Link>
          <button
            type="button"
            className="kilat-tutup"
            aria-label={t("Tutup", "Close")}
            onClick={() =>
              setDaftar((lama) => lama.filter((row) => row.id !== item.id))
            }
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
