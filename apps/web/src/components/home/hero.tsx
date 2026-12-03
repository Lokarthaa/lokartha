"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { RATES } from "@/lib/direct";
import { setHeroExample } from "@/lib/hero-store";
import {
  AMOUNT,
  amountInRange,
  applyHref,
  heroQuote,
  LATE_FEE,
  WEEK_CHOICES,
  WEEKS_START,
} from "@/lib/landing";
import { formatBps, formatRupiah } from "@/lib/loan";
import { JadwalSekat } from "../ui/jadwal";
import { MapSekat } from "../ui/map";
import { RupiahInput } from "../ui/rupiah-input";

const today = () => new Date().toISOString().slice(0, 10);

/**
 * The first screen: the visitor types an amount and a map opens with every
 * installment. Empty until something is typed (docs/DESIGN.md 8 and 17.4). The
 * math is the system's own (same schedule, rate table and late fee), at the
 * highest rate so nothing is promised.
 */
export function HeroPinjam() {
  const [amountText, setAmountText] = useState("");
  const [weeks, setWeeks] = useState<number>(WEEKS_START);
  const amount = Number(amountText) || 0;
  const typed = amountText !== "";
  const inRange = amountInRange(amount);
  const quote = heroQuote(amount, weeks, today());

  useEffect(() => {
    setHeroExample(quote ? { amount, weeks, cost: quote.cost } : null);
  }, [amount, weeks, quote]);

  return (
    <>
      <div className="hero-kiri">
        <p className="catatan-kecil">
          Pinjaman usaha kecil · cicilan mingguan · tanpa agunan
        </p>
        <h1 id="judul">Pinjam untuk usahamu, cicil tiap minggu.</h1>
        <p className="lead">
          Ketik berapa yang kamu butuh. Cicilan, total, dan dendanya langsung
          kelihatan sebelum kamu mendaftar.
        </p>
        <div className="form">
          <RupiahInput
            label="Kamu butuh berapa?"
            value={amountText}
            onChange={setAmountText}
            placeholder="0"
            aria-invalid={typed && !inRange}
          >
            <span className={typed && !inRange ? "error" : "muted"}>
              Pinjaman mulai {formatRupiah(AMOUNT.min)} sampai{" "}
              {formatRupiah(AMOUNT.max)}.
            </span>
          </RupiahInput>
          <fieldset className="pilih-minggu">
            <legend>Berapa minggu?</legend>
            <div className="segmented">
              {WEEK_CHOICES.map((value) => (
                <label
                  key={value}
                  className={value === weeks ? "selected" : undefined}
                >
                  <input
                    type="radio"
                    name="minggu"
                    value={value}
                    checked={value === weeks}
                    onChange={() => setWeeks(value)}
                    className="visually-hidden"
                  />
                  {value}
                </label>
              ))}
            </div>
          </fieldset>
        </div>
        {quote ? (
          <div className="hero-hitung" aria-live="polite">
            <p>
              Perkiraan: <strong>{formatRupiah(quote.weekly)}</strong> tiap
              minggu, total {formatRupiah(quote.total)}.
            </p>
            <p>
              Telat dikenai denda {formatRupiah(quote.feePerDay)} per hari,
              maksimal {formatRupiah(quote.feeMax)}.
            </p>
          </div>
        ) : null}
        <Link className="button primary" href={applyHref(amount, weeks)}>
          Cek apakah usahamu bisa
        </Link>
        <p className="pendana-tautan">
          <Link href="#pendana" className="link">
            Aku mau mendanai
          </Link>
        </p>
      </div>
      <div className="hero-kanan kisi-titik">
        <div className="hero-kanan-kepala">
          <p className="catatan-kecil">Jadwal cicilanmu</p>
          <p className="judul">
            {quote
              ? `Pinjaman ${formatRupiah(amount)} selama ${weeks} minggu`
              : "Dari jumlah yang kamu ketik ke jadwal tiap minggu"}
          </p>
        </div>
        {quote ? (
          <>
            <MapSekat
              skema="langit"
              nama={`Pinjaman ${formatRupiah(amount)}`}
              buka
              rata
            >
              <JadwalSekat installments={quote.rows} today={today()} />
            </MapSekat>
            <p className="hero-label">
              Perkiraan, belum persetujuan. Pengajuan dinilai dari data usahamu.
            </p>
            <p className="hero-label">
              Hitungan memakai biaya pinjam tertinggi, {formatBps(RATES.worst)}{" "}
              per tahun. Hasil cek usahamu bisa lebih murah, sampai{" "}
              {formatBps(RATES.best)}. Denda telat{" "}
              {formatBps(LATE_FEE.perDayBps)} per hari dari cicilan yang telat.
            </p>
          </>
        ) : (
          <p className="hero-kosong">
            Belum ada angka. Ketik jumlah pinjaman, lalu jadwal tiap cicilan
            muncul di sini.
          </p>
        )}
      </div>
    </>
  );
}
