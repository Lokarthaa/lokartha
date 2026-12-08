"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useEffect, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { Ikon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
import { Sakelar, useGerakKurang, useTema } from "@/components/d/tema";
import type { PayoutAccountView } from "@/lib/api";
import { lupakanPeran } from "@/lib/peran-akun";
import { useApi } from "@/lib/use-api";
import { Loading } from "../loading";
import { Gerbang } from "./pilih-peran";
import type { Status as TelegramStatus } from "./telegram-panel";

const IDENTITAS = {
  verified: { id: "Lolos", en: "Passed" },
  pending: { id: "Belum selesai", en: "Not finished" },
  failed: { id: "Perlu diulang", en: "Needs another try" },
} as const;

/** Account (design Peminjam-Akun and Pendana-Akun). */
export function Account() {
  const t = useT();
  const { ready } = usePrivy();
  if (!ready) {
    return (
      <Layar judul={t("Akun", "Account")} hias="kilau">
        <Loading label={t("Menyiapkan…", "Getting ready…")} />
      </Layar>
    );
  }
  return (
    <Gerbang peran="semua">
      {(peran) => <IsiAkun pendana={peran === "lender"} />}
    </Gerbang>
  );
}

function IsiAkun({ pendana }: { pendana: boolean }) {
  const t = useT();
  const { ready, user } = usePrivy();
  const nama = user?.google?.name ?? null;
  const surel =
    user?.email?.address ?? user?.google?.email ?? user?.phone?.number ?? null;
  const huruf = (nama ?? surel ?? "?").trim().charAt(0).toUpperCase();
  return (
    <Layar
      peran={pendana ? "pendana" : "peminjam"}
      judul={t("Akun", "Account")}
      hias={pendana ? "pesawat" : "kilau"}
      polos
      railKiri
      rail={
        ready ? (
          <div className="kartu dk-saja rail-profil">
            <span className={pendana ? "akun-inisial dana" : "akun-inisial"}>
              {huruf}
            </span>
            <p className="b j4">{nama ?? surel ?? "Akunmu"}</p>
            {nama && surel ? (
              <p className="k redup">{samarkan(surel)}</p>
            ) : null}
            <span className={pendana ? "chip c-d" : "chip c-l"}>
              {pendana ? t("Pendana", "Lender") : t("Peminjam", "Borrower")}
            </span>
          </div>
        ) : undefined
      }
      atas={
        ready ? (
          <div className="akun-profil">
            <span className={pendana ? "akun-inisial dana" : "akun-inisial"}>
              {huruf}
            </span>
            <div>
              <p className="b akun-nama">{nama ?? surel ?? "Akunmu"}</p>
              <p className="k akun-surel">
                {nama && surel ? `${samarkan(surel)} · ` : ""}
                {pendana ? t("Pendana", "Lender") : t("Peminjam", "Borrower")}
              </p>
            </div>
          </div>
        ) : null
      }
    >
      {ready ? (
        <Isi pendana={pendana} />
      ) : (
        <Loading label={t("Menyiapkan…", "Getting ready…")} />
      )}
    </Layar>
  );
}

/** sari.wulandari@gmail.com → sari••••@gmail.com, as the design shows it. */
function samarkan(surel: string): string {
  const at = surel.indexOf("@");
  if (at < 0) return surel.length > 6 ? `${surel.slice(0, -4)}••••` : surel;
  return `${surel.slice(0, Math.min(4, at))}••••${surel.slice(at)}`;
}

