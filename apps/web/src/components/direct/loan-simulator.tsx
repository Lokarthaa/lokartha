"use client";

import { useState } from "react";
import {
  SIM_GRADES,
  SIM_LATE_DAYS,
  type SimGrade,
  simulateLoan,
} from "@/lib/direct";
import { formatBps, formatRupiah } from "@/lib/loan";

/**
 * "Coba hitung": shows what a loan comes to before the borrower asks for it.
 * The rate depends on the grade, which is only known after the bank check, so
 * the borrower tries each one. Starts on the worst so nothing is promised.
 */
export function LoanSimulator({
  amount,
  weeks,
}: {
  amount: number;
  weeks: number;
}) {
  const [grade, setGrade] = useState<SimGrade>("C");
  const [lateDays, setLateDays] = useState(0);
  const sim = simulateLoan({ amount, weeks, grade, lateDays });

  return (
    <div className="sim">
      <h2>Coba hitung</h2>
      <p className="muted">
        Bunganya ditentukan nilai usahamu, yang baru keluar setelah kami cek
        pemasukan. Coba tiap nilai untuk lihat bedanya.
      </p>

      <fieldset className="sim-grades">
        <legend>Kalau nilaimu</legend>
        {SIM_GRADES.map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={grade === value}
            className={grade === value ? "on" : ""}
            onClick={() => setGrade(value)}
          >
            {value}
          </button>
        ))}
      </fieldset>
      <p className="muted small">
        Bunga {formatBps(sim.aprBps)} per tahun
        {grade === "C" ? " (yang paling mahal)" : ""}.
      </p>

      <dl className="sim-rows">
        <div>
          <dt>Uang yang kamu terima</dt>
          <dd>{formatRupiah(sim.received)}</dd>
        </div>
        <div className="big">
          <dt>Cicilan tiap minggu</dt>
          <dd>{formatRupiah(sim.weekly)}</dd>
        </div>
        <div>
          <dt>Total yang dibayar</dt>
          <dd>{formatRupiah(sim.total)}</dd>
        </div>
        <div>
          <dt>Biaya pinjaman</dt>
          <dd>{formatRupiah(sim.cost)}</dd>
        </div>
      </dl>

      <details>
        <summary>Lihat jadwal {weeks} minggu</summary>
        <ol className="sim-weeks">
          {sim.weeks.map((row) => (
            <li key={row.week}>
              <span>Minggu {row.week}</span>
              <strong>{formatRupiah(row.amount)}</strong>
            </li>
          ))}
        </ol>
      </details>

      <label className="sim-late">
        Kalau cicilan pertama telat
        <strong className="slider-value">
          {lateDays === 0 ? "tidak telat" : `${lateDays} hari`}
        </strong>
        <input
          type="range"
          min={0}
          max={SIM_LATE_DAYS}
          value={lateDays}
          onChange={(e) => setLateDays(Number(e.target.value))}
        />
      </label>
      {lateDays > 0 ? (
        <p className="notice">
          Denda {formatRupiah(sim.lateFee)}, jadi cicilan itu jadi{" "}
          {formatRupiah(sim.firstWithFee)}. Denda 0,1% dari cicilan yang telat
          untuk tiap hari, dan bertambah terus sampai dibayar.
        </p>
      ) : (
        <p className="muted small">
          Geser untuk lihat berapa denda kalau telat bayar.
        </p>
      )}
    </div>
  );
}
