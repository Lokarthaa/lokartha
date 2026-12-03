"use client";

import {
  GRADE_APR_BPS,
  LATE_FEE_CAP_BPS,
  LATE_FEE_PER_DAY_BPS,
} from "@lokartha/shared";
import { useState } from "react";
import {
  SIM_GRADES,
  SIM_LATE_DAYS,
  type SimGrade,
  simulateLoan,
} from "@/lib/direct";
import { DEFAULT_DAYS } from "@/lib/landing";
import { formatBps, formatRupiah } from "@/lib/loan";
import { AngkaUtama } from "../ui/angka-utama";

const percent = (bps: number): string => formatBps(bps).replace(",0%", "%");

/**
 * "Coba hitung": what a loan comes to, and what a late installment adds.
 * The rate depends on the business check, which comes after asking, so on the
 * form the borrower tries each rate (starting on the highest, so nothing is
 * promised). On an offer the rate is known: pass `grade` and the choice is gone.
 * The slider only costs the borrower a look; nothing is sent.
 */
export function SimulatorTelat({
  amount,
  weeks,
  grade: fixed,
}: {
  amount: number;
  weeks: number;
  /** The rate already decided; hides the choice. */
  grade?: SimGrade;
}) {
  const [chosen, setChosen] = useState<SimGrade>("C");
  const [lateDays, setLateDays] = useState(0);
  const grade = fixed ?? chosen;
  const sim = simulateLoan({ amount, weeks, grade, lateDays });

  return (
    <div className="sim">
      <h2>Coba hitung</h2>

      {fixed ? null : (
        <>
          <p className="muted">
            Biaya pinjamnya ditentukan setelah kami cek pemasukan usahamu. Coba
            tiap kemungkinan untuk lihat bedanya.
          </p>
          <fieldset className="sim-grades">
            <legend>Kalau biaya pinjamnya</legend>
            {SIM_GRADES.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={grade === value}
                className={grade === value ? "on" : ""}
                onClick={() => setChosen(value)}
              >
                {percent(GRADE_APR_BPS[value])} per tahun
              </button>
            ))}
          </fieldset>
        </>
      )}

      <AngkaUtama
        label="Cicilan tiap minggu"
        angka={formatRupiah(sim.weekly)}
      />
      <dl className="sim-rows">
        <div>
          <dt>Uang yang kamu terima</dt>
          <dd>{formatRupiah(sim.received)}</dd>
        </div>
        <div>
          <dt>Total yang dibayar</dt>
          <dd>{formatRupiah(sim.total)}</dd>
        </div>
        <div>
          <dt>Biaya pinjam</dt>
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
        <>
          <p className="notice error serius">
            Denda {formatRupiah(sim.lateFee)}, jadi cicilan itu jadi{" "}
            {formatRupiah(sim.firstWithFee)}.
          </p>
          <ul className="sim-akibat">
            <li>
              Denda {percent(LATE_FEE_PER_DAY_BPS)} dari cicilan yang telat
              untuk tiap hari, paling banyak {percent(LATE_FEE_CAP_BPS)} dari
              pinjaman.
            </li>
            <li>
              Pengajuan berikutnya ditunda sampai lunas. Lewat {DEFAULT_DAYS}{" "}
              hari, pinjaman ditandai macet.
            </li>
          </ul>
        </>
      ) : (
        <p className="muted small">
          Geser untuk lihat berapa denda kalau telat bayar.
        </p>
      )}
    </div>
  );
}
