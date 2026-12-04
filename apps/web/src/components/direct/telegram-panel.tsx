"use client";

import { useCallback, useEffect, useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { useApi } from "@/lib/use-api";

export interface Status {
  available: boolean;
  linked: boolean;
}

/** Late-payment reminders on Telegram: link the chat, or stop them. Hidden until the bot is set up. */
export function TelegramPanel({
  explainMissing = false,
  onLewati,
  onStatus,
}: {
  /** On the account page: say so when reminders are not set up, instead of showing nothing. */
  explainMissing?: boolean;
  /** While getting ready: let the borrower skip this for now. */
  onLewati?: () => void;
  /** Tells the page whether reminders exist and are linked. */
  onStatus?: (status: Status | null) => void;
}) {
  const call = useApi();
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      call<Status>("/me/telegram")
        .then((value) => {
          setStatus(value);
          onStatus?.(value);
        })
        .catch(() => {
          setStatus(null);
          onStatus?.(null);
        }),
    [call, onStatus],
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

  const sambung = () =>
    act(async () => {
      const { url } = await call<{ url: string }>("/me/telegram/link", {
        method: "POST",
      });
      window.open(url, "_blank", "noopener");
    });

  return (
    <section className="task telegram" aria-labelledby="telegram">
      <div className="bag">
        <h2 id="telegram" className="j4 j">
          Pengingat lewat Telegram
        </h2>
        <span className={status.linked ? "chip c-r" : "chip"}>
          {status.linked ? "Aktif" : "Boleh dilewati"}
        </span>
      </div>
      <div className="tg-pratinjau" aria-hidden="true">
        <span className="ico l">
          <Ikon nama="telegram" />
        </span>
        <p className="tg-gelembung">
          Halo, pinjaman usahamu sudah telat 1 hari. Bayar sekarang supaya denda
          tidak terus bertambah.
        </p>
      </div>
      <ul className="tg-aturan">
        <li>
          <Ikon nama="lonceng" />
          Kalau cicilan telat: satu pesan tiap hari, selama 7 hari pertama.
        </li>
        <li>
          <Ikon nama="tameng" />
          Hanya pengingat. Lokartha tidak bisa membaca chat Telegram-mu.
        </li>
      </ul>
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
            onClick={sambung}
          >
            Hubungkan Telegram
          </button>
          <p className="muted small">
            Telegram akan terbuka. Tekan Start di sana, lalu kembali ke halaman
            ini.
          </p>
          {onLewati ? (
            <button type="button" className="link" onClick={onLewati}>
              Lewati
            </button>
          ) : null}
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
