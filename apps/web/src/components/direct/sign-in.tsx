"use client";

import { useLogin } from "@privy-io/react-auth";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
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
  // Open the Privy window straight away; the screen behind it stays as the fallback.
  const dibuka = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: open once, on arrival
  useEffect(() => {
    if (dibuka.current) return;
    dibuka.current = true;
    start();
  }, []);
  const context = side === "borrower" ? null : CONTEXT[side];

  return (
    <div className="masuk-layar langit">
      <img
        className="awan"
        src="/d/awan-1.svg"
        alt=""
        style={{ width: 380, left: -170, top: 330 }}
      />
      <img
        className="awan pelan"
        src="/d/awan-2.svg"
        alt=""
        style={{ width: 260, right: -130, top: 40, opacity: 0.9 }}
      />
      <img
        className="awan"
        src="/d/awan-pink.svg"
        alt=""
        style={{ width: 720, left: -170, bottom: 250 }}
      />
      <div
        className="pesawat masuk-pesawat"
        aria-hidden="true"
        style={{ left: 150, top: 300, width: 210 }}
      >
        <img src="/d/pesawat.svg" alt="" />
      </div>
      <div className="masuk-atas">
        <Logo besar />
        <TombolTema />
      </div>
      <h1 className="masuk-judul j">Modal usaha, dicicil tiap minggu.</h1>
      <section className="masuk-kartu" aria-labelledby="judul-masuk">
        {phase === "opening" ? (
          <div className="masuk-muat" aria-live="polite">
            <span className="masuk-putar" aria-hidden="true" />
            <p className="b">Membuka halaman masuk</p>
            <p className="k redup">
              Kalau jendela masuk tidak muncul, tutup lalu tekan lagi.
            </p>
            <h2 id="judul-masuk" className="visually-hidden">
              Masuk
            </h2>
            <button
              type="button"
              className="button primary btn btn-lebar"
              onClick={start}
            >
              Buka lagi
            </button>
          </div>
        ) : (
          <>
            <div>
              <h2 id="judul-masuk" className="j j3">
                Masuk
              </h2>
              <p className="redup masuk-petunjuk">{HINT[side]}</p>
            </div>
            {context ? <p>{context}</p> : null}
            {carried ? (
              <div className="info">
                <Ikon nama="info" />
                <span>
                  Kamu mau cek pinjaman {formatRupiah(carried.amount)} untuk{" "}
                  {carried.weeks} minggu.
                </span>
              </div>
            ) : null}
            {phase === "failed" ? (
              <p className="notice error" role="alert">
                Belum bisa masuk. Coba lagi sebentar.
              </p>
            ) : null}
            <button
              type="button"
              className="button primary btn btn-lebar"
              onClick={start}
            >
              <Ikon nama="orang" />
              {phase === "failed" ? "Coba lagi" : "Masuk"}
            </button>
            <p className="kk redup masuk-syarat">
              Dengan masuk, kamu setuju dengan{" "}
              <Link href="/bantuan">Syarat</Link> dan{" "}
              <Link href="/bantuan">Privasi</Link>.
            </p>
          </>
        )}
      </section>
    </div>
  );
}
