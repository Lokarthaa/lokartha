"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useBahasa, useT } from "@/components/d/bahasa";
import { Ikon, type NamaIkon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
import { nextInstallment } from "@/lib/borrower";
import { type DirectLoan, inProcess, running } from "@/lib/direct";
import { formatHari, formatRupiah } from "@/lib/loan";
import { Loading } from "../loading";
import { Gerbang } from "./pilih-peran";
import { useOverview } from "./use-overview";

/** The borrower's first page: what is due, what is waiting, and where to go next. */
export function Beranda() {
  const t = useT();
  const { ready } = usePrivy();
  if (!ready) {
    return (
      <Layar peran="peminjam" judul={t("Beranda", "Home")}>
        <Loading label={t("Menyiapkan…", "Getting ready…")} />
      </Layar>
    );
  }
  return (
    <Gerbang peran="borrower">
      <Isi />
    </Gerbang>
  );
}

function Isi() {
  const t = useT();
  const { overview, wallet, error } = useOverview();
  if (!overview) {
    return (
      <Layar peran="peminjam" judul={t("Beranda", "Home")}>
        {error ? (
          <p className="notice error" role="alert">
            {error}
          </p>
        ) : (
          <Loading label={t("Memuat…", "Loading…")} />
        )}
      </Layar>
    );
  }
  return (
    <BerandaView loans={overview.borrowing} saldo={wallet?.balance ?? null} />
  );
}

/** The soonest payment over every running loan. */
function terdekat(loans: DirectLoan[]) {
  return loans
    .flatMap((loan) => {
      const next = nextInstallment(loan.installments);
      return next ? [{ loan, next }] : [];
    })
    .sort((a, b) => a.next.dueDate.localeCompare(b.next.dueDate))[0];
}

export function BerandaView({
  loans,
  saldo,
}: {
  loans: DirectLoan[];
  saldo: number | null;
}) {
  const t = useT();
  const { bahasa } = useBahasa();
  const jalan = running(loans);
  const proses = inProcess(loans)[0];
  const bayar = terdekat(jalan);
  const sisa = jalan.reduce((total, loan) => total + loan.outstanding, 0);
  const lunas = loans.filter((loan) => loan.status === "repaid").length;
  const usaha = loans[0]?.businessName;

  const statusProses = (loan: DirectLoan): string => {
    switch (loan.status) {
      case "offered":
        return t("Ada penawaran untukmu", "An offer is waiting for you");
      case "confirming":
        return t(
          "Menunggu konfirmasi pembeli",
          "Waiting for your buyer to confirm",
        );
      case "open":
        return t(
          `Terkumpul ${formatRupiah(loan.funded)} dari ${formatRupiah(loan.amount)}`,
          `${formatRupiah(loan.funded)} of ${formatRupiah(loan.amount)} collected`,
        );
      default:
        return t(
          "Menunggu data usahamu diperiksa",
          "Waiting for your business data",
        );
    }
  };

  const angka: Array<[string, string]> = [
    [
      t("Saldo kamu", "Your balance"),
      saldo === null ? "–" : formatRupiah(saldo),
    ],
    [t("Sisa yang harus dibayar", "Left to pay"), formatRupiah(sisa)],
    [t("Pinjaman berjalan", "Running loans"), String(jalan.length)],
    [t("Sudah lunas", "Paid off"), String(lunas)],
  ];
  const pintasan: Array<[string, NamaIkon, string, string]> = [
    [
      "/ajukan",
      "tambah",
      t("Ajukan pinjaman", "Apply for a loan"),
      t("Modal usaha atau dari faktur", "Working capital or from an invoice"),
    ],
    [
      "/bayar",
      "dompet",
      t("Bayar dan saldo", "Pay and balance"),
      t("Cicilan, isi saldo, kirim uang", "Installments, top up, send money"),
    ],
    [
      "/riwayat",
      "jam",
      t("Riwayat", "History"),
      t("Pinjaman yang sudah selesai", "Loans that are over"),
    ],
  ];

  return (
    <Layar
      peran="peminjam"
      judul={usaha ? `${t("Halo", "Hi")}, ${usaha}` : t("Halo", "Hi")}
      sub={t(
        "Ringkasan pinjaman dan saldomu.",
        "Your loans and balance at a glance.",
      )}
      hias="matahari"
    >
      <div className="isi-tumpuk borrower">
        {bayar ? (
          <div className="melayang inv rak-utama">
            <div className="rak-utama-atas">
              <span className="chip c-kaca">
                {bayar.loan.daysLate > 0
                  ? t("Terlambat", "Overdue")
                  : t("Cicilan terdekat", "Next payment")}
              </span>
              <span className="k pudar">
                {formatHari(bayar.next.dueDate, bahasa)}
              </span>
            </div>
            <p className="n rak-angka">
              {formatRupiah(bayar.next.amount + bayar.loan.lateFee)}
            </p>
            <p className="k pudar">{bayar.loan.businessName}</p>
            <Link
              className="button primary btn btn-krem btn-lebar"
              href="/bayar"
            >
              {t("Bayar", "Pay")}
            </Link>
          </div>
        ) : null}

        {proses ? (
          <div className="kartu p beranda-proses">
            <p className="kk redup">{t("Pengajuanmu", "Your request")}</p>
            <p className="b">
              {formatRupiah(proses.amount || proses.requested)}
            </p>
            <p className="k">{statusProses(proses)}</p>
            <Link
              className={
                bayar
                  ? "button btn btn-garis btn-lebar"
                  : "button primary btn btn-lebar"
              }
              href="/apply"
            >
              {t("Lanjutkan", "Continue")}
            </Link>
          </div>
        ) : null}

        {!bayar && !proses ? (
          <div className="kartu p beranda-proses">
            <p className="b">
              {t("Belum ada pinjaman berjalan", "No loan running yet")}
            </p>
            <p className="bantu">
              {t(
                "Ajukan modal sesuai penjualan usahamu.",
                "Apply for capital based on your sales.",
              )}
            </p>
            <Link className="button primary btn btn-lebar" href="/ajukan">
              {t("Ajukan pinjaman", "Apply for a loan")}
            </Link>
          </div>
        ) : null}

        <div className="fakta-kisi beranda-angka">
          {angka.map(([label, nilai]) => (
            <div key={label} className="kartu p">
              <p className="kk redup">{label}</p>
              <p className="b">{nilai}</p>
            </div>
          ))}
        </div>

        <div className="kartu p beranda-pintas">
          {pintasan.map(([href, ikon, judul, ket]) => (
            <Link key={href} href={href}>
              <span className="ico" aria-hidden="true">
                <Ikon nama={ikon} />
              </span>
              <span className="t">
                <b>{judul}</b>
                <span>{ket}</span>
              </span>
              <Ikon nama="kanan" />
            </Link>
          ))}
        </div>
      </div>
    </Layar>
  );
}