function Isi({ pendana }: { pendana: boolean }) {
  const t = useT();
  const { logout } = usePrivy();
  const call = useApi();
  const [tema, gantiTema] = useTema();
  const [gerakKurang, gantiGerak] = useGerakKurang();
  const [identitas, setIdentitas] = useState<keyof typeof IDENTITAS | null>(
    null,
  );
  const [rekening, setRekening] = useState<PayoutAccountView | null>(null);
  const [telegram, setTelegram] = useState<TelegramStatus | null>(null);
  const [tgSibuk, setTgSibuk] = useState(false);
  const [tgGagal, setTgGagal] = useState<string | null>(null);

  useEffect(() => {
    call<{ status: keyof typeof IDENTITAS }>("/identity")
      .then((value) => setIdentitas(value.status))
      .catch(() => setIdentitas(null));
    call<PayoutAccountView | null>("/me/payout-account")
      .then((value) =>
        setRekening(value && "accountLast4" in value ? value : null),
      )
      .catch(() => setRekening(null));
    call<TelegramStatus>("/me/telegram")
      .then(setTelegram)
      .catch(() => setTelegram(null));
  }, [call]);

  const tgNyala = !!telegram?.linked;
  const gantiTelegram = async () => {
    if (!telegram?.available) return;
    setTgSibuk(true);
    setTgGagal(null);
    try {
      if (telegram.linked) {
        await call("/me/telegram", { method: "DELETE" });
        setTelegram({ ...telegram, linked: false });
      } else {
        const { url } = await call<{ url: string }>("/me/telegram/link", {
          method: "POST",
        });
        window.open(url, "_blank", "noopener");
        const cek = () => {
          call<TelegramStatus>("/me/telegram")
            .then(setTelegram)
            .catch(() => {});
          window.removeEventListener("focus", cek);
        };
        window.addEventListener("focus", cek);
      }
    } catch {
      setTgGagal(
        t(
          "Belum bisa mengubah pengingat. Coba lagi sebentar.",
          "Couldn't change reminders. Try again in a moment.",
        ),
      );
    } finally {
      setTgSibuk(false);
    }
  };

  const rekeningBaris = rekening
    ? t(
        `Rekening ••••${rekening.accountLast4} · atas nama ${rekening.accountHolder}`,
        `Account ••••${rekening.accountLast4} · in the name of ${rekening.accountHolder}`,
      )
    : t("Belum diisi", "Not filled in yet");

  const barisTelegram = (
    <div className="li">
      <span className={pendana ? "ico d" : "ico l"} aria-hidden="true">
        <Ikon nama="telegram" />
      </span>
      <span className="t">
        <b>
          {pendana
            ? t("Kabar lewat Telegram", "Updates on Telegram")
            : t("Pengingat Telegram", "Telegram reminders")}
        </b>
        <span>
          {telegram && !telegram.available
            ? t("Belum tersedia saat ini", "Not available right now")
            : pendana
              ? t(
                  "Dana terkumpul, uang kembali, telat",
                  "Funded, money back, late payments",
                )
              : t(
                  "Cicilan, telat, dan dana cair",
                  "Payments, late payments, and payouts",
                )}
        </span>
      </span>
      <Sakelar
        nyala={tgNyala}
        onGanti={gantiTelegram}
        label={
          pendana
            ? t("Kabar Telegram", "Telegram updates")
            : t("Pengingat Telegram", "Telegram reminders")
        }
        disabled={tgSibuk || !telegram?.available}
      />
    </div>
  );
  const barisGelap = (
    <div className="li">
      <span className="ico n" aria-hidden="true">
        <Ikon nama="bulan" />
      </span>
      <span className="t">
        <b>{t("Mode gelap", "Dark mode")}</b>
        <span>
          {t(
            "Langit malam, lebih nyaman di tempat redup",
            "Night sky, easier in dim light",
          )}
        </span>
      </span>
      <Sakelar
        nyala={tema === "gelap"}
        onGanti={gantiTema}
        label={t("Mode gelap", "Dark mode")}
      />
    </div>
  );
  const barisGerak = (
    <div className="li">
      <span className="ico" aria-hidden="true">
        <Ikon nama="mata" />
      </span>
      <span className="t">
        <b>
          {t("Kurangi gerak dan hiasan", "Fewer movements and decorations")}
        </b>
        <span>
          {t("Awan dan kartu tidak bergerak", "Clouds and cards stay still")}
        </span>
      </span>
      <Sakelar
        nyala={gerakKurang}
        onGanti={gantiGerak}
        label={t("Kurangi gerak", "Reduce motion")}
      />
    </div>
  );
  const identitasBaris = (
    <div className="li">
      <span className="ico r" aria-hidden="true">
        <Ikon nama="tameng" />
      </span>
      <span className="t">
        <b>{t("Cek identitas", "ID check")}</b>
        <span>
          {identitas
            ? t(IDENTITAS[identitas])
            : t(t("Memuat…", "Loading…"), "Loading…")}
        </span>
      </span>
      {identitas === "verified" ? null : (
        <Link
          className="akun-panah"
          href={pendana ? "/lend" : "/beranda"}
          aria-label={t("Selesaikan cek identitas", "Finish the ID check")}
        >
          <Ikon nama="lanjut" />
        </Link>
      )}
    </div>
  );

  return (
    <>
      {pendana ? null : (
        <section
          className="kartu p akun-daftar"
          aria-label={t("Data diri", "Personal details")}
        >
          {identitasBaris}
          <div className="li">
            <span className="ico d" aria-hidden="true">
              <Ikon nama="dompet" />
            </span>
            <span className="t">
              <b>{t("Rekening tujuan dana", "Payout account")}</b>
              <span>{rekeningBaris}</span>
            </span>
          </div>
        </section>
      )}

      {pendana ? (
        <section
          className="kartu p akun-daftar"
          aria-label={t("Data diri", "Personal details")}
        >
          {identitasBaris}
          <Link className="li" href="/saldo">
            <span className="ico l" aria-hidden="true">
              <Ikon nama="bank" />
            </span>
            <span className="t">
              <b>{t("Rekening tarik", "Withdrawal account")}</b>
              <span>
                {rekening
                  ? t(
                      `••••${rekening.accountLast4} · atas nama ${rekening.accountHolder}`,
                      `••••${rekening.accountLast4} · in the name of ${rekening.accountHolder}`,
                    )
                  : t(
                      "Diisi saat menarik saldo",
                      "Filled in when you withdraw",
                    )}
              </span>
            </span>
            <Ikon nama="lanjut" />
          </Link>
          {barisGelap}
          {barisTelegram}
        </section>
      ) : (
        <section className="kartu p akun-daftar" aria-label="Pengaturan">
          {barisTelegram}
          {barisGelap}
          {barisGerak}
        </section>
      )}
      {tgGagal ? (
        <p className="notice error" role="alert">
          {tgGagal}
        </p>
      ) : null}

      <section className="kartu p akun-daftar" aria-label="Lainnya">
        <Link className="li" href="/bantuan">
          <span className="ico" aria-hidden="true">
            <Ikon nama="tanya" />
          </span>
          <span className="t">
            <b>{t("Bantuan", "Help")}</b>
          </span>
          <Ikon nama="lanjut" />
        </Link>
        <Link className="li" href="/bantuan">
          <span className="ico" aria-hidden="true">
            <Ikon nama="dokumen" />
          </span>
          <span className="t">
            <b>{t("Syarat, Privasi, Risiko", "Terms, Privacy, Risks")}</b>
          </span>
          <Ikon nama="lanjut" />
        </Link>
        <button
          type="button"
          className="li"
          onClick={() => {
            lupakanPeran();
            // Signed out, back to the landing page, not the side picker.
            void logout().finally(() => window.location.replace("/"));
          }}
        >
          <span className="ico" aria-hidden="true">
            <Ikon nama="keluar" />
          </span>
          <span className="t">
            <b>{t("Keluar", "Sign out")}</b>
          </span>
        </button>
      </section>
      {pendana ? null : (
        <p className="k redup akun-catatan">
          {t(
            "Hapus akun bisa dilakukan setelah semua pinjaman lunas.",
            "You can delete your account once every loan is paid off.",
          )}
        </p>
      )}
    </>
  );
}
