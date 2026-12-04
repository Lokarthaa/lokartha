"use client";

import { useMemo, useState } from "react";
import { BouncyAccordion } from "@/components/hantui/bouncy-accordion";
import { PERTANYAAN, TOPIK, type Topik } from "@/lib/tanya";
import { Ikon } from "./ikon";
import { Layar } from "./layar";

const WARNA: Record<Topik, string> = { cicilan: "l", saldo: "d", akun: "r" };

/** Help: search, three topics, answers that open one at a time (design Bantuan). */
export function Bantuan() {
  const [cari, setCari] = useState("");
  const [topik, setTopik] = useState<Topik | null>(null);

  const hasil = useMemo(() => {
    const kata = cari.trim().toLowerCase();
    return PERTANYAAN.filter(
      (item) =>
        (topik === null || item.topik === topik) &&
        (kata === "" ||
          item.tanya.toLowerCase().includes(kata) ||
          item.jawab.toLowerCase().includes(kata)),
    );
  }, [cari, topik]);

  return (
    <Layar
      judul="Bantuan"
      sub="Jawaban singkat untuk pertanyaan yang sering muncul."
      atas={
        <label className="cari-langit">
          <span className="visually-hidden">Cari pertanyaan</span>
          <Ikon nama="cari" />
          <input
            type="search"
            value={cari}
            onChange={(event) => setCari(event.target.value)}
            placeholder="Cari: denda, tarik saldo, rekening"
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
              topik === id ? "kartu p topik-petak on" : "kartu p topik-petak"
            }
            aria-pressed={topik === id}
            onClick={() => setTopik(topik === id ? null : id)}
          >
            <span className={`ico ${WARNA[id]}`} aria-hidden="true">
              <Ikon
                nama={
                  id === "cicilan" ? "jam" : id === "saldo" ? "dompet" : "orang"
                }
              />
            </span>
            <b>{TOPIK[id].judul}</b>
            <span className="kk redup">{TOPIK[id].isi}</span>
          </button>
        ))}
      </div>

      <p className="visually-hidden" aria-live="polite">
        {hasil.length} jawaban
      </p>

      {hasil.length === 0 ? (
        <div className="empty">
          <p className="b">Belum ada jawaban untuk itu</p>
          <p className="k">
            Coba kata lain, misalnya &quot;cicilan&quot; atau &quot;saldo&quot;.
          </p>
        </div>
      ) : (
        <BouncyAccordion
          key={`${topik}-${cari}`}
          headingLevel={2}
          items={hasil.map((item) => ({
            id: item.id,
            title: item.tanya,
            content: <p>{item.jawab}</p>,
          }))}
        />
      )}
    </Layar>
  );
}
