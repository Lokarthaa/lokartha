"use client";

import Link from "next/link";
import { type CSSProperties, useState } from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import { NumberTicker } from "@/components/hantui/number-ticker";
import {
  AMOUNT,
  amountInRange,
  applyHref,
  BULAN_AWAL,
  bulanOk,
  heroQuote,
  MONTHS,
  PILIHAN_BULAN,
  tulisBulan,
} from "@/lib/landing";
import { formatHari, formatRupiah } from "@/lib/loan";

const today = () => new Date().toISOString().slice(0, 10);
const titik = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });
const MULAI = 5_000_000;
/** Rows shown before "and n more". */
const BARIS = 5;

/**
 * "Hitung dulu, baru putuskan": the visitor sets an amount and a length and
 * sees the monthly installment, the total and the late fee. The schedule, rate
 * table and late fee are the system's own, at the highest rate so nothing is
 * promised.
 */
export function Hitung() {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const [amountText, setAmountText] = useState(String(MULAI));
  const [lama, setLama] = useState(String(BULAN_AWAL));
  const amount = Number(amountText) || 0;
  const inRange = amountInRange(amount);
  const bulan = Number(lama) || 0;
  const lamaOk = bulanOk(bulan);
  const quote = heroQuote(amount, bulan, today());

  return (
    <div className="lp-hitung">
      <div className="kartu lp-hitung-kartu">
        <div>
          <label className="lbl" htmlFor="hitung-jumlah">
            {t("Kamu butuh berapa?", "How much do you need?")}
          </label>
          <input
            id="hitung-jumlah"
            className="inp"
            inputMode="numeric"
            autoComplete="off"
            aria-invalid={!inRange}
            aria-describedby="hitung-batas"
            value={amountText === "" ? "" : titik.format(amount)}
            onChange={(event) =>
              setAmountText(event.target.value.replace(/\D/g, "").slice(0, 9))
            }
          />
          <input
            type="range"
            className="geser lp-hp-saja"
            aria-label={t("Geser jumlah pinjaman", "Slide the loan amount")}
            min={AMOUNT.min}
            max={AMOUNT.max}
            step={AMOUNT.step}
            value={Math.min(Math.max(amount, AMOUNT.min), AMOUNT.max)}
            onChange={(event) => setAmountText(event.target.value)}
            style={
              {
                "--p": `${Math.round(((Math.min(Math.max(amount, AMOUNT.min), AMOUNT.max) - AMOUNT.min) / (AMOUNT.max - AMOUNT.min)) * 100)}%`,
              } as CSSProperties
            }
          />
          <p
            id="hitung-batas"
            className={inRange ? "bantu" : "bantu hitung-salah"}
          >
            {t(
              `Mulai ${formatRupiah(AMOUNT.min)} sampai ${formatRupiah(AMOUNT.max)}.`,
              `From ${formatRupiah(AMOUNT.min)} to ${formatRupiah(AMOUNT.max)}.`,
            )}
          </p>
        </div>
        <fieldset className="hitung-minggu">
          <legend className="lbl">{t("Berapa lama?", "How long?")}</legend>
          <div className="isian-satuan">
            <input
              className="inp"
              inputMode="numeric"
              autoComplete="off"
              aria-label={t("Lama pinjam", "Loan term")}
              aria-invalid={!lamaOk}
              value={lama}
              onChange={(event) =>
                setLama(event.target.value.replace(/\D/g, "").slice(0, 2))
              }
            />
            <span>{t("bulan", "months")}</span>
          </div>
          <div className="chip-baris cepat">
            {PILIHAN_BULAN.map((n) => (
              <button
                key={n}
                type="button"
                className={n === bulan ? "chip on" : "chip"}
                aria-pressed={n === bulan}
                onClick={() => setLama(String(n))}
              >
                {t(tulisBulan(n, "id"), tulisBulan(n, "en"))}
              </button>
            ))}
          </div>
          <p className={lamaOk ? "bantu" : "bantu hitung-salah"}>
            {t(
              `${MONTHS.min} sampai ${MONTHS.max} bulan, dicicil tiap bulan.`,
              `${MONTHS.min} to ${MONTHS.max} months, paid every month.`,
            )}
          </p>
        </fieldset>
        {quote ? (
          <div className="lp-hitung-inv" aria-live="polite">
            <img src="/d/awan-3.svg" alt="" className="lp-hitung-awan" />
            <p className="k">{t("Cicilan tiap bulan", "Monthly payment")}</p>
            <p className="n">
              <NumberTicker value={quote.monthly} prefix="Rp" trigger="mount" />
            </p>
            <p className="k">
              Total {formatRupiah(quote.total)} · {t("biaya", "cost")}{" "}
              {formatRupiah(quote.cost)}
            </p>
          </div>
        ) : null}
        {quote ? (
          <div className="lp-hp-saja">
            {quote.rows.slice(0, 3).map((row) => (
              <div key={row.seq} className="slot lp-jadwal-hp">
                <span className="bul">{row.seq}</span>
                <span className="t">
                  <b>{formatHari(row.dueDate, bhs)}</b>
                </span>
                <span className="v">
                  {formatRupiah(row.principal + row.interest)}
                </span>
              </div>
            ))}
            <p className="kk redup lp-jadwal-catatan">
              {t(
                `Telat sehari kena ${formatRupiah(quote.feePerDay)}. Perkiraan, belum persetujuan.`,
                `One day late costs ${formatRupiah(quote.feePerDay)}. An estimate, not an approval.`,
              )}
            </p>
          </div>
        ) : null}
        <Link className="btn btn-lebar" href={applyHref(amount, bulan)}>
          {t("Cek apakah usahamu bisa", "Check if your business qualifies")}
        </Link>
      </div>

      <div className="berkas lp-hitung-map">
        <div className="isi">
          <div className="bag">
            <b>{t("Jadwal cicilan", "Payment schedule")}</b>
            <span className="chip c-l">{t("Perkiraan", "Estimate")}</span>
          </div>
          {quote ? (
            <>
              <ol
                className="lp-jadwal"
                aria-label={t("Jadwal cicilan", "Payment schedule")}
              >
                {quote.rows.slice(0, BARIS).map((row) => (
                  <li key={row.seq} className="slot">
                    <span className="bul">{row.seq}</span>
                    <span className="t">
                      <b>{formatHari(row.dueDate, bhs)}</b>
                    </span>
                    <span className="v">
                      {formatRupiah(row.principal + row.interest)}
                    </span>
                  </li>
                ))}
              </ol>
              {quote.rows.length > BARIS ? (
                <p className="kk redup">
                  {t(
                    `dan ${quote.rows.length - BARIS} cicilan lagi dengan jumlah yang sama.`,
                    `and ${quote.rows.length - BARIS} more payments of the same amount.`,
                  )}
                </p>
              ) : null}
              <p className="kk redup lp-jadwal-catatan">
                {t(
                  `Telat sehari kena ${formatRupiah(quote.feePerDay)}, maksimal ${formatRupiah(quote.feeMax)}. Dihitung dengan bunga tertinggi: perkiraan, belum persetujuan.`,
                  `One day late costs ${formatRupiah(quote.feePerDay)}, at most ${formatRupiah(quote.feeMax)}. Worked out at the highest rate: an estimate, not an approval.`,
                )}
              </p>
            </>
          ) : (
            <p className="redup lp-jadwal-catatan">
              {t(
                `Isi jumlah antara ${formatRupiah(AMOUNT.min)} dan ${formatRupiah(AMOUNT.max)} dan lamanya untuk melihat jadwalnya.`,
                `Enter an amount between ${formatRupiah(AMOUNT.min)} and ${formatRupiah(AMOUNT.max)} and a term to see the schedule.`,
              )}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
