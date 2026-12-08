"use client";

import { usePrivy } from "@privy-io/react-auth";
import { motion } from "motion/react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";
import { TombolBahasa, useT } from "./bahasa";
import { Ikon, type NamaIkon } from "./ikon";
import { Kilat } from "./kilat";
import { Logo } from "./logo";
import { TombolTema } from "./tema";

/** Who the screen is for: it picks the menu and the color of the sky. */
export type Peran = "peminjam" | "pendana" | "umum";

const KUNCI_PERAN = "lokartha-peran";

interface Tautan {
  href: string;
  label: string;
  /** The same label in English. */
  en: string;
  ikon: NamaIkon;
}

export const MENU: Record<Peran, Tautan[]> = {
  peminjam: [
    { href: "/beranda", label: "Home", en: "Home", ikon: "rak" },
    { href: "/ajukan", label: "Ajukan", en: "Apply", ikon: "tambah" },
    { href: "/bayar", label: "Bayar", en: "Pay", ikon: "dompet" },
    { href: "/riwayat", label: "Riwayat", en: "History", ikon: "jam" },
    { href: "/akun", label: "Akun", en: "Account", ikon: "orang" },
  ],
  pendana: [
    { href: "/lend", label: "Home", en: "Home", ikon: "rak" },
    { href: "/lend/jelajah", label: "Jelajah", en: "Explore", ikon: "cari" },
    { href: "/saldo", label: "Saldo", en: "Balance", ikon: "dompet" },
    { href: "/akun", label: "Akun", en: "Account", ikon: "orang" },
  ],
  umum: [
    { href: "/", label: "Beranda", en: "Home", ikon: "rak" },
    { href: "/bantuan", label: "Bantuan", en: "Help", ikon: "tanya" },
    { href: "/akun", label: "Akun", en: "Account", ikon: "orang" },
  ],
};

/**
 * The desktop top bar's tabs, from the design's desktop frames: words only,
 * and Akun moves to the name chip on the right.
 */
export const MENU_LEBAR: Record<Peran, Tautan[]> = {
  peminjam: [
    { href: "/beranda", label: "Home", en: "Home", ikon: "rak" },
    { href: "/ajukan", label: "Ajukan", en: "Apply", ikon: "tambah" },
    { href: "/bayar", label: "Bayar", en: "Pay", ikon: "dompet" },
    { href: "/riwayat", label: "Riwayat", en: "History", ikon: "jam" },
    { href: "/bantuan", label: "Bantuan", en: "Help", ikon: "tanya" },
  ],
  pendana: [
    { href: "/lend", label: "Home", en: "Home", ikon: "rak" },
    { href: "/lend/jelajah", label: "Jelajah", en: "Explore", ikon: "cari" },
    { href: "/saldo", label: "Saldo", en: "Balance", ikon: "dompet" },
    { href: "/bantuan", label: "Bantuan", en: "Help", ikon: "tanya" },
  ],
  umum: [
    { href: "/", label: "Beranda", en: "Home", ikon: "rak" },
    { href: "/bantuan", label: "Bantuan", en: "Help", ikon: "tanya" },
  ],
};

/** The signed-in person's first name and initial, for the top bar's chip. */
function useNamaPendek(): { nama: string; huruf: string } | null {
  const { ready, authenticated, user } = usePrivy();
  if (!ready || !authenticated || !user) return null;
  const penuh =
    user.google?.name ??
    user.email?.address?.split("@")[0] ??
    user.google?.email?.split("@")[0] ??
    null;
  if (!penuh) return { nama: "", huruf: "?" };
  const [depan = penuh, kedua] = penuh.trim().split(/\s+/);
  return {
    nama: kedua ? `${depan} ${kedua.charAt(0).toUpperCase()}.` : depan,
    huruf: depan.charAt(0).toUpperCase(),
  };
}

