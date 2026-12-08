import type { Teks } from "./bahasa";
import type { DirectOverview } from "./direct";
import { formatRupiah } from "./loan";

/** News worth telling the borrower the moment it happens. */
export interface KabarKilat {
  id: string;
  judul: Teks;
  isi: Teks;
  /** The page it is about. */
  ke: string;
}

const NAMA_ACARA = "lokartha:kabar";

/**
 * What changed for the borrower between two reads of their loans: a score
 * that came out, money a lender put in, a loan paid out. Nothing is told on
 * the first read, when there is nothing to compare with.
 */
export function kabarBaru(
  lama: DirectOverview | null,
  baru: DirectOverview,
): KabarKilat[] {
  if (!lama) return [];
  const kabar: KabarKilat[] = [];
  for (const loan of baru.borrowing) {
    const dulu = lama.borrowing.find((row) => row.id === loan.id);
    if (!dulu) continue;
    if (dulu.status === "verifying" && loan.status === "offered") {
      kabar.push({
        id: `${loan.id}-dinilai`,
        judul: {
          id: "Hasil penilaianmu sudah keluar",
          en: "Your check is done",
        },
        isi: {
          id: `Kamu bisa pinjam sampai ${formatRupiah(loan.amount)}. Lihat penawarannya.`,
          en: `You can borrow up to ${formatRupiah(loan.amount)}. See the offer.`,
        },
        ke: "/pengajuan",
      });
    }
    if (dulu.status === "verifying" && loan.status === "rejected") {
      kabar.push({
        id: `${loan.id}-ditolak`,
        judul: {
          id: "Hasil penilaianmu sudah keluar",
          en: "Your check is done",
        },
        isi: {
          id: "Pengajuan ini belum bisa disetujui. Lihat alasannya.",
          en: "This request can't be approved yet. See why.",
        },
        ke: "/pengajuan",
      });
    }
    if (
      (loan.status === "open" || loan.status === "active") &&
      loan.funded > dulu.funded
    ) {
      kabar.push({
        id: `${loan.id}-dana-${loan.funded}`,
        judul: {
          id: "Ada pendana yang memberi dana",
          en: "A lender put money in",
        },
        isi: {
          id: `${formatRupiah(loan.funded - dulu.funded)} masuk. Terkumpul ${formatRupiah(loan.funded)} dari ${formatRupiah(loan.amount)}.`,
          en: `${formatRupiah(loan.funded - dulu.funded)} came in. ${formatRupiah(loan.funded)} of ${formatRupiah(loan.amount)} raised.`,
        },
        ke: "/pengajuan",
      });
    }
    if (dulu.status === "open" && loan.status === "active") {
      kabar.push({
        id: `${loan.id}-cair`,
        judul: { id: "Dana sudah cair", en: "Money paid out" },
        isi: {
          id: `${formatRupiah(loan.amount)} masuk ke saldomu.`,
          en: `${formatRupiah(loan.amount)} went into your balance.`,
        },
        ke: "/beranda",
      });
    }
  }
  return kabar;
}

/** Tells the open pages, and the browser when the tab is in the background. */
export function umumkan(kabar: KabarKilat[], bahasa: "id" | "en"): void {
  if (kabar.length === 0 || typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(NAMA_ACARA, { detail: kabar }));
  if (
    document.hidden &&
    "Notification" in window &&
    Notification.permission === "granted"
  ) {
    for (const item of kabar) {
      const n = new Notification(item.judul[bahasa], {
        body: item.isi[bahasa],
        tag: item.id,
      });
      n.onclick = () => {
        window.focus();
        window.location.assign(item.ke);
      };
    }
  }
}

/** Listens for news told by `umumkan`. */
export function dengarKabar(
  handler: (kabar: KabarKilat[]) => void,
): () => void {
  const listener = (event: Event) =>
    handler((event as CustomEvent<KabarKilat[]>).detail);
  window.addEventListener(NAMA_ACARA, listener);
  return () => window.removeEventListener(NAMA_ACARA, listener);
}

/** Asks once whether the browser may tell the borrower when the tab is hidden. */
export async function mintaIzinKabar(): Promise<boolean> {
  if (typeof window === "undefined" || !("Notification" in window)) {
    return false;
  }
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  return (await Notification.requestPermission()) === "granted";
}
