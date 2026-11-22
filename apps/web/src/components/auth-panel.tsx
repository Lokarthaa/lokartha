"use client";

import { usePrivy } from "@privy-io/react-auth";

function shorten(address: string) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function AuthPanel() {
  const { ready, authenticated, user, login, logout } = usePrivy();

  if (!ready) return <p className="muted">Memuat…</p>;

  if (!authenticated) {
    return (
      <div className="panel">
        <h2>Masuk</h2>
        <p className="muted">
          Masuk dengan Google, email, atau SMS. Dompet dibuat otomatis, tanpa
          frasa pemulihan.
        </p>
        <button type="button" className="button primary" onClick={login}>
          Masuk
        </button>
      </div>
    );
  }

  const signer = user?.wallet?.address;
  const account = user?.smartWallet?.address;
  const label =
    user?.google?.email ??
    user?.email?.address ??
    user?.phone?.number ??
    user?.id;

  return (
    <div className="panel">
      <h2>Kamu sudah masuk</h2>
      <dl className="facts">
        <dt>Akun</dt>
        <dd>{label}</dd>
        <dt>Dompet</dt>
        <dd>
          {account ? (
            <code title={account}>{shorten(account)}</code>
          ) : (
            <span className="muted">
              Smart wallet belum aktif. Aktifkan di Privy Dashboard › Wallet
              infrastructure › Smart wallets.
            </span>
          )}
        </dd>
        <dt>ID akun</dt>
        <dd>
          <code>{user?.id}</code>
        </dd>
        <dt>Penanda tangan</dt>
        <dd>
          {signer ? (
            <code title={signer}>{shorten(signer)}</code>
          ) : (
            "Sedang dibuat…"
          )}
        </dd>
      </dl>
      <button type="button" className="button" onClick={logout}>
        Keluar
      </button>
    </div>
  );
}