/** Told when a menu item is pressed, even the page already open (e.g. Home). */
export const MENU_DITEKAN = "lokartha-menu";
const kabarMenu = () => window.dispatchEvent(new Event(MENU_DITEKAN));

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
    // A request under way belongs to the Ajukan tab.
    (href === "/ajukan" && pathname === "/pengajuan") ||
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
  chip,
  aksiAtas,
  rail,
  fokus: fokusDiminta,
  namaLangkah,
  polos = false,
  railKiri = false,
  children,
}: {
  /**
   * On a desktop the title sits plainly over the page, no sky, while the
   * menu stays (Akun, Pemberitahuan).
   */
  polos?: boolean;
  /** The desktop column goes on the left of the page instead. */
  railKiri?: boolean;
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
  /** A small glass label over the title on a desktop, like today's date. */
  chip?: ReactNode;
  /** Buttons on the right of the desktop sky banner. Desktop only. */
  aksiAtas?: ReactNode;
  /**
   * The desktop's right column, sticky beside the page. On a phone it
   * follows the page's own cards.
   */
  rail?: ReactNode;
  /**
   * A step of a task (paying, applying): on a desktop the bar keeps only
   * "back" and the steps, and the title sits plainly over the page, no sky.
   * On whenever `langkah` is given.
   */
  fokus?: boolean;
  /** The names of the three steps, shown in the desktop bar. */
  namaLangkah?: [string, string, string];
  children: ReactNode;
}) {
  const peran = usePeran(peranDiminta);
  const pathname = usePathname();
  const menu = MENU[peran];
  const menuLebar = MENU_LEBAR[peran];
  const saya = useNamaPendek();
  const sore = senja ?? peran === "pendana";
  const pegas = usePegas();
  const layarPenuh = penuh ?? pathname?.startsWith("/mulai") ?? false;
  const t = useT();
  const fokus =
    layarPenuh || !adaMenu || (fokusDiminta ?? langkah !== undefined);

  return (
    <div
      className="layar"
      data-peran={peran}
      data-aksi={aksi ? "" : undefined}
      data-penuh={layarPenuh ? "" : undefined}
      data-menu={adaMenu && !layarPenuh ? "" : undefined}
      data-fokus={fokus ? "" : undefined}
      data-rail={rail ? "" : undefined}
      data-polos={polos ? "" : undefined}
      data-rail-kiri={rail && railKiri ? "" : undefined}
    >
      <a className="lompat" href="#isi">
        {t("Lompat ke isi", "Skip to content")}
      </a>

      <header className="dk-top">
        <div className="dk-wrap">
          <div className="dk-bar">
            <Logo href={peran === "umum" ? "/" : (menu[0]?.href ?? "/")} />
            {fokus ? (
              <TombolKembali kembali={kembali} onKembali={onKembali} />
            ) : (
              <nav aria-label={t("Menu utama", "Main menu")} className="dk-nav">
                {menuLebar.map((tautan) => {
                  const on = aktif(pathname, tautan.href);
                  return (
                    <Link
                      key={tautan.href}
                      href={tautan.href}
                      onClick={kabarMenu}
                      className={on ? "on" : undefined}
                      aria-current={on ? "page" : undefined}
                    >
                      {on ? (
                        <motion.span
                          layoutId="dk-penanda"
                          className="dk-pil"
                          transition={pegas}
                          style={{ borderRadius: 999 }}
                        />
                      ) : null}
                      <span className="dk-kata">
                        {t(tautan.label, tautan.en)}
                      </span>
                    </Link>
                  );
                })}
              </nav>
            )}
            {fokus && langkah ? (
              <LangkahAtas langkah={langkah} nama={namaLangkah} />
            ) : null}
            <div className="dk-kanan">
              {kanan}
              <TombolBahasa className="bk bhs dk-tm" />
              <TombolTema className="bk tm dk-tm" />
              {peran === "umum" || fokus ? null : (
                <>
                  <Link
                    className="dk-ikon"
                    href="/notifikasi"
                    aria-label={t("Pemberitahuan", "Notifications")}
                    aria-current={
                      pathname === "/notifikasi" ? "page" : undefined
                    }
                  >
                    <Ikon nama="lonceng" />
                  </Link>
                  {saya ? (
                    <Link
                      className="dk-avt"
                      href="/akun"
                      aria-current={pathname === "/akun" ? "page" : undefined}
                    >
                      <span>{saya.huruf}</span>
                      {saya.nama || t("Akun", "Account")}
                    </Link>
                  ) : null}
                </>
              )}
            </div>
          </div>
        </div>
      </header>

      <div className="layar-utama">
        {(kembali || onKembali) &&
        !fokus &&
        // A page that is a tab of the bar needs no "back" on a desktop.
        (onKembali || !menuLebar.some((t) => t.href === pathname)) ? (
          <TombolKembali kembali={kembali} onKembali={onKembali} teks />
        ) : null}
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
          <AwanHanyut />
          <div className="atas">
            {onKembali ? (
              <button
                type="button"
                className="bk layar-kembali"
                onClick={onKembali}
                aria-label={t("Kembali", "Back")}
              >
                <Ikon nama="kembali" />
              </button>
            ) : kembali ? (
              <Link
                className="bk layar-kembali"
                href={kembali}
                aria-label={t("Kembali", "Back")}
              >
                <Ikon nama="kembali" />
              </Link>
            ) : (
              <Logo className="layar-logo" href={menu[0]?.href ?? "/"} />
            )}
            <div className="kanan">
              {kanan}
              <TombolBahasa />
              <TombolTema />
              {peran === "umum" ? null : (
                <Link
                  className="bk"
                  href="/notifikasi"
                  aria-label={t("Pemberitahuan", "Notifications")}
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
              aria-label={t(
                `Langkah ${langkah} dari 3`,
                `Step ${langkah} of 3`,
              )}
            >
              {[1, 2, 3].map((i) => (
                <i key={i} className={i <= langkah ? "on" : undefined} />
              ))}
            </div>
          ) : null}
          <div className="layar-atas-isi">
            {chip ? (
              <span className="chip c-kaca layar-chip">{chip}</span>
            ) : null}
            <div className="tj">
              <h1>{judul}</h1>
              {sub ? <p className="sub">{sub}</p> : null}
            </div>
            {atas ? <div className="layar-atas-tambah">{atas}</div> : null}
          </div>
          {aksiAtas ? <div className="layar-atas-aksi">{aksiAtas}</div> : null}
        </header>

        <main
          id="isi"
          className={lebar ? "layar-isi lebar" : "layar-isi"}
          data-rail={rail ? "" : undefined}
        >
          {rail ? (
            <>
              <div className="layar-kolom">{children}</div>
              <aside className="layar-rail">
                {rail}
                {aksi ? (
                  <div className="layar-aksi layar-aksi-rail">{aksi}</div>
                ) : null}
              </aside>
            </>
          ) : (
            children
          )}
        </main>

        {aksi && !rail ? <div className="layar-aksi">{aksi}</div> : null}
      </div>

      {adaMenu && !layarPenuh ? (
        <MotionNav
          layout
          transition={pegas}
          className={peran === "pendana" ? "nav dana" : "nav"}
          aria-label={t("Menu", "Menu")}
        >
          {menu.map((tautan) => {
            const on = aktif(pathname, tautan.href);
            return (
              <MotionLink
                layout
                transition={pegas}
                key={tautan.href}
                href={tautan.href}
                onClick={kabarMenu}
                className={on ? "on" : undefined}
                aria-current={on ? "page" : undefined}
                aria-label={t(tautan.label, tautan.en)}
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
                    {t(tautan.label, tautan.en)}
                  </motion.span>
                ) : null}
              </MotionLink>
            );
          })}
        </MotionNav>
      ) : null}
      <Kilat />
    </div>
  );
}

