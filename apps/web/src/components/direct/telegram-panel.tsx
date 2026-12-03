"use client";

import { useCallback, useEffect, useState } from "react";
import { useApi } from "@/lib/use-api";

interface Status {
  available: boolean;
  linked: boolean;
}

/** Late-payment reminders on Telegram: link the chat, or stop them. Hidden until the bot is set up. */
export function TelegramPanel({
  explainMissing = false,
}: {
  /** On the account page: say so when reminders are not set up, instead of showing nothing. */
  explainMissing?: boolean;
}) {
  const call = useApi();
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      call<Status>("/me/telegram")
        .then(setStatus)
        .catch(() => setStatus(null)),
    [call],
  );
  useEffect(() => {
    void load();
    // Coming back from Telegram: check whether the link went through.
    window.addEventListener("focus", load);
    return () => window.removeEventListener("focus", load);
  }, [load]);

  if (status && !status.available && explainMissing) {
    return (
      <section className="task" aria-labelledby="telegram">
        <h2 id="telegram">Pengingat lewat Telegram</h2>
        <p className="muted">Pengingat Telegram belum tersedia saat ini.</p>
      </section>
    );
  }
  if (!status?.available) return null;

  const act = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Gagal. Coba lagi.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="task" aria-labelledby="telegram">
      <h2 id="telegram">Pengingat lewat Telegram</h2>
      {status.linked ? (
        <>
          <p className="muted">
            Aktif. Kamu dapat pesan di Telegram kalau ada cicilan yang telat.
          </p>
          <button
            type="button"
            className="button block"
            disabled={busy}
            onClick={() =>
              act(async () => {
                await call("/me/telegram", { method: "DELETE" });
                await load();
              })
            }
          >
            Matikan pengingat
          </button>
        </>
      ) : (
        <>
          <p className="muted">
            Kami kirim pesan Telegram kalau ada cicilan yang telat, supaya denda
            tidak terus bertambah.
          </p>
          <button
            type="button"
            className="button primary block"
            disabled={busy}
            onClick={() =>
              act(async () => {
                const { url } = await call<{ url: string }>(
                  "/me/telegram/link",
                  { method: "POST" },
                );
                window.open(url, "_blank", "noopener");
              })
            }
          >
            Hubungkan Telegram
          </button>
          <p className="muted small">
            Telegram akan terbuka. Tekan Start di sana, lalu kembali ke halaman
            ini.
          </p>
        </>
      )}
      {error ? (
        <p className="notice error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
