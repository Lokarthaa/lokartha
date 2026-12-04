import Link from "next/link";
import { Logo } from "@/components/d/logo";
import { TombolTema } from "@/components/d/tema";

export const metadata = { title: "Halaman tidak ada · Lokartha" };

/** The plane took a wrong turn (design Halaman-404). */
export default function NotFound() {
  return (
    <main id="isi" className="langit layar-penuh">
      <img
        className="awan"
        src="/d/awan-1.svg"
        alt=""
        style={{ width: 320, left: -110, top: 120 }}
      />
      <img
        className="awan pelan"
        src="/d/awan-pink.svg"
        alt=""
        style={{ width: 260, right: -80, bottom: 140, opacity: 0.95 }}
      />
      <div className="layar-penuh-atas">
        <Logo />
        <TombolTema />
      </div>
      <div className="layar-penuh-isi">
        <div className="pesawat-nyasar melayang" aria-hidden="true">
          <img src="/d/pesawat.svg" alt="" />
        </div>
        <p className="angka-404 j" aria-hidden="true">
          404
        </p>
        <h1 className="j j2">Pesawatnya nyasar.</h1>
        <p className="layar-penuh-sub">
          Halaman ini tidak ada. Mungkin tautannya sudah lama atau salah ketik.
        </p>
        <div className="layar-penuh-tombol">
          <Link className="btn btn-krem" href="/">
            Kembali ke beranda
            <span className="panah" aria-hidden="true">
              <svg className="ik" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M7 17L17 7M8 7h9v9" />
              </svg>
            </span>
          </Link>
          <Link className="btn btn-kaca" href="/bantuan">
            Buka Bantuan
          </Link>
        </div>
      </div>
    </main>
  );
}
