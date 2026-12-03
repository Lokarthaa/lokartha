import type { ReactNode } from "react";

/** A sheet of paper: slip, agreement summary, invoice, proof. */
export function Kertas({
  className,
  catatan = false,
  children,
}: {
  className?: string;
  /** A note card with a folded corner, for an offer summary. */
  catatan?: boolean;
  children: ReactNode;
}) {
  const names = ["kertas", catatan ? "catatan" : "", className ?? ""]
    .filter(Boolean)
    .join(" ");
  return <div className={names}>{children}</div>;
}
