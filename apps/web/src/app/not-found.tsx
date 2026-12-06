import Link from "next/link";
import { judulHalaman, teksServer } from "@/lib/bahasa-server";

export const generateMetadata = () =>
  judulHalaman("Halaman tidak ada", "Page not found");

/** The plane took a wrong turn (design Halaman-404). */
export default async function NotFound() {
  const t = await teksServer();
  return (
    <main id="isi" className="langit halaman-404">
      <img
        className="awan"
        src="/d/awan-1.svg"
        alt=""
        style={{ width: 420, left: -160, top: 90 }}
      />
      <img
        className="awan pelan"
        src="/d/awan-pink.svg"
        alt=""
        style={{ width: 620, left: -120, bottom: -200 }}
      />
      <div
        className="pesawat"
        aria-hidden="true"
        style={{ left: 90, top: 200, width: 240, animationDuration: "5s" }}
      >
        <img
          src="/d/pesawat.svg"
          alt=""
          style={{ width: "100%", transform: "rotate(18deg)" }}
        />
      </div>
      <div className="halaman-404-isi">
        <p className="n angka-404" aria-hidden="true">
          404
        </p>
        <h1 className="j">
          {t("Pesawatnya nyasar.", "The plane took a wrong turn.")}
        </h1>
        <p className="halaman-404-sub">
          {t(
            "Halaman ini tidak ada. Mungkin tautannya sudah lama atau salah ketik.",
            "This page doesn't exist. The link may be old or mistyped.",
          )}
        </p>
        <Link className="btn btn-krem" href="/beranda">
          {t("Kembali ke Rak", "Back to Home")}
        </Link>
      </div>
    </main>
  );
}
