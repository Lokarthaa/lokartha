import type { ReactNode } from "react";
import type { Skema } from "./map";
import { SekatIsian } from "./sekat";

/**
 * One request in the lender's list: a tab in the color of the scheme, the
 * business, the amount, how much is filled as sekat, and a button to look.
 */
export function BarisPengajuan({
  skema,
  nama,
  nominal,
  persen,
  dipilih = false,
  keterangan,
  children,
}: {
  skema: Skema;
  nama: string;
  /** Already formatted. */
  nominal: string;
  persen: number;
  dipilih?: boolean;
  keterangan?: ReactNode;
  /** The "Lihat" button. */
  children: ReactNode;
}) {
  return (
    <li
      className="baris"
      data-skema={skema}
      data-dipilih={dipilih ? "" : undefined}
    >
      <span className="baris-tab" aria-hidden="true" />
      <div className="baris-isi">
        <span className="baris-nama">{nama}</span>
        <p className="baris-nominal">{nominal}</p>
        {keterangan ? <span className="muted small">{keterangan}</span> : null}
        <SekatIsian persen={persen} />
        {children}
      </div>
    </li>
  );
}
