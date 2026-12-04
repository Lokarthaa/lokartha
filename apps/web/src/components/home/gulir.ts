/**
 * Smooth scrolling for the landing page: an eased glide to a section that
 * stops the moment the visitor scrolls themselves. Jumps straight there when
 * motion is turned down.
 */

export function gerakDikurangi(): boolean {
  return (
    typeof window !== "undefined" &&
    (window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
      document.documentElement.dataset.gerak === "kurang")
  );
}

const lembut = (t: number): number =>
  t < 0.5 ? 8 * t ** 4 : 1 - (-2 * t + 2) ** 4 / 2;

let batalkan: (() => void) | null = null;

/** Glides to the element with this id and gives it focus for keyboard users. */
export function gulirKe(id: string): void {
  const sasaran = document.getElementById(id);
  if (!sasaran) return;
  batalkan?.();

  const jeda =
    Number.parseFloat(getComputedStyle(sasaran).scrollMarginTop) || 0;
  const akhir =
    id === "atas"
      ? 0
      : Math.max(
          0,
          Math.min(
            sasaran.getBoundingClientRect().top + window.scrollY - jeda,
            document.documentElement.scrollHeight - window.innerHeight,
          ),
        );
  const awal = window.scrollY;
  const jarak = akhir - awal;

  const selesai = () => {
    history.replaceState(null, "", id === "atas" ? " " : `#${id}`);
    if (!sasaran.hasAttribute("tabindex"))
      sasaran.setAttribute("tabindex", "-1");
    sasaran.focus({ preventScroll: true });
  };

  if (gerakDikurangi() || Math.abs(jarak) < 2) {
    window.scrollTo(0, akhir);
    selesai();
    return;
  }

  const lama = Math.min(1100, Math.max(520, Math.abs(jarak) * 0.45));
  const mulai = performance.now();
  let bingkai = 0;
  const henti = () => {
    cancelAnimationFrame(bingkai);
    window.removeEventListener("wheel", henti);
    window.removeEventListener("touchstart", henti);
    window.removeEventListener("keydown", henti);
    batalkan = null;
  };
  const langkah = (kini: number) => {
    const p = Math.min(1, (kini - mulai) / lama);
    window.scrollTo(0, awal + jarak * lembut(p));
    if (p < 1) bingkai = requestAnimationFrame(langkah);
    else {
      henti();
      selesai();
    }
  };
  window.addEventListener("wheel", henti, { passive: true });
  window.addEventListener("touchstart", henti, { passive: true });
  window.addEventListener("keydown", henti);
  batalkan = henti;
  bingkai = requestAnimationFrame(langkah);
}
