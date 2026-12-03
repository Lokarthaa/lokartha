"use client";

import { useEffect, useState } from "react";

/**
 * Picnic decoration (docs/DESIGN.md 16.3). Hand-drawn simple SVG, 2px ink line,
 * flat fill from the palette. It carries no data, never changes with data, and
 * is always hidden from screen readers. Allowed only in the zones of 16.1.
 */
export type DekorNama =
  | "daisy"
  | "bunting"
  | "tenda"
  | "keranjang"
  | "limun"
  | "semangka"
  | "matahari"
  | "awan"
  | "kupu"
  | "payung"
  | "topi";

/** Width : height of each drawing, from its viewBox. */
const UKURAN: Record<DekorNama, [number, number]> = {
  daisy: [48, 48],
  bunting: [360, 40],
  tenda: [240, 56],
  keranjang: [64, 56],
  limun: [48, 64],
  semangka: [64, 40],
  matahari: [56, 56],
  awan: [80, 40],
  kupu: [48, 40],
  payung: [64, 64],
  topi: [64, 40],
};

/** `size` is the width in px; the height follows the drawing. */
export function Dekor({
  name,
  size,
  className,
}: {
  name: DekorNama;
  size?: number;
  className?: string;
}) {
  const [w, h] = UKURAN[name];
  const width = size ?? w;
  return (
    <svg
      className={
        className ? `dekor dekor-${name} ${className}` : `dekor dekor-${name}`
      }
      width={width}
      height={Math.round((width * h) / w)}
      viewBox={`0 0 ${w} ${h}`}
      aria-hidden="true"
      focusable="false"
    >
      <use href={`#dekor-${name}`} />
    </svg>
  );
}

let buntingPlayed = false;

/**
 * The bunting lowers from the top once (300ms) when the first page is opened,
 * and is not repeated when moving between pages (docs/DESIGN.md 16.6).
 */
export function Bunting() {
  const [turun] = useState(() => !buntingPlayed);
  useEffect(() => {
    buntingPlayed = true;
  }, []);
  return (
    <div className={turun ? "bunting turun" : "bunting"} aria-hidden="true">
      <Dekor name="bunting" size={360} />
    </div>
  );
}

/** A line with one daisy in the middle, between sections (docs/DESIGN.md 16.4). */
export function PembatasBunga() {
  return (
    <div className="pembatas-bunga" aria-hidden="true">
      <span />
      <Dekor name="daisy" size={32} />
      <span />
    </div>
  );
}

const petals = [0, 45, 90, 135, 180, 225, 270, 315] as const;
const flags = [0, 1, 2, 3, 4, 5, 6, 7, 8] as const;
const flagFill = ["var(--daisy)", "var(--rumput)", "var(--kertas)"] as const;
const stripes = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] as const;

