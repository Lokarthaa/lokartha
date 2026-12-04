"use client";

import { useCallback, useEffect, useState } from "react";
import { Ikon } from "./ikon";

export type Tema = "terang" | "gelap";

const KUNCI_TEMA = "lokartha-tema";
const KUNCI_GERAK = "lokartha-gerak";

/**
 * Runs before the first paint (layout.tsx), so a dark-mode visitor never sees
 * a white flash: a saved choice wins, otherwise the system setting.
 */
export const SKRIP_TEMA = `try{var d=document.documentElement,t=localStorage.getItem("${KUNCI_TEMA}");if(t!=="terang"&&t!=="gelap")t=matchMedia("(prefers-color-scheme: dark)").matches?"gelap":"terang";d.dataset.tema=t;if(localStorage.getItem("${KUNCI_GERAK}")==="kurang")d.dataset.gerak="kurang"}catch(e){}`;

const bacaTema = (): Tema =>
  typeof document !== "undefined" &&
  document.documentElement.dataset.tema === "gelap"
    ? "gelap"
    : "terang";

/** Light or dark, kept in sync across every toggle on the page. */
export function useTema(): [Tema, () => void] {
  const [tema, setTema] = useState<Tema>("terang");

  useEffect(() => {
    setTema(bacaTema());
    const ikuti = () => setTema(bacaTema());
    window.addEventListener("lokartha-tema", ikuti);
    // Follow the system while the visitor has not chosen.
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const sistem = (event: MediaQueryListEvent) => {
      if (localStorage.getItem(KUNCI_TEMA)) return;
      document.documentElement.dataset.tema = event.matches
        ? "gelap"
        : "terang";
      ikuti();
    };
    media.addEventListener("change", sistem);
    return () => {
      window.removeEventListener("lokartha-tema", ikuti);
      media.removeEventListener("change", sistem);
    };
  }, []);

  const ganti = useCallback(() => {
    const baru: Tema = bacaTema() === "gelap" ? "terang" : "gelap";
    document.documentElement.dataset.tema = baru;
    try {
      localStorage.setItem(KUNCI_TEMA, baru);
    } catch {
      // Private mode: the choice lasts for this page only.
    }
    window.dispatchEvent(new Event("lokartha-tema"));
  }, []);

  return [tema, ganti];
}

/** "Fewer movements and decorations": clouds and floating cards stand still. */
export function useGerakKurang(): [boolean, () => void] {
  const [kurang, setKurang] = useState(false);
  useEffect(() => {
    setKurang(document.documentElement.dataset.gerak === "kurang");
  }, []);
  const ganti = useCallback(() => {
    const root = document.documentElement;
    const baru = root.dataset.gerak !== "kurang";
    if (baru) root.dataset.gerak = "kurang";
    else delete root.dataset.gerak;
    try {
      if (baru) localStorage.setItem(KUNCI_GERAK, "kurang");
      else localStorage.removeItem(KUNCI_GERAK);
    } catch {
      // Private mode: the choice lasts for this page only.
    }
    setKurang(baru);
  }, []);
  return [kurang, ganti];
}

/** The round glass button in sky headers: moon in light mode, sun in dark. */
export function TombolTema({ className = "bk tm" }: { className?: string }) {
  const [tema, ganti] = useTema();
  return (
    <button
      type="button"
      className={className}
      onClick={ganti}
      aria-label="Ganti mode terang atau gelap"
      aria-pressed={tema === "gelap"}
    >
      <Ikon nama={tema === "gelap" ? "matahari" : "bulan"} />
    </button>
  );
}

/** An on/off switch in the design's style, with a real switch role. */
export function Sakelar({
  nyala,
  onGanti,
  label,
  disabled,
}: {
  nyala: boolean;
  onGanti: () => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={nyala}
      aria-label={label}
      className="tog"
      disabled={disabled}
      onClick={onGanti}
    />
  );
}
