"use client";

import { motion } from "motion/react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";
import { Ikon, type NamaIkon } from "./ikon";
import { Logo } from "./logo";
import { TombolTema } from "./tema";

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
    { href: "/ajukan", label: "Ajukan", ikon: "tambah" },
    { href: "/bayar", label: "Bayar", ikon: "dompet" },
    { href: "/riwayat", label: "Riwayat", ikon: "jam" },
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

/** Spring for the sliding menu marker; none when motion is turned down. */
function usePegas():
  | { duration: number }
  | {
      type: "spring";
      stiffness: number;
      damping: number;
      duration?: undefined;
    } {
  const [tenang, setTenang] = useState(false);
  useEffect(() => {
    setTenang(
      window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
        document.documentElement.dataset.gerak === "kurang",
    );
  }, []);
  return tenang
    ? { duration: 0 }
    : ({ type: "spring", stiffness: 480, damping: 38 } as const);
}

const MotionNav = motion.nav;
const MotionLink = motion.create(Link);

const aktif = (pathname: string | null, href: string): boolean =>
  !!pathname &&
  (pathname === href ||
    // "/lend" is not active on "/lend/jelajah", which has its own tab.
    (href !== "/lend" && href !== "/" && pathname.startsWith(`${href}/`)));

/**
 * The frame of every app screen, from the design's phone screens:
 * a sky header with the title, the page on a sheet that overlaps it, and a
 * floating menu at the bottom that stays on every app screen. From 1024px it
 * is a plain website: a top bar with the same menu as tabs, then the sky
 * banner and the cards in a centred column.
 */
