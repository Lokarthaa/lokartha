"use client";

import { useLogin } from "@privy-io/react-auth";
import { useEffect, useState } from "react";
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
    <section className="masuk">
      <div className="masuk-isi">
        <h1>Masuk</h1>
        <p className="muted">{HINT[side]}</p>
        {context ? <p>{context}</p> : null}
        {carried ? (
          <p>
            Kamu mau cek pinjaman {formatRupiah(carried.amount)} untuk{" "}
            {carried.weeks} minggu.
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
        >
          {phase === "opening"
            ? "Membuka halaman masuk"
            : phase === "failed"
              ? "Coba lagi"
              : "Masuk"}
        </button>
      </div>
    </section>
  );
}
