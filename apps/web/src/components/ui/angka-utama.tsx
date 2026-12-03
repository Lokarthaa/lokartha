import type { ReactNode } from "react";

/** The one big number of a screen, with a plain sentence above it. */
export function AngkaUtama({
  label,
  angka,
  catatan,
}: {
  label: string;
  angka: string;
  catatan?: ReactNode;
}) {
  return (
    <div className="angka-utama">
      <p className="muted">{label}</p>
      <p className="angka">{angka}</p>
      {catatan ? <div className="angka-catatan">{catatan}</div> : null}
    </div>
  );
}
