import type { ReactNode } from "react";
import { Logo } from "./logo";
import { TombolTema } from "./tema";

/**
 * A page outside the app's menus (a buyer confirming an invoice, staff tools):
 * a short sky band with the logo, then the content centered.
 */
export function HalamanPolos({
  judul,
  sub,
  lebar = false,
  children,
}: {
  judul?: ReactNode;
  sub?: ReactNode;
  /** Wide content, such as staff tables. */
  lebar?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="halaman-polos">
      <a className="lompat" href="#isi">
        Lompat ke isi
      </a>
      <header className="polos-atas langit">
        <div className="polos-baris">
          <Logo />
          <TombolTema />
        </div>
        {judul ? (
          <div className="polos-judul">
            <h1>{judul}</h1>
            {sub ? <p>{sub}</p> : null}
          </div>
        ) : null}
      </header>
      <main id="isi" className={lebar ? "polos-isi lebar" : "polos-isi"}>
        {children}
      </main>
    </div>
  );
}
