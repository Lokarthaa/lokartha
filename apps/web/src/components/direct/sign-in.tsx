"use client";

import { usePrivy } from "@privy-io/react-auth";

/** Borrowers sign in without a wallet; lenders may also use their own wallet. */
export const LOGIN_METHODS = {
  borrower: ["google", "email", "sms"],
  lender: ["wallet", "google", "email", "sms"],
  buyer: ["google", "email", "sms"],
} as const;

const COPY = {
  borrower: {
    title: "Pinjam modal usaha",
    body: "Rp2 juta sampai Rp25 juta, dicicil tiap minggu. Bunga 9–12% per tahun sesuai penilaian, tanpa jaminan.",
    button: "Masuk untuk mengajukan",
    hint: "Pakai akun Google, email, atau nomor HP. Tidak perlu membuat kata sandi.",
  },
  buyer: {
    title: "Konfirmasi faktur",
    body: "Penjual memintamu membenarkan sebuah faktur. Masuk dulu supaya jawabanmu tercatat atas namamu.",
    button: "Masuk untuk melihat faktur",
    hint: "Pakai akun Google, email, atau nomor HP.",
  },
  lender: {
    title: "Danai usaha kecil",
    body: "Pilih usaha yang sudah dinilai dari pemasukannya, danai, lalu terima pembayarannya kembali beserta bunga.",
    button: "Masuk untuk mendanai",
    hint: "Pakai wallet kamu, atau akun Google, email, atau nomor HP.",
  },
};

export function SignIn({ side }: { side: keyof typeof LOGIN_METHODS }) {
  const { login } = usePrivy();
  const copy = COPY[side];
  return (
    <section className="task">
      <h1>{copy.title}</h1>
      <p className="muted">{copy.body}</p>
      <button
        type="button"
        className="button primary block"
        onClick={() => login({ loginMethods: [...LOGIN_METHODS[side]] })}
      >
        {copy.button}
      </button>
      <p className="muted small">{copy.hint}</p>
    </section>
  );
}
