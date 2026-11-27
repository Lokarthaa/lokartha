"use client";

import { useState } from "react";
import { installmentEstimate } from "@/lib/borrower";
import {
  formatBps,
  formatRupiah,
  GRADE_APR_BPS,
  SEGMENT_PARAMS,
  type Segment,
  simulate,
  validatePrincipal,
} from "@/lib/loan";
import { StepFrame } from "./step-frame";

const BUSINESS: Array<[Segment, string, string]> = [
  ["micro", "Usaha mikro", "Warung, kios, pedagang pasar"],
  ["small", "Usaha kecil", "Punya tagihan ke pembeli"],
];

export function ChooseLoanScreen({
  busy,
  onSubmit,
}: {
  busy: string | null;
  onSubmit: (body: {
    segment: Segment;
    amount: number;
    tenorDays: number;
    purpose: string;
  }) => void;
}) {
  const [segment, setSegment] = useState<Segment>("micro");
  const params = SEGMENT_PARAMS[segment];
  const [amount, setAmount] = useState("5000000");
  const [days, setDays] = useState(30);
  const [purpose, setPurpose] = useState("Tambah stok dagangan");
  const principal = Number(amount.replace(/\D/g, ""));
  const amountError = validatePrincipal(segment, principal);
  const tenorDays = Math.min(
    Math.max(days, params.minTenorDays),
    params.maxTenorDays,
  );
  const estimate = amountError
    ? null
    : installmentEstimate(segment, principal, tenorDays);
  const rates =
    segment === "micro"
      ? [GRADE_APR_BPS.A, GRADE_APR_BPS.B, GRADE_APR_BPS.C]
      : [GRADE_APR_BPS.A, GRADE_APR_BPS.B];
  const grades =
    segment === "micro" ? (["A", "B", "C"] as const) : (["A", "B"] as const);

  return (
    <StepFrame step="choose" title="Pilih pinjaman">
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit({ segment, amount: principal, tenorDays, purpose });
        }}
      >
        <fieldset>
          <legend>Jenis usaha</legend>
          <div className="segmented">
            {BUSINESS.map(([value, label, who]) => (
              <label
                key={value}
                className={segment === value ? "selected" : undefined}
              >
                <input
                  type="radio"
                  name="business"
                  checked={segment === value}
                  onChange={() => {
                    setSegment(value);
                    setAmount(value === "micro" ? "5000000" : "56000000");
                    setDays(value === "micro" ? 30 : 60);
                  }}
                />
                <span>
                  {label}
                  <span className="muted"> · {who}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <label>
          Mau pinjam berapa? (Rp)
          <input
            inputMode="numeric"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            aria-invalid={amountError !== null}
          />
          <span className={amountError ? "error" : "muted"}>
            {amountError ??
              `${formatRupiah(params.minPrincipal)} sampai ${formatRupiah(params.maxPrincipal)}`}
          </span>
        </label>
        <label>
          Lama pinjaman: {tenorDays} hari
          <input
            type="range"
            min={params.minTenorDays}
            max={params.maxTenorDays}
            step={segment === "micro" ? 7 : 15}
            value={tenorDays}
            onChange={(e) => setDays(Number(e.target.value))}
          />
        </label>
        <label>
          Untuk apa?
          <input
            required
            value={purpose}
            onChange={(e) => setPurpose(e.target.value)}
          />
        </label>

        {segment === "small" ? (
          <p className="muted">
            Paling banyak 70% dari nilai tagihanmu. Lengkapi NIB dan dokumen
            usaha di Data saya.
          </p>
        ) : null}

        {estimate ? (
          <div className="estimate">
            <span className="muted">
              {segment === "micro"
                ? "Perkiraan cicilan per minggu"
                : "Perkiraan bayar sekali di akhir"}
            </span>
            <strong>
              {formatRupiah(estimate.low)} – {formatRupiah(estimate.high)}
            </strong>
            <span className="muted">
              Bunga {formatBps(Math.min(...rates))} sampai{" "}
              {formatBps(Math.max(...rates))} per tahun, tergantung hasil
              penilaian.
            </span>
            <details className="fold">
              <summary>Lihat rincian bunga</summary>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Bunga / tahun</th>
                      <th>{segment === "micro" ? "Cicilan" : "Bayar"}</th>
                      <th>Total bunga</th>
                    </tr>
                  </thead>
                  <tbody>
                    {grades.map((grade) => {
                      const row = simulate(
                        segment,
                        principal,
                        grade,
                        tenorDays,
                      );
                      return (
                        <tr key={grade}>
                          <td>{formatBps(row.aprBps)}</td>
                          <td>{formatRupiah(row.schedule[0]?.amount ?? 0)}</td>
                          <td>{formatRupiah(row.totalInterest)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </details>
          </div>
        ) : null}

        <button
          type="submit"
          className="button primary block"
          disabled={busy !== null || amountError !== null}
        >
          {busy === "application" ? "Menyimpan…" : "Lanjut"}
        </button>
      </form>
    </StepFrame>
  );
}
