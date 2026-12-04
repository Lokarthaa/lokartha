"use client";

import Link from "next/link";
import { useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { Logo } from "@/components/d/logo";
import { TombolTema } from "@/components/d/tema";
import { BottomSheet } from "@/components/hantui/bottom-sheet";

const TAUTAN = [
  { href: "#atas", label: "Beranda" },
  { href: "#fitur", label: "Pinjaman" },
  { href: "#hitung", label: "Hitung" },
  { href: "#pendana", label: "Pendana" },
  { href: "#risiko", label: "Risiko" },
];

/** The landing's top bar: menu as pills on a desktop, in a sheet on a phone. */
export function LandingAtas() {
  const [buka, setBuka] = useState(false);
  return (
    <header className="landing-atas lp-atas">
      <Logo besar />
      <nav className="landing-nav" aria-label="Bagian halaman">
        {TAUTAN.map((tautan, i) => (
          <a
            key={tautan.href}
            className={i === 0 ? "navl on" : "navl"}
            href={tautan.href}
            aria-current={i === 0 ? "location" : undefined}
          >
            {tautan.label}
          </a>
        ))}
      </nav>
      <div className="landing-kanan">
        <TombolTema />
        <Link className="btn btn-krem btn-k landing-masuk" href="/mulai">
          Masuk
        </Link>
        <button
          type="button"
          className="bk landing-menu"
          aria-label="Buka menu"
          aria-expanded={buka}
          onClick={() => setBuka(true)}
        >
          <Ikon nama="menu" />
        </button>
      </div>
      <BottomSheet open={buka} onOpenChange={setBuka} title="Menu">
        <nav aria-label="Bagian halaman" className="menu-daftar">
          {[
            { href: "#hitung", label: "Hitung pinjaman", ikon: "jam" as const },
            {
              href: "#pendana",
              label: "Untuk pendana",
              ikon: "dompet" as const,
            },
            {
              href: "#risiko",
              label: "Risiko dan biaya",
              ikon: "awas" as const,
            },
            { href: "/bantuan", label: "Bantuan", ikon: "tanya" as const },
          ].map((tautan) => (
            <a
              key={tautan.href}
              className="li"
              href={tautan.href}
              onClick={() => setBuka(false)}
            >
              <span className="ico l" aria-hidden="true">
                <Ikon nama={tautan.ikon} />
              </span>
              <span className="t">
                <b>{tautan.label}</b>
              </span>
              <Ikon nama="lanjut" />
            </a>
          ))}
        </nav>
        <Link className="btn btn-lebar" href="/mulai">
          Masuk
        </Link>
      </BottomSheet>
    </header>
  );
}