export function Layar({
  peran: peranDiminta = "otomatis",
  judul,
  sub,
  kembali,
  onKembali,
  atas,
  kanan,
  aksi,
  senja,
  daisy = false,
  hias,
  langkah,
  lebar = false,
  menu: adaMenu = true,
  penuh,
  children,
}: {
  peran?: Peran | "otomatis";
  judul: ReactNode;
  sub?: ReactNode;
  /** Shows a back button (to this address) in place of the logo on a phone. */
  kembali?: string;
  /** A back button that stays on this page (a detail opened from a list). */
  onKembali?: () => void;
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
  /** The sky's decoration, as each design frame draws it. */
  hias?: "matahari" | "pesawat" | "awan" | "kilau" | "polos";
  /** Getting ready: which of the three steps this is, as bars over the title. */
  langkah?: 1 | 2 | 3;
  /** False on pages outside the app, like a buyer's invoice page. */
  menu?: boolean;
  /** Content may use the whole width on a desktop. */
  lebar?: boolean;
  /**
   * A full-screen step before the dashboard (choosing a side, getting
   * verified): no sidebar or menu on a desktop, the choice centred under a
   * tall sky. On by default for /mulai.
   */
  penuh?: boolean;
  children: ReactNode;
}) {
  const peran = usePeran(peranDiminta);
  const pathname = usePathname();
  const menu = MENU[peran];
  const sore = senja ?? peran === "pendana";
  const pegas = usePegas();
  const layarPenuh = penuh ?? pathname?.startsWith("/mulai") ?? false;

  return (
    <div
      className="layar"
      data-peran={peran}
      data-aksi={aksi ? "" : undefined}
      data-penuh={layarPenuh ? "" : undefined}
      data-menu={adaMenu && !layarPenuh ? "" : undefined}
    >
      <a className="lompat" href="#isi">
        Lompat ke isi
      </a>

      {adaMenu && !layarPenuh ? (
        <header className="layar-bar">
          <div className="layar-bar-isi">
            <Logo href={peran === "umum" ? "/" : (menu[0]?.href ?? "/")} />
            <nav aria-label="Menu utama" className="bar-nav">
              {menu.map((tautan) => {
                const on = aktif(pathname, tautan.href);
                return (
                  <Link
                    key={tautan.href}
                    href={tautan.href}
                    className={on ? "bar-tab on" : "bar-tab"}
                    aria-current={on ? "page" : undefined}
                  >
                    {on ? (
                      <motion.span
                        layoutId="bar-penanda"
                        className="bar-pil"
                        transition={pegas}
                        style={{ borderRadius: 999 }}
                      />
                    ) : null}
                    <Ikon nama={tautan.ikon} />
                    <span className="bar-kata">{tautan.label}</span>
                  </Link>
                );
              })}
            </nav>
            <div className="bar-kanan">
              {kanan}
              <TombolTema />
              {peran === "umum" ? null : (
                <Link
                  className="bk"
                  href="/notifikasi"
                  aria-label="Pemberitahuan"
                  aria-current={pathname === "/notifikasi" ? "page" : undefined}
                >
                  <Ikon nama="lonceng" />
                </Link>
              )}
            </div>
          </div>
        </header>
      ) : null}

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
          <HiasLangit
            jenis={
              hias ??
              (kembali || onKembali ? "pesawat" : sore ? "awan" : "matahari")
            }
            sore={sore}
          />
          <div className="atas">
            {onKembali ? (
              <button
                type="button"
                className="bk layar-kembali"
                onClick={onKembali}
                aria-label="Kembali"
              >
                <Ikon nama="kembali" />
              </button>
            ) : kembali ? (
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
              {peran === "umum" ? null : (
                <Link
                  className="bk"
                  href="/notifikasi"
                  aria-label="Pemberitahuan"
                  aria-current={pathname === "/notifikasi" ? "page" : undefined}
                >
                  <Ikon nama="lonceng" />
                </Link>
              )}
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

      {adaMenu && !layarPenuh ? (
        <MotionNav
          layout
          transition={pegas}
          className={peran === "pendana" ? "nav dana" : "nav"}
          aria-label="Menu"
        >
          {menu.map((tautan) => {
            const on = aktif(pathname, tautan.href);
            return (
              <MotionLink
                layout
                transition={pegas}
                key={tautan.href}
                href={tautan.href}
                className={on ? "on" : undefined}
                aria-current={on ? "page" : undefined}
                aria-label={tautan.label}
              >
                {on ? (
                  <motion.span
                    layoutId="nav-penanda"
                    className="nav-pil"
                    transition={pegas}
                    style={{ borderRadius: 999 }}
                  />
                ) : null}
                <motion.span
                  layout="position"
                  transition={pegas}
                  className="nav-ikon"
                >
                  <Ikon nama={tautan.ikon} />
                </motion.span>
                {on ? (
                  <motion.span
                    layout="position"
                    className="lb"
                    initial={pegas.duration === 0 ? false : { opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={pegas}
                  >
                    {tautan.label}
                  </motion.span>
                ) : null}
              </MotionLink>
            );
          })}
        </MotionNav>
      ) : null}
    </div>
  );
}

/** The clouds, sun, plane or sparkles over a frame's title. Decoration only. */
function HiasLangit({
  jenis,
  sore,
}: {
  jenis: "matahari" | "pesawat" | "awan" | "kilau" | "polos";
  sore: boolean;
}) {
  if (jenis === "polos") return null;
  if (jenis === "pesawat") {
    return (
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
    );
  }
  if (jenis === "kilau") {
    return (
      <>
        <i className="deko-kilau" style={{ right: 40, top: 70 }} />
        <i
          className="deko-kilau"
          style={{
            right: 96,
            top: 110,
            animationDelay: "-1s",
            width: 9,
            height: 9,
          }}
        />
        <i
          className="deko-kilau"
          style={{
            right: 150,
            top: 56,
            animationDelay: "-2s",
            width: 7,
            height: 7,
          }}
        />
        <img
          className="awan pelan"
          src="/d/awan-2.svg"
          alt=""
          style={{ width: 170, left: -80, bottom: -60, opacity: 0.8 }}
        />
      </>
    );
  }
  if (jenis === "awan") {
    return (
      <>
        <img
          className="awan"
          src="/d/awan-2.svg"
          alt=""
          style={{ width: 200, right: -90, bottom: -56, opacity: 0.95 }}
        />
        <img
          className="awan pelan"
          src="/d/awan-3.svg"
          alt=""
          style={{ width: 120, right: 70, top: -26, opacity: 0.6 }}
        />
      </>
    );
  }
  return (
    <>
      <span className="deko-matahari" aria-hidden="true" />
      <img
        className="awan"
        src="/d/awan-pink.svg"
        alt=""
        style={{ width: 300, right: -150, bottom: -110, opacity: 0.9 }}
      />
      {sore ? null : (
        <img
          className="awan"
          src="/d/awan-3.svg"
          alt=""
          style={{ width: 180, right: -50, top: -40, opacity: 0.22 }}
        />
      )}
    </>
  );
}
