"use client";

import { useLogin, usePrivy } from "@privy-io/react-auth";
import { useRouter } from "next/navigation";
import { type ReactNode, useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Layar } from "@/components/d/layar";
import type { Teks } from "@/lib/bahasa";
import { MIN_CONTRIBUTION } from "@/lib/landing";
import { formatRupiah } from "@/lib/loan";
import {
  lupakanPeran,
  NAMA_PERAN,
  NAMA_PERAN_EN,
  type PeranAkun,
  RUMAH,
  simpanPeranTunda,
  usePeranAkun,
} from "@/lib/peran-akun";
import { Loading } from "../loading";
import { LOGIN_METHODS } from "./sign-in";

const PERAN = [
  {
    id: "borrower",
    judul: { id: "Aku mau meminjam", en: "I want to borrow" },
    isi: {
      id: "Untuk usaha yang butuh modal",
      en: "For a business that needs capital",
    },
    label: { id: "Usaha", en: "Business" },
    chip: "c-l",
    gambar: "/d/ilus-warung.svg",
    kelas: "pinjam",
  },
  {
    id: "lender",
    judul: { id: "Aku mau mendanai", en: "I want to fund" },
    isi: {
      id: `Danai usaha kecil, mulai ${formatRupiah(MIN_CONTRIBUTION)}`,
      en: `Fund small businesses, from ${formatRupiah(MIN_CONTRIBUTION)}`,
    },
    label: { id: "Pendana", en: "Lender" },
    chip: "c-d",
    gambar: "/d/ilus-patungan.svg",
    kelas: "danai",
  },
] as const satisfies readonly {
  id: PeranAkun;
  judul: Teks;
  isi: Teks;
  label: Teks;
  chip: string;
  gambar: string;
  kelas: string;
}[];

/** Privy reports a closed window with this code; it is not an error to show. */
const batalMasuk = (error: unknown): boolean =>
  /exited_auth_flow|user_exited|closed/i.test(String(error));

/**
 * Pick a side, then sign in (design Onb-Peran). Signed out, Lanjut opens the Privy window
 * straight away with that side's sign-in methods; signed in without a side, it saves it.
 * Either way the choice is final: one account, one role.
 */
function Pemilih({
  awal,
  masuk,
  onPilih,
}: {
  awal: PeranAkun | null;
  masuk: boolean;
  onPilih?: (peran: PeranAkun) => void;
}) {
  const t = useT();
  const [pilihan, setPilihan] = useState<PeranAkun | null>(awal);
  const [gagal, setGagal] = useState(false);
  const { login } = useLogin({
    onError: (error) => setGagal(!batalMasuk(error)),
  });

  const lanjut = () => {
    if (!pilihan) return;
    setGagal(false);
    if (masuk) {
      onPilih?.(pilihan);
      return;
    }
    simpanPeranTunda(pilihan);
    login({ loginMethods: [...LOGIN_METHODS[pilihan]] });
  };

  return (
    <Layar
      peran="umum"
      penuh
      judul={t("Kamu mau apa?", "What would you like to do?")}
      sub={t("Pilih satu dulu, lalu masuk.", "Pick one, then sign in.")}
      kembali="/"
      aksi={
        <button
          type="button"
          className="button primary btn btn-lebar"
          disabled={pilihan === null}
          onClick={lanjut}
        >
          {masuk
            ? t("Pakai peran ini", "Use this role")
            : t("Lanjut masuk", "Continue to sign in")}
        </button>
      }
    >
      <fieldset className="peran-pilih">
        <legend className="visually-hidden">
          {t("Pilih satu peran", "Pick a role")}
        </legend>
        {PERAN.map((peran) => {
          const on = pilihan === peran.id;
          return (
            <label
              key={peran.id}
              className={on ? "opsi on peran-kartu" : "opsi peran-kartu"}
            >
              <input
                type="radio"
                name="peran"
                className="visually-hidden"
                checked={on}
                onChange={() => setPilihan(peran.id)}
              />
              <span
                className={`peran-gambar ${peran.kelas}`}
                aria-hidden="true"
              >
                <img
                  src="/d/awan-3.svg"
                  alt=""
                  className={`peran-awan ${peran.kelas}`}
                />
                <img className="ilus" src={peran.gambar} alt="" />
              </span>
              <span className="peran-baris">
                <span className="radio" aria-hidden="true" />
                <span className="peran-teks">
                  <b>{t(peran.judul)}</b>
                  <span className="k redup">{t(peran.isi)}</span>
                </span>
                <span className={`chip ${peran.chip}`}>{t(peran.label)}</span>
              </span>
            </label>
          );
        })}
      </fieldset>
      {gagal ? (
        <p className="notice error" role="alert">
          {t(
            "Belum bisa masuk. Coba lagi sebentar.",
            "Couldn't sign in. Try again in a moment.",
          )}
        </p>
      ) : null}
      <p className="k redup">
        {t(
          "Satu akun untuk satu peran, dan pilihan ini tidak bisa diganti. Mau meminjam dan mendanai? Pakai akun lain untuk peran kedua.",
          "One account, one role, and the choice can't be changed. Want to borrow and fund? Use another account for the second role.",
        )}
      </p>
    </Layar>
  );
}

