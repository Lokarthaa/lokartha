"use client";

import { useState } from "react";
import type { ConsentKind } from "@/lib/borrower";
import { StepFrame } from "./step-frame";

export const CONSENT_TEXT: Record<ConsentKind, [string, string]> = {
  cashflow_scoring: [
    "Pemasukan usaha",
    "Kami melihat uang masuk dan keluar usahamu selama 3 bulan terakhir untuk menilai pengajuan.",
  ],
  credit_history_review: [
    "Riwayat pinjaman",
    "Kami mengecek apakah kamu punya pinjaman lain yang belum lunas.",
  ],
};

/** Each use of data is agreed to on its own (UU PDP, PRD §8.3). */
export function ConsentScreen({
  missing,
  busy,
  onAgree,
}: {
  missing: ConsentKind[];
  busy: string | null;
  onAgree: (kinds: ConsentKind[]) => void;
}) {
  const [checked, setChecked] = useState<ConsentKind[]>([]);
  const complete = missing.every((kind) => checked.includes(kind));

  return (
    <StepFrame
      step="consent"
      title="Izin pakai data"
      hint="Centang kalau kamu setuju. Izin bisa dicabut kapan saja di Data saya."
    >
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          onAgree(missing);
        }}
      >
        {missing.map((kind) => (
          <label key={kind} className="choice">
            <input
              type="checkbox"
              checked={checked.includes(kind)}
              onChange={(event) =>
                setChecked((current) =>
                  event.target.checked
                    ? [...current, kind]
                    : current.filter((value) => value !== kind),
                )
              }
            />
            <span>
              <strong>{CONSENT_TEXT[kind][0]}</strong>
              <span className="muted">{CONSENT_TEXT[kind][1]}</span>
            </span>
          </label>
        ))}
        <button
          type="submit"
          className="button primary block"
          disabled={busy !== null || !complete}
        >
          {busy === "consent" ? "Menyimpan…" : "Setuju & lanjut"}
        </button>
      </form>
    </StepFrame>
  );
}
