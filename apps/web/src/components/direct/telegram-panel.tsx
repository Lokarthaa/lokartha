"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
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
  const t = useT();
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
        <h2 id="telegram">
          {t("Pengingat lewat Telegram", "Reminders on Telegram")}
        </h2>
        <p className="muted">
          {t(
            "Pengingat Telegram belum tersedia saat ini.",
            "Telegram reminders aren't available right now.",
          )}
        </p>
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
      setError(
        e instanceof Error
          ? e.message
          : t("Gagal. Coba lagi.", "Failed. Try again."),
      );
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
          {t("Pengingat lewat Telegram", "Reminders on Telegram")}
        </h2>
        <span className={status.linked ? "chip c-r" : "chip"}>
          {status.linked ? t("Aktif", "On") : t("Boleh dilewati", "Optional")}
        </span>
      </div>
      <div className="tg-pratinjau" aria-hidden="true">
        <span className="ico l">
          <Ikon nama="telegram" />
        </span>
        <p className="tg-gelembung">
          {t(
            "Halo, pinjaman usahamu sudah telat 1 hari. Bayar sekarang supaya denda tidak terus bertambah.",
            "Hi, your business loan payment is 1 day late. Pay now so the late fee stops growing.",
          )}
        </p>
      </div>
      <ul className="tg-aturan">
        <li>
          <Ikon nama="lonceng" />
          {t(
            "Kalau cicilan telat: satu pesan tiap hari, selama 7 hari pertama.",
            "If a payment is late: one message a day, for the first 7 days.",
          )}
        </li>
        <li>
          <Ikon nama="tameng" />
          {t(
            "Hanya pengingat. Lokartha tidak bisa membaca chat Telegram-mu.",
            "Reminders only. Lokartha can't read your Telegram chats.",
          )}
        </li>
      </ul>
      {status.linked ? (
        <>
          <p className="muted">
            {t(
              "Aktif. Kamu dapat pesan di Telegram kalau ada cicilan yang telat.",
              "On. You'll get a Telegram message if a payment is late.",
            )}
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
            {t("Matikan pengingat", "Turn off reminders")}
          </button>
        </>
      ) : (
        <>
          <p className="muted">
            {t(
              "Kami kirim pesan Telegram kalau ada cicilan yang telat, supaya denda tidak terus bertambah.",
              "We send a Telegram message if a payment is late, so the late fee doesn't keep growing.",
            )}
          </p>
          <button
            type="button"
            className="button primary block"
            disabled={busy}
            onClick={sambung}
          >
            {t("Hubungkan Telegram", "Connect Telegram")}
          </button>
          <p className="muted small">
            {t(
              "Telegram akan terbuka. Tekan Start di sana, lalu kembali ke halaman ini.",
              "Telegram will open. Tap Start there, then come back to this page.",
            )}
          </p>
          {onLewati ? (
            <button type="button" className="link" onClick={onLewati}>
              {t("Lewati", "Skip")}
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
