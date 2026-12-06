"use client";

import { useRouter } from "next/navigation";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";
import {
  aturBahasaAktif,
  type Bahasa,
  KUNCI_BAHASA,
  type Teks,
} from "@/lib/bahasa";

interface NilaiBahasa {
  bahasa: Bahasa;
  ganti: (baru: Bahasa) => void;
}

const BahasaCtx = createContext<NilaiBahasa>({
  bahasa: "id",
  ganti: () => {},
});

/**
 * Holds the language picked with the ID/EN button. The server reads the same
 * cookie, so the first paint is already in the right language.
 */
export function BahasaProvider({
  awal,
  children,
}: {
  awal: Bahasa;
  children: ReactNode;
}) {
  const [bahasa, setBahasa] = useState<Bahasa>(awal);
  aturBahasaAktif(bahasa);
  const router = useRouter();
  const ganti = useCallback(
    (baru: Bahasa) => {
      aturBahasaAktif(baru);
      setBahasa(baru);
      // biome-ignore lint/suspicious/noDocumentCookie: one small preference cookie, read by the server too.
      document.cookie = `${KUNCI_BAHASA}=${baru}; path=/; max-age=31536000; samesite=lax`;
      document.documentElement.lang = baru;
      // Pages drawn on the server (the landing page) pick the cookie up again.
      router.refresh();
    },
    [router],
  );
  const nilai = useMemo(() => ({ bahasa, ganti }), [bahasa, ganti]);
  return <BahasaCtx.Provider value={nilai}>{children}</BahasaCtx.Provider>;
}

export const useBahasa = (): NilaiBahasa => useContext(BahasaCtx);

/** A fixed language with no switching, for previews and tests. */
export function BahasaTetap({
  bahasa,
  children,
}: {
  bahasa: Bahasa;
  children: ReactNode;
}) {
  aturBahasaAktif(bahasa);
  const nilai = useMemo(() => ({ bahasa, ganti: () => {} }), [bahasa]);
  return <BahasaCtx.Provider value={nilai}>{children}</BahasaCtx.Provider>;
}

/** The function useT() returns, for helpers that take it as an argument. */
export type Terjemah = T;

type T = {
  <V>(id: V, en: V): V;
  <V>(teks: Teks<V>): V;
};

/** `t("Bayar", "Pay")` or `t({ id, en })`: the copy for the language in use. */
export function useT(): T {
  const { bahasa } = useBahasa();
  return useCallback(
    (<V,>(a: V | Teks<V>, b?: V): V => {
      if (b === undefined && a !== null && typeof a === "object" && "en" in a)
        return bahasa === "en" ? (a as Teks<V>).en : (a as Teks<V>).id;
      return bahasa === "en" ? (b as V) : (a as V);
    }) as T,
    [bahasa],
  );
}

/** The ID / EN switch next to the theme button. */
/** Round flags drawn inline: emoji flags show as letters on Windows. */
function Bendera({ bahasa }: { bahasa: Bahasa }) {
  if (bahasa === "id") {
    return (
      <svg className="bendera" viewBox="0 0 30 30" aria-hidden="true">
        <rect width="30" height="15" fill="#e70011" />
        <rect y="15" width="30" height="15" fill="#fff" />
      </svg>
    );
  }
  return (
    <svg className="bendera" viewBox="15 0 30 30" aria-hidden="true">
      <clipPath id="bendera-uk">
        <path d="M30,15 h30 v15 z v15 h-30 z h-30 v-15 z v-15 h30 z" />
      </clipPath>
      <path d="M0,0 v30 h60 v-30 z" fill="#012169" />
      <path d="M0,0 L60,30 M60,0 L0,30" stroke="#fff" strokeWidth="6" />
      <path
        d="M0,0 L60,30 M60,0 L0,30"
        clipPath="url(#bendera-uk)"
        stroke="#c8102e"
        strokeWidth="4"
      />
      <path d="M30,0 v30 M0,15 h60" stroke="#fff" strokeWidth="10" />
      <path d="M30,0 v30 M0,15 h60" stroke="#c8102e" strokeWidth="6" />
    </svg>
  );
}

/** Shows the language in use, as a flag and its code; a tap switches. */
export function TombolBahasa({ className = "bk bhs" }: { className?: string }) {
  const { bahasa, ganti } = useBahasa();
  const lain: Bahasa = bahasa === "en" ? "id" : "en";
  return (
    <button
      type="button"
      className={className}
      onClick={() => ganti(lain)}
      aria-label={
        bahasa === "en"
          ? "Language: English. Switch to Bahasa Indonesia"
          : "Bahasa: Indonesia. Switch to English"
      }
    >
      <Bendera bahasa={bahasa} />
      <span aria-hidden="true">{bahasa === "en" ? "EN" : "ID"}</span>
    </button>
  );
}
