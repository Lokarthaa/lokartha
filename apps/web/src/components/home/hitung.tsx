"use client";

import Link from "next/link";
import { type CSSProperties, useState } from "react";
import { useBahasa, useT } from "@/components/d/bahasa";
import { NumberTicker } from "@/components/hantui/number-ticker";
import {
  AMOUNT,
  amountInRange,
  applyHref,
  HARI_PER,
  heroQuote,
  LAMA_AWAL,
  NAMA_SATUAN,
  SATUAN,
  type Satuan,
  TENOR_DAYS,
  tenorInRange,
} from "@/lib/landing";
import { formatHari, formatRupiah } from "@/lib/loan";

const today = () => new Date().toISOString().slice(0, 10);
const titik = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 0 });
const MULAI = 5_000_000;
/** Rows shown before "and n more". */
const BARIS = 5;

/**
 * "Hitung dulu, baru putuskan": the visitor sets an amount and a length and
 * sees the weekly installment, the total and the late fee. The schedule, rate
 * table and late fee are the system's own, at the highest rate so nothing is
 * promised.
 */
export function Hitung() {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
  const [amountText, setAmountText] = useState(String(MULAI));
  const [lamaAngka, setLamaAngka] = useState(String(LAMA_AWAL.angka));
  const [lamaSatuan, setLamaSatuan] = useState<Satuan>(LAMA_AWAL.satuan);
  const amount = Number(amountText) || 0;
  const inRange = amountInRange(amount);
  const tenorDays = (Number(lamaAngka) || 0) * HARI_PER[lamaSatuan];
  const tenorOk = tenorInRange(tenorDays);
  // Any length: paid weekly, the last payment on the last day.
  const quote = tenorOk
    ? heroQuote(amount, Math.max(1, Math.round(tenorDays / 7)), today(), {
        tenorDays,
        everyDays: 7,
      })
    : null;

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
              aria-invalid={!tenorOk}
              value={lamaAngka}
              onChange={(event) =>
                setLamaAngka(event.target.value.replace(/\D/g, "").slice(0, 4))
              }
            />
            <select
              className="inp"
              aria-label={t("Satuan lama pinjam", "Term unit")}
              value={lamaSatuan}
              onChange={(event) => setLamaSatuan(event.target.value as Satuan)}
            >
              {SATUAN.map((satuan) => (
                <option key={satuan} value={satuan}>
                  {t(NAMA_SATUAN[satuan])}
                </option>
              ))}
            </select>
          </div>
          <p className={tenorOk ? "bantu" : "bantu hitung-salah"}>
            {t(
              `Paling sebentar ${TENOR_DAYS.min} hari, selebihnya bebas.`,
              `At least ${TENOR_DAYS.min} days; any length after that.`,
            )}
          </p>
        </fieldset>
        {quote ? (
          <div className="lp-hitung-inv" aria-live="polite">
            <img src="/d/awan-3.svg" alt="" className="lp-hitung-awan" />
            <p className="k">{t("Cicilan tiap minggu", "Weekly payment")}</p>
            <p className="n">
              <NumberTicker value={quote.weekly} prefix="Rp" trigger="mount" />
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
        <Link className="btn btn-lebar" href={applyHref(amount, tenorDays)}>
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
                `Ketik jumlah antara ${formatRupiah(AMOUNT.min)} dan ${formatRupiah(AMOUNT.max)} untuk melihat jadwalnya.`,
                `Type an amount between ${formatRupiah(AMOUNT.min)} and ${formatRupiah(AMOUNT.max)} to see the schedule.`,
              )}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
