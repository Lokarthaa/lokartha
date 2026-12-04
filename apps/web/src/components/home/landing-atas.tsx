"use client";

import { LayoutGroup, motion } from "motion/react";
import { type MouseEvent, useEffect, useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { Logo } from "@/components/d/logo";
import { TombolTema } from "@/components/d/tema";
import { BottomSheet } from "@/components/hantui/bottom-sheet";
import { gerakDikurangi, gulirKe } from "./gulir";
import { TombolMasuk } from "./tombol-masuk";

const TAUTAN = [
  { href: "#atas", label: "Beranda" },
  { href: "#fitur", label: "Pinjaman" },
  { href: "#hitung", label: "Hitung" },
  { href: "#pendana", label: "Pendana" },
  { href: "#risiko", label: "Risiko" },
];

/** Which section is under the middle of the screen. */
function useBagianAktif(): string {
  const [aktif, setAktif] = useState("atas");
  useEffect(() => {
    const daftar = TAUTAN.map((t) =>
      document.getElementById(t.href.slice(1)),
    ).filter((el): el is HTMLElement => el !== null);
    const amati = new IntersectionObserver(
      (entri) => {
        for (const e of entri) {
          if (e.isIntersecting) setAktif(e.target.id);
        }
      },
      { rootMargin: "-45% 0px -50% 0px" },
    );
    for (const el of daftar) amati.observe(el);
    return () => amati.disconnect();
  }, []);
  return aktif;
}

/** True once the hero's own menu has scrolled away. */
function useMelayang(): boolean {
  const [melayang, setMelayang] = useState(false);
  useEffect(() => {
    const cek = () => setMelayang(window.scrollY > 140);
    cek();
    window.addEventListener("scroll", cek, { passive: true });
    return () => window.removeEventListener("scroll", cek);
  }, []);
  return melayang;
}

/**
 * The landing's top bar: menu as pills on a desktop, in a sheet on a phone.
 * A click glides to its section; the dark pill slides to whichever section is
 * on screen, and once the hero scrolls away the whole bar floats on top of
 * the page as a frosted strip.
 */
export function LandingAtas() {
  const [buka, setBuka] = useState(false);
  const aktif = useBagianAktif();
  const melayang = useMelayang();
  const pergi = (event: MouseEvent<HTMLAnchorElement>, href: string) => {
    if (!href.startsWith("#")) return;
    event.preventDefault();
    setBuka(false);
    // Let the sheet finish closing (it hands focus back) before moving.
    window.setTimeout(() => gulirKe(href.slice(1)), buka ? 380 : 0);
  };
  return (
    <header
      className={
        melayang ? "landing-atas lp-atas melayang" : "landing-atas lp-atas"
      }
    >
      <Logo besar />
      <LayoutGroup id="lp-nav">
        <nav className="landing-nav lp-nav" aria-label="Bagian halaman">
          {TAUTAN.map((tautan) => {
            const on = aktif === tautan.href.slice(1);
            return (
              <a
                key={tautan.href}
                className={on ? "navl on" : "navl"}
                href={tautan.href}
                aria-current={on ? "location" : undefined}
                onClick={(event) => pergi(event, tautan.href)}
              >
                {on ? (
                  <motion.span
                    layoutId="lp-nav-pil"
                    className="navl-pil"
                    transition={
                      gerakDikurangi()
                        ? { duration: 0 }
                        : { type: "spring", stiffness: 420, damping: 34 }
                    }
                  />
                ) : null}
                <span className="navl-kata">{tautan.label}</span>
              </a>
            );
          })}
        </nav>
      </LayoutGroup>
      <div className="landing-kanan">
        <TombolTema />
        <TombolMasuk className="btn btn-krem btn-k landing-masuk" />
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
              aria-current={
                aktif === tautan.href.slice(1) ? "location" : undefined
              }
              onClick={(event) => pergi(event, tautan.href)}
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
        <TombolMasuk
          className="btn btn-lebar"
          onSebelum={() => setBuka(false)}
        />
      </BottomSheet>
    </header>
  );
}
