/** The two languages of the site. Indonesian is the default. */
export type Bahasa = "id" | "en";

export const KUNCI_BAHASA = "lk-bahasa";

export const LOKAL: Record<Bahasa, string> = { id: "id-ID", en: "en-GB" };

export const bacaBahasa = (nilai: string | undefined | null): Bahasa =>
  nilai === "en" ? "en" : "id";

/** One piece of copy in both languages. */
export interface Teks<T = string> {
  id: T;
  en: T;
}

/** The copy for one language, for code outside React (helpers, server pages). */
export function pilih<T>(b: Bahasa, id: T, en: T): T {
  return b === "en" ? en : id;
}

/** `t(id, en)` or `t({ id, en })`, for one language, outside React. */
export interface Penerjemah {
  <T>(teks: Teks<T>): T;
  <T>(id: T, en: T): T;
}

export function penerjemah(b: Bahasa): Penerjemah {
  return (<T>(a: T | Teks<T>, en?: T): T =>
    en === undefined && a !== null && typeof a === "object" && "en" in a
      ? pilih(b, (a as Teks<T>).id, (a as Teks<T>).en)
      : pilih(b, a as T, en as T)) as Penerjemah;
}

let aktif: Bahasa = "id";

/**
 * The language in use, for messages made outside React (an API error caught
 * in a click handler). Set only in the browser, by the language provider;
 * the server always draws the default.
 */
export const bahasaAktif = (): Bahasa => aktif;

export function aturBahasaAktif(b: Bahasa): void {
  if (typeof window !== "undefined") aktif = b;
}
