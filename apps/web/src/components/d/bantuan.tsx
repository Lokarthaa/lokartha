"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { PERTANYAAN, TOPIK, type Topik } from "@/lib/tanya";
import { Ikon } from "./ikon";
import { Layar } from "./layar";

/** The tile colour and the glyph in its circle, as the design draws them. */
const PETAK: Record<Topik, { ico: string; tanda: string }> = {
  cicilan: { ico: "l", tanda: "Rp" },
  saldo: { ico: "d", tanda: "↕" },
  akun: { ico: "", tanda: "◎" },
};

/** Help: search, three topics, answers that open one at a time (design Bantuan). */
export function Bantuan() {
  const t = useT();
  const [cari, setCari] = useState("");
  const [topik, setTopik] = useState<Topik | null>(null);
  const [buka, setBuka] = useState<string | null>(PERTANYAAN[0]?.id ?? null);

  const hasil = useMemo(() => {
    const kata = cari.trim().toLowerCase();
    return PERTANYAAN.filter(
      (item) =>
        (topik === null || item.topik === topik) &&
        (kata === "" ||
          `${item.tanya.id} ${item.jawab.id} ${item.tanya.en} ${item.jawab.en}`
            .toLowerCase()
            .includes(kata)),
    );
  }, [cari, topik]);

  return (
    <Layar
      judul={t("Bantuan", "Help")}
      sub={t(
        "Cari jawaban, atau tanya langsung.",
        "Find an answer, or ask us directly.",
      )}
      kembali="/akun"
      chip={t("Bantuan", "Help")}
      rail={
        <>
          <div className="inv rail-tanya">
            <span className="rail-tanya-ico" aria-hidden="true">
              <Ikon nama="telegram" />
            </span>
            <h3 className="j4">
              {t("Pengingat lewat Telegram", "Reminders on Telegram")}
            </h3>
            <p className="k pudar">
              {t(
                "Dapat kabar sebelum cicilan jatuh tempo dan saat uang masuk.",
                "Hear from us before a payment is due and when money comes in.",
              )}
            </p>
            <Link className="btn btn-krem btn-lebar" href="/akun">
              {t("Atur di Akun", "Set up in Account")}
            </Link>
          </div>
          <div className="kartu rail-daftar">
            <Link className="li" href="/transparansi">
              <span className="ico l" aria-hidden="true">
                <Ikon nama="info" />
              </span>
              <span className="t">
                <b>{t("Angka terbuka", "Open numbers")}</b>
                <span>
                  {t("Semua pinjaman dan pembayaran", "Every loan and payment")}
                </span>
              </span>
              <Ikon nama="lanjut" />
            </Link>
            <Link className="li" href="/#aturan">
              <span className="ico d" aria-hidden="true">
                <Ikon nama="awas" />
              </span>
              <span className="t">
                <b>{t("Risiko", "Risks")}</b>
                <span>
                  {t(
                    "Biaya, denda, dan kalau macet",
                    "Costs, late fees, and defaults",
                  )}
                </span>
              </span>
              <Ikon nama="lanjut" />
            </Link>
          </div>
        </>
      }
      atas={
        <label className="cari-langit">
          <Ikon nama="cari" />
          <input
            type="search"
            aria-label={t("Cari bantuan", "Search help")}
            value={cari}
            onChange={(event) => setCari(event.target.value)}
            placeholder={t(
              "Cari: denda, tarik saldo, faktur",
              "Search: late fee, withdraw, invoice",
            )}
          />
        </label>
      }
    >
      <div className="topik">
        {(Object.keys(TOPIK) as Topik[]).map((id) => (
          <button
            key={id}
            type="button"
            className={
              topik === id ? "kartu topik-petak on" : "kartu topik-petak"
            }
            aria-pressed={topik === id}
            onClick={() => setTopik(topik === id ? null : id)}
          >
            <span className={`ico ${PETAK[id].ico}`} aria-hidden="true">
              {PETAK[id].tanda}
            </span>
            {t(TOPIK[id].judul)}
          </button>
        ))}
      </div>

      <p className="visually-hidden" aria-live="polite">
        {t(`${hasil.length} jawaban`, `${hasil.length} answers`)}
      </p>

      <div className="tanya-daftar">
        {hasil.map((item) => {
          const terbuka = buka === item.id;
          return (
            <div key={item.id} className="kartu tanya-kartu">
              <h2>
                <button
                  type="button"
                  aria-expanded={terbuka}
                  aria-controls={`jawab-${item.id}`}
                  onClick={() => setBuka(terbuka ? null : item.id)}
                >
                  {t(item.tanya)}
                  <span className="tanya-plus" aria-hidden="true">
                    +
                  </span>
                </button>
              </h2>
              {terbuka ? (
                <p id={`jawab-${item.id}`} className="redup tanya-jawab">
                  {t(item.jawab)}
                </p>
              ) : null}
            </div>
          );
        })}
        {hasil.length === 0 ? (
          <div className="kartu p" style={{ textAlign: "center" }}>
            <b>{t("Belum ada jawaban untuk itu", "No answer for that yet")}</b>
            <p className="k redup" style={{ marginTop: 4 }}>
              {t(
                'Coba kata lain, misalnya "cicilan" atau "saldo".',
                'Try another word, like "payment" or "balance".',
              )}
            </p>
          </div>
        ) : null}
      </div>
    </Layar>
  );
}
