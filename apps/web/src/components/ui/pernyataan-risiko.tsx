import type { ReactNode } from "react";

/** Framed, one plain sentence, right above the button that commits money. */
export function PernyataanRisiko({ children }: { children?: ReactNode }) {
  return (
    <aside className="risiko" aria-label="Risiko">
      <p>
        {children ??
          "Tidak ada jaminan dan tidak ada dana cadangan untuk menutup rugi. Kalau peminjam telat atau tidak membayar, uangmu bisa kembali sebagian atau tidak sama sekali."}
      </p>
    </aside>
  );
}
