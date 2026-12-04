"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
import { Sakelar, useGerakKurang, useTema } from "@/components/d/tema";
import type { PayoutAccountView } from "@/lib/api";
import { useApi } from "@/lib/use-api";
import { Loading } from "../loading";
import { Gerbang } from "./pilih-peran";
import type { Status as TelegramStatus } from "./telegram-panel";

const IDENTITAS = {
  verified: "Lolos",
  pending: "Belum selesai",
  failed: "Perlu diulang",
} as const;

/** Account (design Peminjam-Akun and Pendana-Akun). */
export function Account() {
  const { ready } = usePrivy();
  if (!ready) {
    return (
      <Layar judul="Akun" hias="kilau">
        <Loading label="Menyiapkan…" />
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
  const { ready, user } = usePrivy();
  const nama = user?.google?.name ?? null;
  const surel =
    user?.email?.address ?? user?.google?.email ?? user?.phone?.number ?? null;
  const huruf = (nama ?? surel ?? "?").trim().charAt(0).toUpperCase();
  return (
    <Layar
      peran={pendana ? "pendana" : "peminjam"}
      judul="Akun"
      hias={pendana ? "pesawat" : "kilau"}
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
                {pendana ? "Pendana" : "Peminjam"}
              </p>
            </div>
          </div>
        ) : null
      }
    >
      {ready ? <Isi pendana={pendana} /> : <Loading label="Menyiapkan…" />}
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
      setTgGagal("Belum bisa mengubah pengingat. Coba lagi sebentar.");
    } finally {
      setTgSibuk(false);
    }
  };

  const rekeningBaris = rekening
    ? `Rekening ••••${rekening.accountLast4} · atas nama ${rekening.accountHolder}`
    : "Belum diisi";

  const barisTelegram = (
    <div className="li">
      <span className={pendana ? "ico d" : "ico l"} aria-hidden="true">
        <Ikon nama="telegram" />
      </span>
      <span className="t">
        <b>{pendana ? "Kabar lewat Telegram" : "Pengingat Telegram"}</b>
        <span>
          {telegram && !telegram.available
            ? "Belum tersedia saat ini"
            : pendana
              ? "Dana terkumpul, uang kembali, telat"
              : "Cicilan, telat, dan dana cair"}
        </span>
      </span>
      <Sakelar
        nyala={tgNyala}
        onGanti={gantiTelegram}
        label={pendana ? "Kabar Telegram" : "Pengingat Telegram"}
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
        <b>Mode gelap</b>
        <span>Langit malam, lebih nyaman di tempat redup</span>
      </span>
      <Sakelar
        nyala={tema === "gelap"}
        onGanti={gantiTema}
        label="Mode gelap"
      />
    </div>
  );
  const barisGerak = (
    <div className="li">
      <span className="ico" aria-hidden="true">
        <Ikon nama="mata" />
      </span>
      <span className="t">
        <b>Kurangi gerak dan hiasan</b>
        <span>Awan dan kartu tidak bergerak</span>
      </span>
      <Sakelar nyala={gerakKurang} onGanti={gantiGerak} label="Kurangi gerak" />
    </div>
  );
  const identitasBaris = (
    <div className="li">
      <span className="ico r" aria-hidden="true">
        <Ikon nama="tameng" />
      </span>
      <span className="t">
        <b>Cek identitas</b>
        <span>{identitas ? IDENTITAS[identitas] : "Memuat…"}</span>
      </span>
      {identitas === "verified" ? null : (
        <Link
          className="akun-panah"
          href={pendana ? "/lend" : "/apply"}
          aria-label="Selesaikan cek identitas"
        >
          <Ikon nama="lanjut" />
        </Link>
      )}
    </div>
  );

  return (
    <>
      {pendana ? null : (
        <section className="kartu p akun-daftar" aria-label="Data diri">
          {identitasBaris}
          <div className="li">
            <span className="ico d" aria-hidden="true">
              <Ikon nama="dompet" />
            </span>
            <span className="t">
              <b>Rekening tujuan dana</b>
              <span>{rekeningBaris}</span>
            </span>
          </div>
        </section>
      )}

      {pendana ? (
        <section className="kartu p akun-daftar" aria-label="Data diri">
          {identitasBaris}
          <Link className="li" href="/saldo">
            <span className="ico l" aria-hidden="true">
              <Ikon nama="bank" />
            </span>
            <span className="t">
              <b>Rekening tarik</b>
              <span>
                {rekening
                  ? `••••${rekening.accountLast4} · atas nama ${rekening.accountHolder}`
                  : "Diisi saat menarik saldo"}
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
            <b>Bantuan</b>
          </span>
          <Ikon nama="lanjut" />
        </Link>
        <Link className="li" href="/bantuan">
          <span className="ico" aria-hidden="true">
            <Ikon nama="dokumen" />
          </span>
          <span className="t">
            <b>Syarat, Privasi, Risiko</b>
          </span>
          <Ikon nama="lanjut" />
        </Link>
        <button type="button" className="li" onClick={() => logout()}>
          <span className="ico" aria-hidden="true">
            <Ikon nama="keluar" />
          </span>
          <span className="t">
            <b>Keluar</b>
          </span>
        </button>
      </section>
      {pendana ? null : (
        <p className="k redup akun-catatan">
          Hapus akun bisa dilakukan setelah semua pinjaman lunas.
        </p>
      )}
    </>
  );
}
