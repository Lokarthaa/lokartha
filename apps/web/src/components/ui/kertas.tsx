import type { ReactNode } from "react";

/** A sheet of paper: slip, agreement summary, invoice, proof. */
export function Kertas({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={className ? `kertas ${className}` : "kertas"}>
      {children}
    </div>
  );
}
