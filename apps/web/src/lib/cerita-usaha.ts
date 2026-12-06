/**
 * The business story a borrower tells when applying. It travels in the single
 * `purpose` text of a request, one labelled line per answer, so lenders can read
 * it whole and older one-line purposes still show as they were.
 */

export const JENIS_USAHA = [
  "Warung makan",
  "Toko kelontong",
  "Jasa",
  "Produksi atau kerajinan",
  "Dagang online",
  "Lainnya",
] as const;

export const LAMA_USAHA = [
  "Kurang dari 1 tahun",
  "1 sampai 3 tahun",
  "Lebih dari 3 tahun",
] as const;

/** English names for the answers above, shown when the page is in English. The stored text stays Indonesian. */
const NAMA_EN: Record<string, string> = {
  "Warung makan": "Food stall",
  "Toko kelontong": "Grocery shop",
  Jasa: "Services",
  "Produksi atau kerajinan": "Making or crafts",
  "Dagang online": "Selling online",
  Lainnya: "Other",
  "Kurang dari 1 tahun": "Less than 1 year",
  "1 sampai 3 tahun": "1 to 3 years",
  "Lebih dari 3 tahun": "More than 3 years",
};

/** A business type or age as the reader's language names it. */
export const namaPilihan = (nilai: string, bahasa: "id" | "en"): string =>
  bahasa === "en" ? (NAMA_EN[nilai] ?? nilai) : nilai;

export interface CeritaUsaha {
  jenis: string;
  lama: string;
  tentang: string;
  rencana: string;
}

const LABEL = {
  jenis: "Jenis usaha",
  lama: "Lama usaha",
  tentang: "Tentang usaha",
  rencana: "Rencana pakai dana",
} as const;

/** One line per answer; line breaks inside an answer become spaces. */
export function buatCerita(cerita: CeritaUsaha): string {
  const satu = (value: string) => value.replace(/\s+/g, " ").trim();
  return (Object.keys(LABEL) as (keyof CeritaUsaha)[])
    .map((key) => `${LABEL[key]}: ${satu(cerita[key])}`)
    .join("\n");
}

export interface CeritaTerbaca {
  jenis?: string;
  lama?: string;
  tentang?: string;
  rencana?: string;
  /** What to show on one line: the plan, or the whole old-style purpose. */
  ringkas: string;
}

/** Reads a purpose text back; anything not written by `buatCerita` is the plan itself. */
export function bacaCerita(purpose: string): CeritaTerbaca {
  const out: CeritaTerbaca = { ringkas: purpose };
  for (const line of purpose.split("\n")) {
    for (const key of Object.keys(LABEL) as (keyof CeritaUsaha)[]) {
      const awal = `${LABEL[key]}: `;
      if (line.startsWith(awal)) out[key] = line.slice(awal.length);
    }
  }
  if (out.rencana) out.ringkas = out.rencana;
  return out;
}
