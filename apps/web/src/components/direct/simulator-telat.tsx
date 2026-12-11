"use client";

import {
  GRADE_APR_BPS,
  LATE_FEE_CAP_BPS,
  LATE_FEE_PER_DAY_BPS,
} from "@lokartha/shared";
import { useState } from "react";
import { useT } from "@/components/d/bahasa";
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
 * t("Coba hitung", "Try the numbers"): what a loan comes to, and what a late installment adds.
 * The rate depends on the business check, which comes after asking, so on the
 * form the borrower tries each rate (starting on the highest, so nothing is
 * promised). On an offer the rate is known: pass `grade` and the choice is gone.
 * The slider only costs the borrower a look; nothing is sent.
 */
export function SimulatorTelat({
  amount,
  months,
  grade: fixed,
}: {
  amount: number;
  months: number;
  /** The rate already decided; hides the choice. */
  grade?: SimGrade;
}) {
  const t = useT();
  const [chosen, setChosen] = useState<SimGrade>("C");
  const [lateDays, setLateDays] = useState(0);
  const grade = fixed ?? chosen;
  const sim = simulateLoan({
    amount,
    months,
    aprBps: GRADE_APR_BPS[grade],
    lateDays,
  });

  return (
    <div className="sim">
      <h2>{t("Coba hitung", "Try the numbers")}</h2>

      {fixed ? null : (
        <>
          <p className="muted">
            {t(
              "Biaya pinjamnya ditentukan setelah kami cek pemasukan usahamu. Coba tiap kemungkinan untuk lihat bedanya.",
              "The borrowing cost is set after we check your business income. Try each option to see the difference.",
            )}
          </p>
          <fieldset className="sim-grades">
            <legend>
              {t("Kalau biaya pinjamnya", "If the borrowing cost is")}
            </legend>
            {SIM_GRADES.map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={grade === value}
                className={grade === value ? "on" : ""}
                onClick={() => setChosen(value)}
              >
                {percent(GRADE_APR_BPS[value])} {t("per tahun", "a year")}
              </button>
            ))}
          </fieldset>
        </>
      )}

      <AngkaUtama
        label={t("Cicilan tiap bulan", "Monthly payment")}
        angka={formatRupiah(sim.monthly)}
      />
      <dl className="sim-rows">
        <div>
          <dt>{t("Uang yang kamu terima", "Money you receive")}</dt>
          <dd>{formatRupiah(sim.received)}</dd>
        </div>
        <div>
          <dt>{t("Total yang dibayar", "Total paid back")}</dt>
          <dd>{formatRupiah(sim.total)}</dd>
        </div>
        <div>
          <dt>{t("Biaya pinjam", "Borrowing cost")}</dt>
          <dd>{formatRupiah(sim.cost)}</dd>
        </div>
      </dl>

      <details>
        <summary>
          {t(
            `Lihat jadwal ${months} bulan`,
            `See the ${months}-month schedule`,
          )}
        </summary>
        <ol className="sim-weeks">
          {sim.months.map((row) => (
            <li key={row.month}>
              <span>
                {t("Bulan", "Month")} {row.month}
              </span>
              <strong>{formatRupiah(row.amount)}</strong>
            </li>
          ))}
        </ol>
      </details>

      <label className="sim-late">
        {t("Kalau cicilan pertama telat", "If the first payment is late")}
        <strong className="slider-value">
          {lateDays === 0
            ? t("tidak telat", "not late")
            : t(
                `${lateDays} hari`,
                `${lateDays} ${lateDays === 1 ? "day" : "days"}`,
              )}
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
            {t(
              `Denda ${formatRupiah(sim.lateFee)}, jadi cicilan itu jadi ${formatRupiah(sim.firstWithFee)}.`,
              `A late fee of ${formatRupiah(sim.lateFee)}, so that payment becomes ${formatRupiah(sim.firstWithFee)}.`,
            )}
          </p>
          <ul className="sim-akibat">
            <li>
              {t(
                `Denda ${percent(LATE_FEE_PER_DAY_BPS)} dari cicilan yang telat untuk tiap hari, paling banyak ${percent(LATE_FEE_CAP_BPS)} dari pinjaman.`,
                `A fee of ${percent(LATE_FEE_PER_DAY_BPS)} of the late payment for each day, at most ${percent(LATE_FEE_CAP_BPS)} of the loan.`,
              )}
            </li>
            <li>
              {t(
                `Pengajuan berikutnya ditunda sampai lunas. Lewat ${DEFAULT_DAYS} hari, pinjaman ditandai macet.`,
                `Your next application waits until it's paid off. After ${DEFAULT_DAYS} days, the loan is marked as defaulted.`,
              )}
            </li>
          </ul>
        </>
      ) : (
        <p className="muted small">
          {t(
            "Geser untuk lihat berapa denda kalau telat bayar.",
            "Slide to see the late fee if you pay late.",
          )}
        </p>
      )}
    </div>
  );
}
