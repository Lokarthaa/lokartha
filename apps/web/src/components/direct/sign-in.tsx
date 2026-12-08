"use client";

import { useLogin } from "@privy-io/react-auth";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { TombolBahasa, useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { Logo } from "@/components/d/logo";
import { TombolTema } from "@/components/d/tema";
import type { Teks } from "@/lib/bahasa";
import { readCarried, tulisLama } from "@/lib/landing";
import { formatRupiah } from "@/lib/loan";

/** Borrowers and buyers sign in without a wallet; lenders may also use their own wallet. */
export const LOGIN_METHODS = {
  borrower: ["google", "email", "sms"],
  lender: ["wallet", "google", "email", "sms"],
  buyer: ["google", "email", "sms"],
} as const;

const HINT: Record<keyof typeof LOGIN_METHODS, Teks> = {
  borrower: {
    id: "Pakai akun Google, email, atau nomor HP. Tidak perlu kata sandi.",
    en: "Use your Google account, email, or phone number. No password needed.",
  },
  lender: {
    id: "Pakai wallet-mu, atau akun Google, email, atau nomor HP.",
    en: "Use your wallet, or a Google account, email, or phone number.",
  },
  buyer: {
    id: "Pakai akun Google, email, atau nomor HP. Tidak perlu kata sandi.",
    en: "Use your Google account, email, or phone number. No password needed.",
  },
};

/** A short line above the button, only where there is something real to say. */
const CONTEXT: Record<keyof typeof LOGIN_METHODS, Teks | null> = {
  borrower: null,
  lender: null,
  buyer: {
    id: "Penjual memintamu membenarkan sebuah faktur. Masuk dulu supaya jawabanmu tercatat atas namamu.",
    en: "A seller asked you to confirm an invoice. Sign in first so your answer is recorded in your name.",
  },
};

type Phase = "idle" | "opening" | "failed";

/** Privy reports a closed window with this code; it is not an error to show. */
const isCancel = (error: unknown): boolean =>
  typeof error === "string"
    ? error === "exited_auth_flow"
    : /exited_auth_flow|user_exited|closed/i.test(String(error));

export function SignIn({ side }: { side: keyof typeof LOGIN_METHODS }) {
  const t = useT();
  const [phase, setPhase] = useState<Phase>("idle");
  const { login } = useLogin({
    onError: (error) => setPhase(isCancel(error) ? "idle" : "failed"),
  });
  const [carried, setCarried] = useState<{
    amount: number;
    tenorDays: number;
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
        <TombolBahasa />
        <TombolTema />
      </div>
      <h1 className="masuk-judul j">
        {t(
          "Modal usaha, dicicil tiap minggu.",
          "Working capital, paid back weekly.",
        )}
      </h1>
      <section className="masuk-kartu" aria-labelledby="judul-masuk">
        {phase === "opening" ? (
          <div className="masuk-muat" aria-live="polite">
            <span className="masuk-putar" aria-hidden="true" />
            <p className="b">{t("Membuka halaman masuk", "Opening sign-in")}</p>
            <p className="k redup">
              {t(
                "Kalau jendela masuk tidak muncul, tutup lalu tekan lagi.",
                "If the sign-in window doesn't appear, close it and tap again.",
              )}
            </p>
            <h2 id="judul-masuk" className="visually-hidden">
              {t("Masuk", "Sign in")}
            </h2>
            <button
              type="button"
              className="button primary btn btn-lebar"
              onClick={start}
            >
              {t("Buka lagi", "Open again")}
            </button>
          </div>
        ) : (
          <>
            <div>
              <h2 id="judul-masuk" className="j j3">
                {t("Masuk", "Sign in")}
              </h2>
              <p className="redup masuk-petunjuk">{t(HINT[side])}</p>
            </div>
            {context ? <p>{t(context)}</p> : null}
            {carried ? (
              <div className="info">
                <Ikon nama="info" />
                <span>
                  {t(
                    `Kamu mau cek pinjaman ${formatRupiah(carried.amount)} untuk ${tulisLama(carried.tenorDays, "id")}.`,
                    `You want to check a loan of ${formatRupiah(carried.amount)} over ${tulisLama(carried.tenorDays, "en")}.`,
                  )}
                </span>
              </div>
            ) : null}
            {phase === "failed" ? (
              <p className="notice error" role="alert">
                {t(
                  "Belum bisa masuk. Coba lagi sebentar.",
                  "Couldn't sign in. Try again in a moment.",
                )}
              </p>
            ) : null}
            <button
              type="button"
              className="button primary btn btn-lebar"
              onClick={start}
            >
              <Ikon nama="orang" />
              {phase === "failed"
                ? t("Coba lagi", "Try again")
                : t(t("Masuk", "Sign in"), "Sign in")}
            </button>
            <p className="kk redup masuk-syarat">
              {t(
                "Dengan masuk, kamu setuju dengan",
                "By signing in, you agree to the",
              )}{" "}
              <Link href="/bantuan">{t("Syarat", "Terms")}</Link>{" "}
              {t("dan", "and")}{" "}
              <Link href="/bantuan">{t("Privasi", "Privacy")}</Link>.
            </p>
          </>
        )}
      </section>
    </div>
  );
}
