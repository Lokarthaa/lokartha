"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";
import { Ikon, type NamaIkon } from "./ikon";
import { Logo } from "./logo";
import { Sakelar, TombolTema, useTema } from "./tema";

/** Who the screen is for: it picks the menu and the color of the sky. */
export type Peran = "peminjam" | "pendana" | "umum";

const KUNCI_PERAN = "lokartha-peran";

interface Tautan {
  href: string;
  label: string;
  ikon: NamaIkon;
}

export const MENU: Record<Peran, Tautan[]> = {
  peminjam: [
    { href: "/apply", label: "Rak", ikon: "rak" },
    { href: "/riwayat", label: "Riwayat", ikon: "jam" },
    { href: "/bantuan", label: "Bantuan", ikon: "tanya" },
    { href: "/akun", label: "Akun", ikon: "orang" },
  ],
  pendana: [
    { href: "/lend", label: "Rak", ikon: "rak" },
    { href: "/lend/jelajah", label: "Jelajah", ikon: "cari" },
    { href: "/saldo", label: "Saldo", ikon: "dompet" },
    { href: "/akun", label: "Akun", ikon: "orang" },
  ],
  umum: [
    { href: "/", label: "Beranda", ikon: "rak" },
    { href: "/bantuan", label: "Bantuan", ikon: "tanya" },
    { href: "/akun", label: "Akun", ikon: "orang" },
  ],
};

/** Remembers which side the visitor last used, for shared pages like Akun. */
export function usePeran(peran: Peran | "otomatis"): Peran {
  const [dipakai, setDipakai] = useState<Peran>(
    peran === "otomatis" ? "umum" : peran,
  );
  useEffect(() => {
    if (peran === "otomatis") {
      const tersimpan = localStorage.getItem(KUNCI_PERAN);
      if (tersimpan === "peminjam" || tersimpan === "pendana") {
        setDipakai(tersimpan);
      }
      return;
    }
    setDipakai(peran);
    if (peran !== "umum") {
      try {
        localStorage.setItem(KUNCI_PERAN, peran);
      } catch {
        // Private mode: shared pages fall back to the general menu.
      }
    }
  }, [peran]);
  return dipakai;
}

const aktif = (pathname: string | null, href: string): boolean =>
  !!pathname &&
  (pathname === href ||
    // "/lend" is not active on "/lend/jelajah", which has its own tab.
    (href !== "/lend" && href !== "/" && pathname.startsWith(`${href}/`)));

/**
 * The frame of every app screen, from the design's phone screens:
 * a sky header with the title, the page on a sheet that overlaps it, and a
 * floating menu at the bottom. From 1024px it becomes the desktop dashboard:
 * a sidebar, a sky banner and the content beside it.
 */
export function Layar({
  peran: peranDiminta = "otomatis",
  judul,
  sub,
  kembali,
  atas,
  kanan,
  aksi,
  senja,
  daisy = false,
  langkah,
  lebar = false,
  children,
}: {
  peran?: Peran | "otomatis";
  judul: ReactNode;
  sub?: ReactNode;
  /** Shows a back button (to this address) in place of the logo on a phone. */
  kembali?: string;
  /** More in the sky header: a search field, a big figure, a profile. */
  atas?: ReactNode;
  /** Extra round buttons beside the theme toggle. */
  kanan?: ReactNode;
  /** The main button, pinned to the bottom of a phone screen. */
  aksi?: ReactNode;
  /** The pink evening sky; the lender's side has it by default. */
  senja?: boolean;
  /** The pink sky of the invoice screens, with dark words on it. */
  daisy?: boolean;
  /** Getting ready: which of the three steps this is, as bars over the title. */
  langkah?: 1 | 2 | 3;
  /** Content may use the whole width on a desktop. */
  lebar?: boolean;
  children: ReactNode;
}) {
  const peran = usePeran(peranDiminta);
  const pathname = usePathname();
  const [tema, gantiTema] = useTema();
  const menu = MENU[peran];
  const sore = senja ?? peran === "pendana";

  return (
    <div className="layar" data-peran={peran} data-aksi={aksi ? "" : undefined}>
      <a className="lompat" href="#isi">
        Lompat ke isi
      </a>

      <aside className="layar-sisi" aria-label="Menu samping">
        <Logo href={peran === "umum" ? "/" : (menu[0]?.href ?? "/")} />
        <nav aria-label="Menu utama" className="sisi-nav">
          {menu.map((tautan) => (
            <Link
              key={tautan.href}
              href={tautan.href}
              className="sb"
              aria-current={aktif(pathname, tautan.href) ? "page" : undefined}
            >
              <Ikon nama={tautan.ikon} />
              {tautan.label}
            </Link>
          ))}
        </nav>
        <div className="kartu p sisi-mode">
          <p className="k b">Mode</p>
          <div className="sisi-mode-baris">
            <span className="k redup">Gelap</span>
            <Sakelar
              nyala={tema === "gelap"}
              onGanti={gantiTema}
              label="Mode gelap"
            />
          </div>
        </div>
      </aside>

      <div className="layar-utama">
        <header
          className={
            daisy
              ? "layar-atas langit daisy"
              : sore
                ? "layar-atas langit senja"
                : "layar-atas langit"
          }
        >
          {kembali ? (
            <>
              <div className="pesawat layar-pesawat" aria-hidden="true">
                <img src="/d/pesawat.svg" alt="" />
              </div>
              <img
                className="awan pelan"
                src="/d/awan-3.svg"
                alt=""
                style={{ width: 150, left: -70, bottom: -40, opacity: 0.85 }}
              />
            </>
          ) : (
            <>
              <span className="deko-matahari" aria-hidden="true" />
              <img
                className="awan"
                src={sore ? "/d/awan-1.svg" : "/d/awan-pink.svg"}
                alt=""
                style={{ width: 300, right: -150, bottom: -110, opacity: 0.9 }}
              />
            </>
          )}
          <div className="atas">
            {kembali ? (
              <Link
                className="bk layar-kembali"
                href={kembali}
                aria-label="Kembali"
              >
                <Ikon nama="kembali" />
              </Link>
            ) : (
              <Logo className="layar-logo" href={menu[0]?.href ?? "/"} />
            )}
            <div className="kanan">
              {kanan}
              <TombolTema />
            </div>
          </div>
          {langkah ? (
            <div
              className="lgk"
              role="img"
              aria-label={`Langkah ${langkah} dari 3`}
            >
              {[1, 2, 3].map((i) => (
                <i key={i} className={i <= langkah ? "on" : undefined} />
              ))}
            </div>
          ) : null}
          <div className="tj">
            <h1>{judul}</h1>
            {sub ? <p className="sub">{sub}</p> : null}
          </div>
          {atas ? <div className="layar-atas-tambah">{atas}</div> : null}
        </header>

        <main id="isi" className={lebar ? "layar-isi lebar" : "layar-isi"}>
          {children}
        </main>

        {aksi ? <div className="layar-aksi">{aksi}</div> : null}
      </div>

      {aksi ? null : (
        <nav
          className={peran === "pendana" ? "nav dana" : "nav"}
          aria-label="Menu"
        >
          {menu.map((tautan) => {
            const on = aktif(pathname, tautan.href);
            return (
              <Link
                key={tautan.href}
                href={tautan.href}
                className={on ? "on" : undefined}
                aria-current={on ? "page" : undefined}
                aria-label={tautan.label}
              >
                <Ikon nama={tautan.ikon} />
                <span className="lb">{tautan.label}</span>
              </Link>
            );
          })}
        </nav>
      )}
    </div>
  );
}
