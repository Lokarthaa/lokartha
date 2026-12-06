"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useT } from "@/components/d/bahasa";

function shorten(address: string) {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

export function AuthPanel() {
  const t = useT();
  const { ready, authenticated, user, login, logout } = usePrivy();

  if (!ready) return <p className="muted">{t("Memuat…", "Loading…")}</p>;

  if (!authenticated) {
    return (
      <div className="panel">
        <h2>{t("Masuk", "Sign in")}</h2>
        <p className="muted">
          {t(
            "Masuk dengan Google, email, atau SMS. Dompet dibuat otomatis, tanpa frasa pemulihan.",
            "Sign in with Google, email, or SMS. A wallet is made for you, with no recovery phrase.",
          )}
        </p>
        <button type="button" className="button primary" onClick={login}>
          {t("Masuk", "Sign in")}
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
      <h2>{t("Kamu sudah masuk", "You're signed in")}</h2>
      <dl className="facts">
        <dt>{t("Akun", "Account")}</dt>
        <dd>{label}</dd>
        <dt>{t("Dompet", "Wallet")}</dt>
        <dd>
          {account ? (
            <code title={account}>{shorten(account)}</code>
          ) : (
            <span className="muted">
              {t(
                "Smart wallet belum aktif. Aktifkan di Privy Dashboard › Wallet infrastructure › Smart wallets.",
                "Smart wallet isn't on. Turn it on in Privy Dashboard › Wallet infrastructure › Smart wallets.",
              )}
            </span>
          )}
        </dd>
        <dt>{t("ID akun", "Account ID")}</dt>
        <dd>
          <code>{user?.id}</code>
        </dd>
        <dt>{t("Penanda tangan", "Signer")}</dt>
        <dd>
          {signer ? (
            <code title={signer}>{shorten(signer)}</code>
          ) : (
            t("Sedang dibuat…", "Being created…")
          )}
        </dd>
      </dl>
      <button type="button" className="button" onClick={logout}>
        {t("Keluar", "Sign out")}
      </button>
    </div>
  );
}
