"use client";

import { buildSchedule } from "@lokartha/shared";
import Link from "next/link";
import { useState } from "react";
import {
  AMOUNT,
  RATES,
  SIM_LATE_DAYS,
  simulateLoan,
  WEEKS,
} from "@/lib/direct";
import { formatBps, formatRupiah } from "@/lib/loan";
import { JadwalSekat } from "../ui/jadwal";
import { MapSekat } from "../ui/map";
import { RupiahInput } from "../ui/rupiah-input";

const WEEK_CHOICES = Array.from(
  { length: WEEKS.max - WEEKS.min + 1 },
  (_, i) => WEEKS.min + i,
);

/**
 * The first screen: the visitor types an amount and a map opens with every
 * installment. Empty until something is typed. The math is the system's own
 * (same schedule, same rate table, same late fee), at the highest rate so
 * nothing is promised; the real rate comes after the business check.
 */
export function HeroPinjam() {
  const [amountText, setAmountText] = useState("");
  const [weeks, setWeeks] = useState(WEEKS.min + 2);
  const amount = Number(amountText) || 0;
  const typed = amountText !== "";
  const inRange = amount >= AMOUNT.min && amount <= AMOUNT.max;

  let preview: null | {
    rows: Array<{
      seq: number;
      dueDate: string;
      principal: number;
      interest: number;
      paid: number;
      status: "due";
    }>;
    weekly: number;
    total: number;
    feeOneDay: number;
  } = null;
  if (inRange) {
    const start = new Date().toISOString().slice(0, 10);
    const schedule = buildSchedule({
      principal: amount,
      aprBps: RATES.worst,
      tenorDays: weeks * 7,
      repayment: "weekly",
      startDate: start,
    });
    const sim = simulateLoan({ amount, weeks, grade: "C", lateDays: 1 });
    preview = {
      rows: schedule.map((row) => ({
        seq: row.seq,
        dueDate: row.dueDate,
        principal: row.principal,
        interest: row.interest,
        paid: 0,
        status: "due" as const,
      })),
      weekly: sim.weekly,
      total: sim.total,
      feeOneDay: sim.lateFee,
    };
  }

  return (
    <>
      <div className="hero-kiri">
        <h1>Pinjam untuk usahamu, cicil tiap minggu.</h1>
        <div className="form">
          <RupiahInput
            label="Kamu butuh berapa?"
            value={amountText}
            onChange={setAmountText}
            placeholder="0"
            aria-invalid={typed && !inRange}
          >
            <span className={typed && !inRange ? "error" : "muted"}>
              Antara {formatRupiah(AMOUNT.min)} dan {formatRupiah(AMOUNT.max)}.
            </span>
          </RupiahInput>
          <label>
            Berapa minggu?
            <select
              value={weeks}
              onChange={(event) => setWeeks(Number(event.target.value))}
            >
              {WEEK_CHOICES.map((value) => (
                <option key={value} value={value}>
                  {value} minggu
                </option>
              ))}
            </select>
          </label>
        </div>
        {preview ? (
          <p>
            Perkiraan: <strong>{formatRupiah(preview.weekly)}</strong> tiap
            minggu, total {formatRupiah(preview.total)}.
          </p>
        ) : null}
        <Link className="button primary" href="/apply">
          Cek apakah usahamu bisa
        </Link>
      </div>
      <div className="hero-kanan">
        {preview ? (
          <>
            <MapSekat
              skema="kunyit"
              nama={`Pinjaman ${formatRupiah(amount)}`}
              buka
              rata
            >
              <JadwalSekat
                installments={preview.rows}
                today={new Date().toISOString().slice(0, 10)}
              />
            </MapSekat>
            <p className="hero-label">
              Perkiraan, belum persetujuan. Pengajuan dinilai dari data usahamu.
              Hitungan ini memakai biaya pinjam paling tinggi,{" "}
              {formatBps(RATES.worst)} per tahun; hasil cek usahamu bisa lebih
              murah, sampai {formatBps(RATES.best)}.
              {preview.feeOneDay > 0
                ? ` Telat satu hari, dendanya ${formatRupiah(preview.feeOneDay)} untuk cicilan pertama.`
                : ""}
            </p>
          </>
        ) : null}
      </div>
    </>
  );
}
