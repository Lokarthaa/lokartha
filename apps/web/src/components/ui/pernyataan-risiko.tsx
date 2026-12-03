import type { ReactNode } from "react";

/** Framed, one plain sentence, right above the button that commits money. */
export function PernyataanRisiko({ children }: { children?: ReactNode }) {
  return (
    <aside className="risiko" aria-label="Risiko">
      <p>
        {children ??
          "Uangmu bisa berkurang. Tidak ada agunan dan belum ada dana cadangan. Kalau peminjam gagal membayar, kerugian dibagi sesuai porsi."}
      </p>
    </aside>
  );
}
