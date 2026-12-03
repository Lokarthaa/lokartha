"use client";

import { type ReactNode, useEffect, useRef, useState } from "react";
import { formatRupiah } from "@/lib/loan";

export type SekatStatus = "paid" | "late" | "next" | "due";

const STATUS_TEXT: Record<SekatStatus, string> = {
  paid: "Lunas",
  late: "Telat",
  next: "Berikutnya",
  due: "Belum dibayar",
};

/** Status is never color alone: each has its own icon and a word. */
function Ikon({ status }: { status: SekatStatus }) {
  const common = {
    className: "sekat-ikon",
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 2.5,
    strokeLinecap: "round",
    strokeLinejoin: "round",
  } as const;
  if (status === "paid") {
    return (
      <svg {...common} aria-hidden="true">
        <path d="M4 12.5l5 5L20 6.5" />
      </svg>
    );
  }
  if (status === "late") {
    return (
      <svg {...common} aria-hidden="true">
        <path d="M12 3l10 18H2z" />
        <path d="M12 10v5M12 18v.01" />
      </svg>
    );
  }
  if (status === "next") {
    return (
      <svg {...common} aria-hidden="true">
        <circle cx="12" cy="12" r="8" />
        <circle cx="12" cy="12" r="3" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg {...common} aria-hidden="true">
      <circle cx="12" cy="12" r="8" />
    </svg>
  );
}

/**
 * One installment. Closed it is one line (date, amount, status); open it also
 * shows the details. When its status changes while it is on screen (it turned
 * late, or a payment was confirmed) it plays that one motion (M5 or M4).
 */
export function Sekat({
  tanggal,
  jumlah,
  status,
  terbuka = false,
  urut,
  children,
}: {
  /** Already formatted, e.g. "Kamis, 11 Des". */
  tanggal: string;
  jumlah: number;
  status: SekatStatus;
  terbuka?: boolean;
  /** Position in the map; the first few drop in when the map opens. */
  urut?: number;
  children?: ReactNode;
}) {
  const before = useRef(status);
  const [baru, setBaru] = useState<"telat" | "lunas" | null>(null);
  useEffect(() => {
    if (before.current === status) return;
    if (status === "late") setBaru("telat");
    else if (status === "paid") setBaru("lunas");
    before.current = status;
  }, [status]);

  const animated = urut !== undefined && urut < 6;
  return (
    <li
      className="sekat"
      data-status={status}
      data-baru={baru ?? undefined}
      data-urut={animated ? "" : undefined}
      style={animated ? ({ "--urut": urut } as React.CSSProperties) : undefined}
    >
      <details open={terbuka}>
        <summary>
          <span className="sekat-tanggal">{tanggal}</span>
          <span className="sekat-jumlah">{formatRupiah(jumlah)}</span>
          <span className="sekat-status">
            <Ikon status={status} />
            {STATUS_TEXT[status]}
          </span>
        </summary>
        {children ? <div className="sekat-detail">{children}</div> : null}
      </details>
    </li>
  );
}

const CELLS = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"] as const;

/** How much of a request is in, as ten small sekat. */
export function SekatIsian({ persen }: { persen: number }) {
  const terisi = Math.floor(Math.min(100, Math.max(0, persen)) / 10);
  return (
    <ul className="isian" role="img" aria-label={`Terkumpul ${persen}%`}>
      {CELLS.map((cell, i) => (
        <li key={cell} data-terisi={i < terisi ? "" : undefined} />
      ))}
    </ul>
  );
}

/**
 * The days left to fill a request, as seven small circles: each day gone is
 * filled. `sisaHari` comes from the system's own end date.
 */
export function HitungMundur({ sisaHari }: { sisaHari: number }) {
  const sisa = Math.min(7, Math.max(0, Math.ceil(sisaHari)));
  return (
    <ul
      className="hitung-mundur"
      role="img"
      aria-label={sisa === 1 ? "Sisa 1 hari" : `Sisa ${sisa} hari`}
    >
      {CELLS.slice(0, 7).map((cell, i) => (
        <li key={cell} data-lewat={i < 7 - sisa ? "" : undefined} />
      ))}
    </ul>
  );
}

/**
 * A question as a sekat: one line closed, the answer when opened. Questions
 * that share `grup` open one at a time.
 */
export function SekatTanya({
  tanya,
  grup,
  children,
}: {
  tanya: string;
  grup: string;
  children: ReactNode;
}) {
  return (
    <li className="sekat sekat-tanya">
      <details name={grup}>
        <summary>
          <span className="sekat-tanggal">{tanya}</span>
        </summary>
        <div className="sekat-detail">{children}</div>
      </details>
    </li>
  );
}
