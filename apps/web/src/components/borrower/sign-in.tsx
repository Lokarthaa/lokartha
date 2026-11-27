"use client";

import { usePrivy } from "@privy-io/react-auth";

export function SignInScreen() {
  const { login } = usePrivy();
  return (
    <section className="task">
      <h1>Pinjaman modal usaha</h1>
      <p className="muted">
        Rp2 juta sampai Rp150 juta lewat koperasi, tanpa jaminan sertifikat.
        Bunga 9–12% per tahun.
      </p>
      <button type="button" className="button primary block" onClick={login}>
        Masuk atau daftar
      </button>
      <p className="muted small">
        Pakai akun Google, email, atau nomor HP. Tidak perlu membuat kata sandi.
      </p>
    </section>
  );
}
