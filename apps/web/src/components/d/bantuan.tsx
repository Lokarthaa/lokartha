"use client";

import { useMemo, useState } from "react";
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
  const [cari, setCari] = useState("");
  const [topik, setTopik] = useState<Topik | null>(null);
  const [buka, setBuka] = useState<string | null>(PERTANYAAN[0]?.id ?? null);

  const hasil = useMemo(() => {
    const kata = cari.trim().toLowerCase();
    return PERTANYAAN.filter(
      (item) =>
        (topik === null || item.topik === topik) &&
        (kata === "" ||
          `${item.tanya} ${item.jawab}`.toLowerCase().includes(kata)),
    );
  }, [cari, topik]);

  return (
    <Layar
      judul="Bantuan"
      sub="Cari jawaban, atau tanya langsung."
      kembali="/akun"
      atas={
        <label className="cari-langit">
          <Ikon nama="cari" />
          <input
            type="search"
            aria-label="Cari bantuan"
            value={cari}
            onChange={(event) => setCari(event.target.value)}
            placeholder="Cari: denda, tarik saldo, faktur"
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
            {TOPIK[id].judul}
          </button>
        ))}
      </div>

      <p className="visually-hidden" aria-live="polite">
        {hasil.length} jawaban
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
                  {item.tanya}
                  <span className="tanya-plus" aria-hidden="true">
                    +
                  </span>
                </button>
              </h2>
              {terbuka ? (
                <p id={`jawab-${item.id}`} className="redup tanya-jawab">
                  {item.jawab}
                </p>
              ) : null}
            </div>
          );
        })}
        {hasil.length === 0 ? (
          <div className="kartu p" style={{ textAlign: "center" }}>
            <b>Belum ada jawaban untuk itu</b>
            <p className="k redup" style={{ marginTop: 4 }}>
              Coba kata lain, misalnya &quot;cicilan&quot; atau
              &quot;saldo&quot;.
            </p>
          </div>
        ) : null}
      </div>
    </Layar>
  );
}
