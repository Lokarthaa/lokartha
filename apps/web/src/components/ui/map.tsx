import type { ReactNode } from "react";

/** Color of a map: the loan scheme it stands for. */
export type Skema = "langit" | "daisy";

/** A cash-flow loan is a sky-blue map, financing of an invoice is a pink daisy one. */
export const skemaOf = (product: "cashflow" | "invoice"): Skema =>
  product === "invoice" ? "daisy" : "langit";

/** The plain name of each kind, for the hanging label on a map. */
export const JENIS: Record<Skema, string> = {
  langit: "Kebutuhan usaha",
  daisy: "Tagihan pembeli",
};

/**
 * `Map` in docs/DESIGN.md; named so it does not shadow the global. One loan as a map: a tab with the business or loan name, a body in the color
 * of the scheme, paper inside. `buka` plays the opening motion (M1) once, when
 * the map first appears.
 */
export function MapSekat({
  skema,
  nama,
  buka = false,
  rata = false,
  label = false,
  children,
}: {
  skema: Skema;
  nama: string;
  buka?: boolean;
  /** No padding on the paper, for a list of sekat that reaches the edges. */
  rata?: boolean;
  /** Show the hanging label with the kind of loan. */
  label?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="map" data-skema={skema} data-buka={buka ? "" : undefined}>
      <p className="map-tab">{nama}</p>
      {label ? <p className="map-label">{JENIS[skema]}</p> : null}
      <div className="map-body">
        <div className={rata ? "map-kertas rata" : "map-kertas"}>
          {children}
        </div>
      </div>
    </div>
  );
}
