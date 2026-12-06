"use client";

import { usePrivy, useSignMessage } from "@privy-io/react-auth";
import { useState } from "react";
import { useT } from "@/components/d/bahasa";
import { errorMessage } from "@/lib/api";
import { useApi } from "@/lib/use-api";

/**
 * Binds the embedded wallet (the EOA signer, not the smart wallet) to the
 * Lokartha account: the API issues a challenge, the wallet signs it (EIP-191),
 * the API checks who signed. Koperasi signers need this before their pool is
 * created.
 */
export function WalletBinding({
  boundAddress,
  onBound,
}: {
  boundAddress: string | null;
  onBound: () => void;
}) {
  const t = useT();
  const { user } = usePrivy();
  const { signMessage } = useSignMessage();
  const call = useApi();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signer = user?.wallet?.address;

  if (boundAddress) {
    return (
      <p className="muted">
        Wallet terhubung: <code>{boundAddress}</code>
      </p>
    );
  }

  const bind = async () => {
    if (!signer) return;
    setBusy(true);
    setError(null);
    try {
      const { message } = await call<{ message: string }>(
        "/me/wallet/challenge",
        { body: {} },
      );
      const { signature } = await signMessage(
        { message },
        {
          address: signer,
          uiOptions: {
            title: t("Hubungkan wallet", "Link wallet"),
            description: t(
              "Tanda tangan ini membuktikan wallet ini milikmu. Gratis, tanpa transaksi.",
              "This signature proves the wallet is yours. Free, with no transaction.",
            ),
            buttonText: t("Tanda tangani", "Sign"),
          },
        },
      );
      await call("/me/wallet", { body: { address: signer, signature } });
      onBound();
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="inline-panel">
      <p className="muted">
        {t(
          "Wallet belum terhubung ke akun Lokartha. Penanda tangan koperasi wajib menghubungkannya sebelum pool dibuat.",
          "The wallet isn't linked to the Lokartha account. Cooperative signers must link it before the pool is created.",
        )}
      </p>
      <button
        type="button"
        className="button"
        disabled={busy || !signer}
        onClick={bind}
      >
        {busy
          ? t("Menunggu tanda tangan…", "Waiting for signature…")
          : signer
            ? t(t("Hubungkan wallet", "Link wallet"), "Link wallet")
            : t("Wallet sedang dibuat…", "Wallet being created…")}
      </button>
      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