/** The account is already the other side: say so, and offer that side or signing out. */
function Bentrok({
  dipilih,
  terdaftar,
}: {
  dipilih: PeranAkun;
  terdaftar: PeranAkun;
}) {
  const t = useT();
  const { logout } = usePrivy();
  const router = useRouter();
  return (
    <Layar
      peran="umum"
      penuh
      judul={t(
        `Akun ini sudah jadi ${NAMA_PERAN[terdaftar]}`,
        `This account is already a ${NAMA_PERAN_EN[terdaftar]}`,
      )}
      sub={t(
        "Satu akun hanya untuk satu peran.",
        "One account is for one role only.",
      )}
      kembali="/"
      aksi={
        <button
          type="button"
          className="button primary btn btn-lebar"
          onClick={() => router.replace(RUMAH[terdaftar])}
        >
          {t(
            `Buka halaman ${NAMA_PERAN[terdaftar]}`,
            `Open the ${NAMA_PERAN_EN[terdaftar]} page`,
          )}
        </button>
      }
    >
      <div className="info">
        <p>
          {t(
            `Kamu memilih ${NAMA_PERAN[dipilih]}, tapi akun ini sudah terdaftar sebagai ${NAMA_PERAN[terdaftar]}. Untuk menjadi ${NAMA_PERAN[dipilih]}, keluar lalu masuk dengan akun lain.`,
            `You chose ${NAMA_PERAN_EN[dipilih]}, but this account is already registered as a ${NAMA_PERAN_EN[terdaftar]}. To be a ${NAMA_PERAN_EN[dipilih]}, sign out and sign in with another account.`,
          )}
        </p>
      </div>
      <button
        type="button"
        className="button btn btn-lebar"
        onClick={() => {
          lupakanPeran();
          void logout();
        }}
      >
        {t("Keluar dan pakai akun lain", "Sign out and use another account")}
      </button>
    </Layar>
  );
}

function Gagal() {
  const t = useT();
  return (
    <Layar
      peran="umum"
      penuh
      judul={t("Belum tersambung", "Not connected yet")}
      kembali="/"
    >
      <p className="notice error" role="alert">
        {t(
          "Data akunmu belum bisa dimuat. Muat ulang halaman ini sebentar lagi.",
          "Couldn't load your account. Reload this page in a moment.",
        )}
      </p>
    </Layar>
  );
}

/** /mulai: pick a side, sign in, then land on that side's home. */
export function PilihPeran({ awal = null }: { awal?: PeranAkun | null }) {
  const t = useT();
  const akun = usePeranAkun();
  const router = useRouter();
  const siap = akun.status === "siap" ? akun.peran : null;
  useEffect(() => {
    if (siap) router.replace(RUMAH[siap]);
  }, [siap, router]);

  switch (akun.status) {
    case "memuat":
    case "siap":
      return <Loading label={t("Menyiapkan…", "Getting ready…")} />;
    case "keluar":
      return <Pemilih awal={awal} masuk={false} />;
    case "belum":
      return (
        <Pemilih
          awal={awal}
          masuk
          onPilih={(peran) => void akun.pilih(peran)}
        />
      );
    case "bentrok":
      return <Bentrok dipilih={akun.dipilih} terdaftar={akun.terdaftar} />;
    case "gagal":
      return <Gagal />;
  }
}

/**
 * Wraps a page that belongs to one side. Signed out it shows the picker with that side
 * already chosen; an account on the other side is sent to its own home.
 * `peran="semua"` only needs a signed-in account with a side (account, notifications).
 */
export function Gerbang({
  peran,
  children,
}: {
  peran: PeranAkun | "semua";
  children: ReactNode | ((peran: PeranAkun) => ReactNode);
}) {
  const t = useT();
  const akun = usePeranAkun();
  const router = useRouter();
  const awal = peran === "semua" ? null : peran;
  const salah =
    akun.status === "siap" && peran !== "semua" && akun.peran !== peran
      ? akun.peran
      : null;
  useEffect(() => {
    if (salah) router.replace(RUMAH[salah]);
  }, [salah, router]);

  switch (akun.status) {
    case "memuat":
      return <Loading label={t("Menyiapkan…", "Getting ready…")} />;
    case "keluar":
      return <Pemilih awal={awal} masuk={false} />;
    case "belum":
      return (
        <Pemilih
          awal={awal}
          masuk
          onPilih={(pilih) => void akun.pilih(pilih)}
        />
      );
    case "bentrok":
      return <Bentrok dipilih={akun.dipilih} terdaftar={akun.terdaftar} />;
    case "gagal":
      return <Gagal />;
    case "siap":
      if (salah)
        return (
          <Loading label={t("Membuka halamanmu…", "Opening your page…")} />
        );
      return typeof children === "function" ? children(akun.peran) : children;
  }
}
