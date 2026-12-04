"use client";

import { Logo } from "@/components/d/logo";

export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main id="isi" className="langit layar-penuh">
      <div className="layar-penuh-atas">
        <Logo />
      </div>
      <div className="layar-penuh-isi">
        <h1 className="j j2">Ada yang salah di sisi kami.</h1>
        <p className="layar-penuh-sub">
          Bukan salahmu. Coba lagi sebentar; datamu tetap aman.
        </p>
        <div className="layar-penuh-tombol">
          <button type="button" className="btn btn-krem" onClick={reset}>
            Muat ulang
          </button>
        </div>
      </div>
    </main>
  );
}
