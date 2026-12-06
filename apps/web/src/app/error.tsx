"use client";

import { useT } from "@/components/d/bahasa";
import { Logo } from "@/components/d/logo";

export default function ErrorPage({ reset }: { reset: () => void }) {
  const t = useT();
  return (
    <main id="isi" className="langit layar-penuh">
      <div className="layar-penuh-atas">
        <Logo />
      </div>
      <div className="layar-penuh-isi">
        <h1 className="j j2">
          {t(
            "Ada yang salah di sisi kami.",
            "Something went wrong on our side.",
          )}
        </h1>
        <p className="layar-penuh-sub">
          {t(
            "Bukan salahmu. Coba lagi sebentar; datamu tetap aman.",
            "It's not your fault. Try again in a moment; your data is safe.",
          )}
        </p>
        <div className="layar-penuh-tombol">
          <button type="button" className="btn btn-krem" onClick={reset}>
            {t("Muat ulang", "Reload")}
          </button>
        </div>
      </div>
    </main>
  );
}
