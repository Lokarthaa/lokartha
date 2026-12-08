"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useMemo, useState } from "react";
import { type Terjemah, useBahasa, useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
import type { Bahasa } from "@/lib/bahasa";
import type { DirectLoan, DirectOverview } from "@/lib/direct";
import { formatHari, formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import { Gerbang } from "./pilih-peran";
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
export function kabarDari(
  overview: DirectOverview,
  hariIni: string,
  t: Terjemah,
  bhs: Bahasa,
): Kabar[] {
  const kabar: Kabar[] = [];
  const pekanDepan = new Date(`${hariIni}T00:00:00Z`);
  pekanDepan.setUTCDate(pekanDepan.getUTCDate() + 7);
  const batas = pekanDepan.toISOString().slice(0, 10);

  for (const loan of overview.borrowing) {
    const nama =
      loan.product === "invoice" && loan.invoice
        ? t(
            `Faktur ${loan.invoice.buyerName}`,
            `Invoice ${loan.invoice.buyerName}`,
          )
        : t("Modal usaha", "Working capital");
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
            ? t(
                `Cicilan ${berikut.seq} telat ${loan.daysLate} hari`,
                `Payment ${berikut.seq} is ${loan.daysLate} ${loan.daysLate === 1 ? "day" : "days"} late`,
              )
            : t(
                `Cicilan ${berikut.seq} jatuh tempo ${formatHari(berikut.dueDate, bhs)}`,
                `Payment ${berikut.seq} due ${formatHari(berikut.dueDate, "en")}`,
              ),
          isi: `${formatRupiah(sisaCicilan(berikut))} · ${nama}`,
          tanggal: telat ? hariIni : berikut.dueDate.slice(0, 10),
        });
      }
      kabar.push({
        id: `${loan.id}-cair`,
        jenis: "dana",
        ico: "r",
        tanda: <Ikon nama="centang" />,
        judul: t("Dana sudah cair", "Money paid out"),
        isi: t(
          `${formatRupiah(loan.amount)} masuk ke saldomu`,
          `${formatRupiah(loan.amount)} went into your balance`,
        ),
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
        judul: t(`Cicilan ${row.seq} lunas`, `Payment ${row.seq} paid`),
        isi: t(
          `${nama} · terima kasih sudah membayar`,
          `${nama} · thanks for paying`,
        ),
        tanggal: row.dueDate.slice(0, 10),
      });
    }
    if (loan.status === "offered") {
      kabar.push({
        id: `${loan.id}-dinilai`,
        jenis: "dana",
        ico: "l",
        tanda: <Ikon nama="centang" />,
        judul: t("Hasil penilaianmu sudah keluar", "Your check is done"),
        isi: t(
          `Kamu bisa pinjam sampai ${formatRupiah(loan.amount)}. Lihat penawarannya.`,
          `You can borrow up to ${formatRupiah(loan.amount)}. See the offer.`,
        ),
        tanggal: hariIni,
      });
    }
    if (loan.status === "open") {
      kabar.push({
        id: `${loan.id}-buka-${loan.funded}`,
        jenis: "dana",
        ico: "d",
        tanda: "✦",
        judul:
          loan.funded > 0
            ? t("Ada pendana yang memberi dana", "Lenders put money in")
            : t("Pengajuan sedang dikumpulkan", "Application is being funded"),
        isi: t(
          `${formatRupiah(loan.funded)} dari ${formatRupiah(loan.amount)} sudah terkumpul`,
          `${formatRupiah(loan.funded)} of ${formatRupiah(loan.amount)} raised`,
        ),
        tanggal: loan.createdAt.slice(0, 10),
      });
    }
    if (loan.status === "repaid") {
      kabar.push({
        id: `${loan.id}-selesai`,
        jenis: "cicilan",
        ico: "r",
        tanda: <Ikon nama="centang" />,
        judul: t("Pinjaman lunas", "Loan paid off"),
        isi: t(
          `${nama} ${formatRupiah(loan.amount)} sudah selesai`,
          `${nama} ${formatRupiah(loan.amount)} is finished`,
        ),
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
        judul: t(
          `${loan.businessName} bayar cicilan ${row.seq}`,
          `${loan.businessName} made payment ${row.seq}`,
        ),
        isi: t("Bagianmu masuk ke saldo", "Your share went into your balance"),
        tanggal: row.dueDate.slice(0, 10),
      });
    }
    if (loan.daysLate > 0 && loan.status === "active") {
      kabar.push({
        id: `${loan.id}-telat`,
        jenis: "cicilan",
        ico: "t",
        tanda: "!",
        judul: t(
          `${loan.businessName} telat ${loan.daysLate} hari`,
          `${loan.businessName} is ${loan.daysLate} ${loan.daysLate === 1 ? "day" : "days"} late`,
        ),
        isi: t(
          "Kami sudah mengingatkan peminjam",
          "We've reminded the borrower",
        ),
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
  const t = useT();
  const { ready } = usePrivy();
  return ready ? (
    <Gerbang peran="semua">
      <DaftarKabar />
    </Gerbang>
  ) : (
    <Layar judul={t("Notifikasi", "Notifications")} hias="kilau">
      <Loading label={t("Menyiapkan…", "Getting ready…")} />
    </Layar>
  );
}

function DaftarKabar() {
  const { bahasa: bhs } = useBahasa();
  const t = useT();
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
    () => (overview ? kabarDari(overview, hariIni, t, bhs) : []),
    [overview, hariIni, t, bhs],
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
  const bacaSemua = () => {
    const baru = Array.from(new Set([...dibaca, ...semua.map((i) => i.id)]));
    setDibaca(baru);
    try {
      localStorage.setItem(KUNCI_DIBACA, JSON.stringify(baru));
    } catch {
      // Private mode: it stays read for this visit.
    }
  };
  const SARING_KABAR = [
    ["semua", t("Semua", "All")],
    ["cicilan", t("Cicilan", "Payments")],
    ["dana", t("Dana", "Funding")],
  ] as const;
  const tampil = semua.filter(
    (item) => saring === "semua" || item.jenis === saring,
  );
  const grup = [
    {
      judul: t("Hari ini", "Today"),
      isi: tampil.filter((item) => item.tanggal >= hariIni),
    },
    {
      judul: t("Sebelumnya", "Earlier"),
      isi: tampil.filter((item) => item.tanggal < hariIni),
    },
  ].filter((g) => g.isi.length > 0);

  return (
    <Layar
      judul={t("Notifikasi", "Notifications")}
      sub={
        overview
          ? belum
            ? t(`${belum} belum dibaca`, `${belum} unread`)
            : t("Semua sudah dibaca", "All read")
          : undefined
      }
      hias="kilau"
      polos
      railKiri
      {...(overview
        ? {
            rail: (
              <nav
                className="kartu dk-saja rail-saring"
                aria-label={t("Saring kabar", "Filter updates")}
              >
                {SARING_KABAR.map(([kunci, kata]) => (
                  <button
                    key={kunci}
                    type="button"
                    className={saring === kunci ? "on" : undefined}
                    aria-pressed={saring === kunci}
                    onClick={() => setSaring(kunci)}
                  >
                    {kata}
                    <span>
                      {kunci === "semua"
                        ? semua.length
                        : semua.filter((i) => i.jenis === kunci).length}
                    </span>
                  </button>
                ))}
              </nav>
            ),
            aksiAtas:
              belum > 0 ? (
                <button
                  type="button"
                  className="btn btn-garis btn-k"
                  onClick={bacaSemua}
                >
                  <Ikon nama="centang" />
                  {t("Tandai semua dibaca", "Mark all as read")}
                </button>
              ) : undefined,
          }
        : {})}
    >
      {!overview ? (
        error ? (
          <p className="notice error" role="alert">
            {error}
          </p>
        ) : (
          <Loading label={t("Memuat…", "Loading…")} />
        )
      ) : (
        <>
          <div className="pil hp-saja">
            {SARING_KABAR.map(([kunci, kata]) => (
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
              <b>{t("Belum ada kabar", "No updates yet")}</b>
              <p className="k redup">
                {t(
                  "Pengingat cicilan dan kabar dana akan muncul di sini.",
                  "Payment reminders and funding news will show up here.",
                )}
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
                              ? t("Hari ini", "Today")
                              : formatHari(item.tanggal, bhs)}
                          </span>
                        </span>
                        {baru ? (
                          <span className="titik-baru">
                            <span className="visually-hidden">
                              {t("Belum dibaca", "Unread")}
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
