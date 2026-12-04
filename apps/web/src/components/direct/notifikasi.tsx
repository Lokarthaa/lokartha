"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useMemo, useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
import type { DirectLoan, DirectOverview } from "@/lib/direct";
import { formatHari, formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import { SignIn } from "./sign-in";
import { useOverview } from "./use-overview";

type Jenis = "cicilan" | "dana";
type Saring = "semua" | Jenis;

interface Kabar {
  id: string;
  jenis: Jenis;
  ico: "l" | "d" | "r" | "t" | "";
  tanda: React.ReactNode;
  judul: string;
  isi: string;
  /** The day it is about; it sorts the list and picks the group. */
  tanggal: string;
}

const KUNCI_DIBACA = "lokartha.kabar-dibaca";

const sisaCicilan = (row: DirectLoan["installments"][number]): number =>
  Math.max(0, row.principal + row.interest - row.paid);

/**
 * There is no message store on the server: the news is read from the loans
 * themselves, so every line here is something that really happened or is due.
 */
export function kabarDari(overview: DirectOverview, hariIni: string): Kabar[] {
  const kabar: Kabar[] = [];
  const pekanDepan = new Date(`${hariIni}T00:00:00Z`);
  pekanDepan.setUTCDate(pekanDepan.getUTCDate() + 7);
  const batas = pekanDepan.toISOString().slice(0, 10);

  for (const loan of overview.borrowing) {
    const nama =
      loan.product === "invoice" && loan.invoice
        ? `Faktur ${loan.invoice.buyerName}`
        : "Modal usaha";
    if (loan.status === "active" || loan.status === "defaulted") {
      const berikut = loan.installments.find((row) => row.status === "due");
      if (berikut && berikut.dueDate.slice(0, 10) <= batas) {
        const telat = loan.daysLate > 0;
        kabar.push({
          id: `${loan.id}-jatuh-${berikut.seq}`,
          jenis: "cicilan",
          ico: telat ? "t" : "l",
          tanda: "Rp",
          judul: telat
            ? `Cicilan ${berikut.seq} telat ${loan.daysLate} hari`
            : `Cicilan ${berikut.seq} jatuh tempo ${formatHari(berikut.dueDate)}`,
          isi: `${formatRupiah(sisaCicilan(berikut))} · ${nama}`,
          tanggal: telat ? hariIni : berikut.dueDate.slice(0, 10),
        });
      }
      kabar.push({
        id: `${loan.id}-cair`,
        jenis: "dana",
        ico: "r",
        tanda: <Ikon nama="centang" />,
        judul: "Dana sudah cair",
        isi: `${formatRupiah(loan.amount)} masuk ke saldomu`,
        tanggal: loan.createdAt.slice(0, 10),
      });
    }
    for (const row of loan.installments) {
      if (row.status !== "paid") continue;
      kabar.push({
        id: `${loan.id}-lunas-${row.seq}`,
        jenis: "cicilan",
        ico: "r",
        tanda: <Ikon nama="centang" />,
        judul: `Cicilan ${row.seq} lunas`,
        isi: `${nama} · terima kasih sudah membayar`,
        tanggal: row.dueDate.slice(0, 10),
      });
    }
    if (loan.status === "open") {
      kabar.push({
        id: `${loan.id}-buka`,
        jenis: "dana",
        ico: "d",
        tanda: "✦",
        judul: "Pengajuan sedang dikumpulkan",
        isi: `${formatRupiah(loan.funded)} dari ${formatRupiah(loan.amount)} sudah terkumpul`,
        tanggal: loan.createdAt.slice(0, 10),
      });
    }
    if (loan.status === "repaid") {
      kabar.push({
        id: `${loan.id}-selesai`,
        jenis: "cicilan",
        ico: "r",
        tanda: <Ikon nama="centang" />,
        judul: "Pinjaman lunas",
        isi: `${nama} ${formatRupiah(loan.amount)} sudah selesai`,
        tanggal:
          loan.installments
            .map((row) => row.dueDate.slice(0, 10))
            .sort()
            .at(-1) ?? loan.createdAt.slice(0, 10),
      });
    }
  }

  for (const loan of overview.lending) {
    for (const row of loan.installments) {
      if (row.status !== "paid") continue;
      kabar.push({
        id: `${loan.id}-masuk-${row.seq}`,
        jenis: "dana",
        ico: "r",
        tanda: "Rp",
        judul: `${loan.businessName} bayar cicilan ${row.seq}`,
        isi: "Bagianmu masuk ke saldo",
        tanggal: row.dueDate.slice(0, 10),
      });
    }
    if (loan.daysLate > 0 && loan.status === "active") {
      kabar.push({
        id: `${loan.id}-telat`,
        jenis: "cicilan",
        ico: "t",
        tanda: "!",
        judul: `${loan.businessName} telat ${loan.daysLate} hari`,
        isi: "Kami sudah mengingatkan peminjam",
        tanggal: hariIni,
      });
    }
  }

  return kabar
    .filter((item) => item.tanggal <= batas)
    .sort((a, b) => b.tanggal.localeCompare(a.tanggal));
}

/** Notifications (design Peminjam-Notifikasi). */
export function Notifikasi() {
  const { ready, authenticated } = usePrivy();
  if (ready && !authenticated) return <SignIn side="borrower" />;
  return ready ? (
    <DaftarKabar />
  ) : (
    <Layar judul="Notifikasi" hias="kilau">
      <Loading label="Menyiapkan…" />
    </Layar>
  );
}

function DaftarKabar() {
  const { overview, error } = useOverview();
  const [saring, setSaring] = useState<Saring>("semua");
  const [dibaca, setDibaca] = useState<string[]>([]);
  useEffect(() => {
    try {
      const simpan = JSON.parse(localStorage.getItem(KUNCI_DIBACA) ?? "[]");
      if (Array.isArray(simpan)) setDibaca(simpan.map(String));
    } catch {
      // Nothing saved yet.
    }
  }, []);
  const hariIni = new Date().toISOString().slice(0, 10);
  const semua = useMemo(
    () => (overview ? kabarDari(overview, hariIni) : []),
    [overview, hariIni],
  );
  const baca = (id: string) => {
    if (dibaca.includes(id)) return;
    const baru = [...dibaca, id];
    setDibaca(baru);
    try {
      localStorage.setItem(KUNCI_DIBACA, JSON.stringify(baru));
    } catch {
      // Private mode: it stays read for this visit.
    }
  };

  const belum = semua.filter((item) => !dibaca.includes(item.id)).length;
  const tampil = semua.filter(
    (item) => saring === "semua" || item.jenis === saring,
  );
  const grup = [
    {
      judul: "Hari ini",
      isi: tampil.filter((item) => item.tanggal >= hariIni),
    },
    {
      judul: "Sebelumnya",
      isi: tampil.filter((item) => item.tanggal < hariIni),
    },
  ].filter((g) => g.isi.length > 0);

  return (
    <Layar
      judul="Notifikasi"
      sub={
        overview
          ? belum
            ? `${belum} belum dibaca`
            : "Semua sudah dibaca"
          : undefined
      }
      hias="kilau"
    >
      {!overview ? (
        error ? (
          <p className="notice error" role="alert">
            {error}
          </p>
        ) : (
          <Loading label="Memuat…" />
        )
      ) : (
        <>
          <div className="pil">
            {(
              [
                ["semua", "Semua"],
                ["cicilan", "Cicilan"],
                ["dana", "Dana"],
              ] as const
            ).map(([kunci, kata]) => (
              <button
                key={kunci}
                type="button"
                className={saring === kunci ? "on" : undefined}
                aria-pressed={saring === kunci}
                onClick={() => setSaring(kunci)}
              >
                {kata}
              </button>
            ))}
          </div>
          {grup.length === 0 ? (
            <div className="kartu p kosong-kartu">
              <b>Belum ada kabar</b>
              <p className="k redup">
                Pengingat cicilan dan kabar dana akan muncul di sini.
              </p>
            </div>
          ) : (
            grup.map((g) => (
              <section
                key={g.judul}
                className="kabar-grup"
                aria-label={g.judul}
              >
                <p className="kk b redup kabar-judul">{g.judul}</p>
                <div className="kartu kabar-kartu">
                  {g.isi.map((item) => {
                    const baru = !dibaca.includes(item.id);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="kabar"
                        onClick={() => baca(item.id)}
                      >
                        <span className={`ico ${item.ico}`} aria-hidden="true">
                          {item.tanda}
                        </span>
                        <span className="t">
                          <b>{item.judul}</b>
                          <span className="kabar-isi">{item.isi}</span>
                          <span className="kabar-waktu">
                            {item.tanggal === hariIni
                              ? "Hari ini"
                              : formatHari(item.tanggal)}
                          </span>
                        </span>
                        {baru ? (
                          <span className="titik-baru">
                            <span className="visually-hidden">
                              Belum dibaca
                            </span>
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </section>
            ))
          )}
        </>
      )}
    </Layar>
  );
}