/** The drawings, defined once and used by name. Rendered once in the layout. */
export function DekorSprite() {
  const ink = {
    stroke: "var(--tinta)",
    strokeWidth: 2,
    strokeLinecap: "round",
    strokeLinejoin: "round",
  } as const;
  return (
    <svg
      width="0"
      height="0"
      style={{ position: "absolute" }}
      aria-hidden="true"
      focusable="false"
    >
      <title>Hiasan</title>
      <symbol id="dekor-daisy" viewBox="0 0 48 48">
        <g fill="var(--kertas)" {...ink}>
          {petals.map((angle) => (
            <ellipse
              key={angle}
              cx="24"
              cy="11"
              rx="5.5"
              ry="9"
              transform={`rotate(${angle} 24 24)`}
            />
          ))}
        </g>
        <circle cx="24" cy="24" r="6.5" fill="var(--mentari)" {...ink} />
      </symbol>

      <symbol id="dekor-bunting" viewBox="0 0 360 40">
        <path d="M1 5H359" fill="none" {...ink} />
        {flags.map((i) => (
          <path
            key={i}
            d={`M${6 + i * 40} 5L${34 + i * 40} 5L${20 + i * 40} 34Z`}
            fill={flagFill[i % 3]}
            {...ink}
          />
        ))}
      </symbol>

      <symbol id="dekor-tenda" viewBox="0 0 240 56">
        {stripes.map((i) => (
          <path
            key={i}
            d={`M${2 + i * 19.8} 4H${21.8 + i * 19.8}V38A9.9 9.9 0 0 1 ${2 + i * 19.8} 38Z`}
            fill={i % 2 === 0 ? "var(--kertas)" : "var(--daisy)"}
            {...ink}
          />
        ))}
      </symbol>

      <symbol id="dekor-keranjang" viewBox="0 0 64 56">
        <path d="M16 24C16 4 48 4 48 24" fill="none" {...ink} />
        <path d="M8 24H56L50 52H14Z" fill="var(--rumput)" {...ink} />
        <path d="M11 34H53M13 43H51M24 24V52M40 24V52" fill="none" {...ink} />
        <path d="M8 24L3 14L24 17Z" fill="var(--kertas)" {...ink} />
        <path d="M56 24L61 14L40 17Z" fill="var(--kertas)" {...ink} />
      </symbol>

      <symbol id="dekor-limun" viewBox="0 0 48 64">
        <path d="M26 33L33 3" fill="none" {...ink} />
        <path d="M8 14H40L36 60H12Z" fill="var(--kertas)" {...ink} />
        <path d="M9.6 28H38.4L35.4 58H12.6Z" fill="var(--rumput)" {...ink} />
        <circle cx="38" cy="14" r="8" fill="var(--mentari)" {...ink} />
        <path d="M38 8V20M32 14H44" fill="none" {...ink} />
      </symbol>

      <symbol id="dekor-semangka" viewBox="0 0 64 40">
        <path d="M3 6H61A29 29 0 0 1 3 6Z" fill="var(--rumput)" {...ink} />
        <path d="M8 6H56A24 24 0 0 1 8 6Z" fill="var(--daisy)" {...ink} />
        <g fill="var(--tinta)">
          <ellipse cx="22" cy="14" rx="1.8" ry="2.6" />
          <ellipse cx="32" cy="19" rx="1.8" ry="2.6" />
          <ellipse cx="42" cy="14" rx="1.8" ry="2.6" />
        </g>
      </symbol>

      <symbol id="dekor-matahari" viewBox="0 0 56 56">
        <path
          d="M28 3V10M28 46V53M3 28H10M46 28H53M10.3 10.3L15.3 15.3M40.7 40.7L45.7 45.7M10.3 45.7L15.3 40.7M40.7 15.3L45.7 10.3"
          fill="none"
          {...ink}
        />
        <circle cx="28" cy="28" r="12" fill="var(--mentari)" {...ink} />
      </symbol>

      <symbol id="dekor-awan" viewBox="0 0 80 40">
        <path
          d="M18 34A12 12 0 0 1 18 12A14 14 0 0 1 44 8A12 12 0 0 1 64 14A10 10 0 0 1 62 34Z"
          fill="var(--kertas)"
          {...ink}
        />
      </symbol>

      <symbol id="dekor-kupu" viewBox="0 0 48 40">
        <path
          d="M24 20C18 4 4 4 5 14C6 20 14 22 24 20Z"
          fill="var(--daisy)"
          {...ink}
        />
        <path
          d="M24 20C30 4 44 4 43 14C42 20 34 22 24 20Z"
          fill="var(--daisy)"
          {...ink}
        />
        <path
          d="M24 22C16 22 8 30 12 36C16 40 22 32 24 22Z"
          fill="var(--langit)"
          {...ink}
        />
        <path
          d="M24 22C32 22 40 30 36 36C32 40 26 32 24 22Z"
          fill="var(--langit)"
          {...ink}
        />
        <path d="M24 12V30M24 12L19 6M24 12L29 6" fill="none" {...ink} />
      </symbol>

      <symbol id="dekor-payung" viewBox="0 0 64 64">
        <path d="M33 30L24 61" fill="none" {...ink} />
        <path
          d="M5 31A27 27 0 0 1 59 31Q52 25 46 31Q39 25 32 31Q25 25 18 31Q11 25 5 31Z"
          fill="var(--daisy)"
          {...ink}
        />
        <path d="M32 4V30M18 11L20 30M46 11L44 30" fill="none" {...ink} />
        <path d="M26 7L32 4L38 7L36 30H28Z" fill="var(--kertas)" {...ink} />
      </symbol>

      <symbol id="dekor-topi" viewBox="0 0 64 40">
        <ellipse cx="32" cy="28" rx="29" ry="9" fill="var(--kertas)" {...ink} />
        <path d="M16 26C16 6 48 6 48 26Z" fill="var(--kertas)" {...ink} />
        <path
          d="M16.5 22C24 25 40 25 47.5 22L48 27C40 30 24 30 16 27Z"
          fill="var(--langit)"
          {...ink}
        />
      </symbol>
    </svg>
  );
}
