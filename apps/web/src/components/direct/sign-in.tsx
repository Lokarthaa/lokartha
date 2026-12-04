"use client";

import { useLogin } from "@privy-io/react-auth";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { Logo } from "@/components/d/logo";
import { TombolTema } from "@/components/d/tema";
import { readCarried } from "@/lib/landing";
import { formatRupiah } from "@/lib/loan";

/** Borrowers and buyers sign in without a wallet; lenders may also use their own wallet. */
export const LOGIN_METHODS = {
  borrower: ["google", "email", "sms"],
  lender: ["wallet", "google", "email", "sms"],
  buyer: ["google", "email", "sms"],
} as const;

const HINT: Record<keyof typeof LOGIN_METHODS, string> = {
  borrower: "Pakai akun Google, email, atau nomor HP. Tidak perlu kata sandi.",
  lender: "Pakai wallet-mu, atau akun Google, email, atau nomor HP.",
  buyer: "Pakai akun Google, email, atau nomor HP. Tidak perlu kata sandi.",
};

/** A short line above the button, only where there is something real to say. */
const CONTEXT: Record<keyof typeof LOGIN_METHODS, string | null> = {
  borrower: null,
  lender: null,
  buyer:
    "Penjual memintamu membenarkan sebuah faktur. Masuk dulu supaya jawabanmu tercatat atas namamu.",
};

type Phase = "idle" | "opening" | "failed";

/** Privy reports a closed window with this code; it is not an error to show. */
const isCancel = (error: unknown): boolean =>
  typeof error === "string"
    ? error === "exited_auth_flow"
    : /exited_auth_flow|user_exited|closed/i.test(String(error));

export function SignIn({ side }: { side: keyof typeof LOGIN_METHODS }) {
  const [phase, setPhase] = useState<Phase>("idle");
  const { login } = useLogin({
    onError: (error) => setPhase(isCancel(error) ? "idle" : "failed"),
  });
  const [carried, setCarried] = useState<{
    amount: number;
    weeks: number;
  } | null>(null);
  useEffect(() => {
    setCarried(readCarried(window.location.search));
  }, []);

  const start = () => {
    setPhase("opening");
    login({ loginMethods: [...LOGIN_METHODS[side]] });
  };
  const context = side === "borrower" ? null : CONTEXT[side];

  return (
    <div className="masuk-layar langit">
      <span className="deko-matahari" aria-hidden="true" />
      <img
        className="awan"
        src="/d/awan-1.svg"
        alt=""
        style={{ width: 340, left: -120, top: 150 }}
      />
      <img
        className="awan pelan"
        src="/d/awan-pink.svg"
        alt=""
        style={{ width: 260, right: -90, top: 300, opacity: 0.95 }}
      />
      <div
        className="pesawat"
        aria-hidden="true"
        style={{ right: 10, top: 90, width: 150 }}
      >
        <img src="/d/pesawat.svg" alt="" />
      </div>
      <div className="masuk-atas">
        <Logo />
        <TombolTema />
      </div>
      <p className="masuk-judul j" aria-hidden="true">
        Modal usaha, dicicil tiap minggu.
      </p>
      <section className="masuk-kartu" aria-labelledby="judul-masuk">
        <h1 id="judul-masuk" className="j3 j">
          Masuk
        </h1>
        <p className="redup">{HINT[side]}</p>
        {context ? <p>{context}</p> : null}
        {carried ? (
          <p className="info">
            <Ikon nama="info" />
            <span>
              Kamu mau cek pinjaman {formatRupiah(carried.amount)} untuk{" "}
              {carried.weeks} minggu.
            </span>
          </p>
        ) : null}
        {phase === "failed" ? (
          <p className="notice error" role="alert">
            Belum bisa masuk. Coba lagi sebentar.
          </p>
        ) : null}
        <button
          type="button"
          className="button primary block"
          onClick={start}
          disabled={phase === "opening"}
          aria-busy={phase === "opening"}
        >
          {phase === "opening" ? (
            <>
              <span className="putar-muat" aria-hidden="true" />
              Membuka halaman masuk
            </>
          ) : phase === "failed" ? (
            "Coba lagi"
          ) : (
            "Masuk"
          )}
        </button>
        {phase === "opening" ? (
          <p className="kk redup">
            Kalau jendela masuk tidak muncul, tutup lalu tekan lagi.
          </p>
        ) : null}
        <p className="kk redup">
          Dengan masuk, kamu setuju dengan aturan pinjam dan cara kami menjaga
          datamu. <Link href="/bantuan">Baca di Bantuan</Link>.
        </p>
      </section>
    </div>
  );
}
