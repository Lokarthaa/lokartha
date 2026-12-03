import type { ReactNode } from "react";

/** Color of a map: the loan scheme it stands for. */
export type Skema = "kunyit" | "teal";

/** A cash-flow loan is a yellow map, financing of an invoice is a teal one. */
export const skemaOf = (product: "cashflow" | "invoice"): Skema =>
  product === "invoice" ? "teal" : "kunyit";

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
  children,
}: {
  skema: Skema;
  nama: string;
  buka?: boolean;
  /** No padding on the paper, for a list of sekat that reaches the edges. */
  rata?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="map" data-skema={skema} data-buka={buka ? "" : undefined}>
      <p className="map-tab">{nama}</p>
      <div className="map-body">
        <div className={rata ? "map-kertas rata" : "map-kertas"}>
          {children}
        </div>
      </div>
    </div>
  );
}
