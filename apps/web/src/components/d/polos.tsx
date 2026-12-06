import type { ReactNode } from "react";
import type { Teks } from "@/lib/bahasa";
import { teksServer } from "@/lib/bahasa-server";
import { TombolBahasa } from "./bahasa";
import { Logo } from "./logo";
import { TombolTema } from "./tema";

/**
 * A page outside the app's menus (a buyer confirming an invoice, staff tools):
 * a short sky band with the logo, then the content centered.
 */
export async function HalamanPolos({
  judul,
  sub,
  lebar = false,
  children,
}: {
  judul?: Teks;
  sub?: Teks;
  /** Wide content, such as staff tables. */
  lebar?: boolean;
  children: ReactNode;
}) {
  const t = await teksServer();
  return (
    <div className="halaman-polos">
      <a className="lompat" href="#isi">
        {t("Lompat ke isi", "Skip to content")}
      </a>
      <header className="polos-atas langit">
        <div className="polos-baris">
          <Logo />
          <div className="polos-tombol">
            <TombolBahasa />
            <TombolTema />
          </div>
        </div>
        {judul ? (
          <div className="polos-judul">
            <h1>{t(judul)}</h1>
            {sub ? <p>{t(sub)}</p> : null}
          </div>
        ) : null}
      </header>
      <main id="isi" className={lebar ? "polos-isi lebar" : "polos-isi"}>
        {children}
      </main>
    </div>
  );
}