/** "Back", as a round button in the desktop bar or a link over the banner. */
function TombolKembali({
  kembali,
  onKembali,
  teks = false,
}: {
  kembali?: string;
  onKembali?: () => void;
  teks?: boolean;
}) {
  const t = useT();
  const kelas = teks ? "dk-balik" : "dk-ikon dk-balik-bk";
  const isi = teks ? (
    <>
      <Ikon nama="kembali" />
      {t("Kembali", "Back")}
    </>
  ) : (
    <Ikon nama="kembali" />
  );
  if (onKembali) {
    return (
      <button
        type="button"
        className={kelas}
        onClick={onKembali}
        aria-label={teks ? undefined : t("Kembali", "Back")}
      >
        {isi}
      </button>
    );
  }
  if (kembali) {
    return (
      <Link
        className={kelas}
        href={kembali}
        aria-label={teks ? undefined : t("Kembali", "Back")}
      >
        {isi}
      </Link>
    );
  }
  return null;
}

/** A task's numbered steps, in the middle of the desktop bar. */
function LangkahAtas({
  langkah,
  nama,
}: {
  langkah: 1 | 2 | 3;
  nama?: [string, string, string] | undefined;
}) {
  const t = useT();
  const daftar = nama ?? [1, 2, 3].map((n) => t(`Langkah ${n}`, `Step ${n}`));
  return (
    <ol
      className="dk-steps"
      aria-label={t(`Langkah ${langkah} dari 3`, `Step ${langkah} of 3`)}
    >
      {daftar.map((namaIni, i) => {
        const nomor = i + 1;
        const kelas =
          nomor === langkah ? "on" : nomor < langkah ? "ok" : undefined;
        return (
          <li key={namaIni} style={{ display: "contents" }}>
            {i > 0 ? <b aria-hidden="true" /> : null}
            <span
              className={kelas}
              aria-current={nomor === langkah ? "step" : undefined}
            >
              <i>{nomor < langkah ? "✓" : nomor}</i>
              {namaIni}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * Clouds drifting slowly across the sky and, on a desktop, a paper plane
 * flying its dotted route, as on the design's boards. Decoration only.
 */
function AwanHanyut() {
  return (
    <>
      <img
        className="lk-awan"
        src="/d/awan-2.svg"
        alt=""
        aria-hidden="true"
        style={{ width: 220, top: 18, opacity: 0.75, animationDelay: "-20s" }}
      />
      <img
        className="lk-awan"
        src="/d/awan-1.svg"
        alt=""
        aria-hidden="true"
        style={{
          width: 300,
          bottom: -60,
          opacity: 0.85,
          animationDuration: "90s",
          animationDelay: "-55s",
        }}
      />
      <div
        className="lk-rute dk-saja"
        aria-hidden="true"
        style={{ top: 26, width: 170, animationDelay: "-9s" }}
      >
        <div className="pesawat" style={{ width: 170 }}>
          <img src="/d/pesawat.svg" alt="" style={{ width: "100%" }} />
        </div>
      </div>
    </>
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
