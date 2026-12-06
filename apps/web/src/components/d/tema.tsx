"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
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

type DokumenTransisi = Document & {
  startViewTransition?: (ubah: () => void) => { ready: Promise<void> };
};

/**
 * Switches the theme with a circle of the new colors growing from where the
 * visitor clicked (View Transitions), or a short cross-fade of colors where
 * that is not supported. Instant when motion is turned down.
 */
function gantiDenganTransisi(
  terapkan: () => void,
  asal?: { clientX: number; clientY: number },
) {
  const root = document.documentElement;
  const tenang =
    window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
    root.dataset.gerak === "kurang";
  if (tenang) {
    terapkan();
    return;
  }
  const dok = document as DokumenTransisi;
  if (!dok.startViewTransition) {
    root.classList.add("tema-pindah");
    terapkan();
    window.setTimeout(() => root.classList.remove("tema-pindah"), 600);
    return;
  }
  const adaTitik = asal && (asal.clientX !== 0 || asal.clientY !== 0);
  const x = adaTitik ? asal.clientX : window.innerWidth / 2;
  const y = adaTitik ? asal.clientY : window.innerHeight / 2;
  const jari = Math.hypot(
    Math.max(x, window.innerWidth - x),
    Math.max(y, window.innerHeight - y),
  );
  const transisi = dok.startViewTransition(terapkan);
  transisi.ready
    .then(() => {
      root.animate(
        {
          clipPath: [
            `circle(0px at ${x}px ${y}px)`,
            `circle(${jari}px at ${x}px ${y}px)`,
          ],
        },
        {
          duration: 700,
          easing: "cubic-bezier(0.4, 0, 0.2, 1)",
          pseudoElement: "::view-transition-new(root)",
        },
      );
    })
    .catch(() => {
      // The switch already happened; only the animation was skipped.
    });
}

/** Light or dark, kept in sync across every toggle on the page. */
export function useTema(): [
  Tema,
  (asal?: { clientX: number; clientY: number }) => void,
] {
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

  const ganti = useCallback((asal?: { clientX: number; clientY: number }) => {
    const terapkan = () => {
      const baru: Tema = bacaTema() === "gelap" ? "terang" : "gelap";
      document.documentElement.dataset.tema = baru;
      try {
        localStorage.setItem(KUNCI_TEMA, baru);
      } catch {
        // Private mode: the choice lasts for this page only.
      }
      window.dispatchEvent(new Event("lokartha-tema"));
    };
    gantiDenganTransisi(terapkan, asal);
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
  const t = useT();
  const [tema, ganti] = useTema();
  return (
    <button
      type="button"
      className={className}
      onClick={ganti}
      aria-label={t(
        "Ganti mode terang atau gelap",
        "Switch light or dark mode",
      )}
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
