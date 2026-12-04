"use client";

import Link from "next/link";
import { useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { NumberTicker } from "@/components/hantui/number-ticker";
import {
  AMOUNT,
  amountInRange,
  applyHref,
  heroQuote,
  WEEK_CHOICES,
  WEEKS_START,
} from "@/lib/landing";
import { formatHari, formatRupiah } from "@/lib/loan";

const today = () => new Date().toISOString().slice(0, 10);
const titik = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });
const MULAI = 5_000_000;
/** Rows shown before "and n more". */
const BARIS = 4;

/**
 * "Hitung dulu, baru putuskan": the visitor sets an amount and a length and
 * sees the weekly installment, the total and the late fee. The schedule, rate
 * table and late fee are the system's own, at the highest rate so nothing is
 * promised.
 */
export function Hitung() {
  const [amountText, setAmountText] = useState(String(MULAI));
  const [weeks, setWeeks] = useState<number>(WEEKS_START);
  const amount = Number(amountText) || 0;
  const inRange = amountInRange(amount);
  const quote = heroQuote(amount, weeks, today());
  const persenGeser = `${Math.round(
    ((Math.min(Math.max(amount, AMOUNT.min), AMOUNT.max) - AMOUNT.min) /
      (AMOUNT.max - AMOUNT.min)) *
      100,
  )}%`;

  return (
    <div className="hitung">
      <div className="kartu p hitung-masuk">
        <label className="lbl" htmlFor="hitung-jumlah">
          Kamu butuh berapa?
        </label>
        <div className="inp hitung-rp">
          <span aria-hidden="true">Rp</span>
          <input
            id="hitung-jumlah"
            inputMode="numeric"
            autoComplete="off"
            aria-invalid={!inRange}
            aria-describedby="hitung-batas"
            value={amountText === "" ? "" : titik.format(amount)}
            onChange={(event) =>
              setAmountText(event.target.value.replace(/\D/g, "").slice(0, 9))
            }
          />
        </div>
        <input
          type="range"
          className="geser"
          aria-label="Geser jumlah pinjaman"
          min={AMOUNT.min}
          max={AMOUNT.max}
          step={AMOUNT.step}
          value={Math.min(Math.max(amount, AMOUNT.min), AMOUNT.max)}
          onChange={(event) => setAmountText(event.target.value)}
          style={{ "--p": persenGeser } as React.CSSProperties}
        />
        <p
          id="hitung-batas"
          className={inRange ? "bantu" : "bantu hitung-salah"}
        >
          Mulai {formatRupiah(AMOUNT.min)} sampai {formatRupiah(AMOUNT.max)}.
        </p>

        <fieldset className="hitung-minggu">
          <legend className="lbl">Dicicil berapa minggu?</legend>
          <div className="pil pil-banyak">
            {WEEK_CHOICES.map((value) => (
              <label key={value} className={value === weeks ? "on" : undefined}>
                <input
                  type="radio"
                  name="minggu"
                  className="visually-hidden"
                  checked={value === weeks}
                  onChange={() => setWeeks(value)}
                />
                {value}
              </label>
            ))}
          </div>
        </fieldset>
      </div>

      <div className="hitung-hasil">
        <div className="kartu p inv hitung-inv" aria-live="polite">
          <p className="k">Cicilan tiap minggu</p>
          <p className="n hitung-angka">
            {quote ? (
              <NumberTicker value={quote.weekly} prefix="Rp" trigger="mount" />
            ) : (
              "–"
            )}
          </p>
          <div className="hitung-baris">
            <span>Total dibayar</span>
            <b>{quote ? formatRupiah(quote.total) : "–"}</b>
          </div>
          <div className="hitung-baris">
            <span>Biaya pinjam</span>
            <b>{quote ? formatRupiah(quote.cost) : "–"}</b>
          </div>
          <p className="kk hitung-catatan">
            Dihitung dengan bunga tertinggi. Angkamu bisa lebih kecil setelah
            usahamu dicek.
          </p>
        </div>

        {quote ? (
          <>
            <ol className="hitung-jadwal" aria-label="Jadwal cicilan">
              {quote.rows.slice(0, BARIS).map((row, index) => (
                <li key={row.seq} className={index === 0 ? "slot ini" : "slot"}>
                  <span className="bul">{row.seq}</span>
                  <span className="t">
                    <b>Cicilan {row.seq}</b>
                    <span>{formatHari(row.dueDate)}</span>
                  </span>
                  <span className="v">
                    {formatRupiah(row.principal + row.interest)}
                  </span>
                </li>
              ))}
            </ol>
            {quote.rows.length > BARIS ? (
              <p className="k redup">
                dan {quote.rows.length - BARIS} cicilan lagi dengan jumlah yang
                sama.
              </p>
            ) : null}
            <p className="awas k">
              <Ikon nama="awas" />
              <span>
                Telat sehari kena denda {formatRupiah(quote.feePerDay)}. Paling
                banyak {formatRupiah(quote.feeMax)} untuk pinjaman ini.
              </span>
            </p>
          </>
        ) : null}

        <Link className="btn btn-lebar" href={applyHref(amount, weeks)}>
          Cek apakah usahamu bisa
          <span className="panah p" aria-hidden="true">
            <Ikon nama="serong" />
          </span>
        </Link>
      </div>
    </div>
  );
}
