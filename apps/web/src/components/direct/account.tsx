"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { useEffect, useState } from "react";
import { Ikon } from "@/components/d/ikon";
import { Layar } from "@/components/d/layar";
import { Sakelar, useGerakKurang, useTema } from "@/components/d/tema";
import { useApi } from "@/lib/use-api";
import { Loading } from "../loading";
import { SignIn } from "./sign-in";
import { TelegramPanel } from "./telegram-panel";

const IDENTITAS = {
  verified: { kata: "Sudah dicek", chip: "c-r" },
  pending: { kata: "Belum selesai", chip: "c-d" },
  failed: { kata: "Perlu diulang", chip: "c-t" },
} as const;

/** Account: who you are, reminders, how the app looks, sign out (design Peminjam-Akun). */
export function Account() {
  const { ready, authenticated } = usePrivy();
  if (ready && !authenticated) return <SignIn side="borrower" />;
  return (
    <Layar judul="Akun" sub="Atur pengingat dan tampilan aplikasi.">
      {ready ? <Isi /> : <Loading label="Menyiapkan…" />}
    </Layar>
  );
}

function Isi() {
  const { logout, user } = usePrivy();
  const call = useApi();
  const [tema, gantiTema] = useTema();
  const [gerakKurang, gantiGerak] = useGerakKurang();
  const [identitas, setIdentitas] = useState<keyof typeof IDENTITAS | null>(
    null,
  );
  useEffect(() => {
    call<{ status: keyof typeof IDENTITAS }>("/identity")
      .then((value) => setIdentitas(value.status))
      .catch(() => setIdentitas(null));
  }, [call]);

  const nama =
    user?.google?.name ??
    user?.email?.address ??
    user?.google?.email ??
    user?.phone?.number ??
    null;

  return (
    <>
      <section className="kartu p" aria-label="Data diri">
        {nama ? (
          <div className="li">
            <span className="ico l" aria-hidden="true">
              <Ikon nama="orang" />
            </span>
            <span className="t">
              <b>{nama}</b>
              <span>Akun yang dipakai untuk masuk</span>
            </span>
          </div>
        ) : null}
        <div className="li">
          <span className="ico r" aria-hidden="true">
            <Ikon nama="tameng" />
          </span>
          <span className="t">
            <b>Cek identitas</b>
            <span>KTP dan wajah, sekali saja</span>
          </span>
          {identitas ? (
            <span className={`chip ${IDENTITAS[identitas].chip}`}>
              {IDENTITAS[identitas].kata}
            </span>
          ) : null}
        </div>
      </section>

      <TelegramPanel explainMissing />

      <section className="kartu p" aria-labelledby="tampilan">
        <h2 id="tampilan" className="j4 j">
          Tampilan
        </h2>
        <div className="li">
          <span className="ico" aria-hidden="true">
            <Ikon nama="bulan" />
          </span>
          <span className="t">
            <b>Mode gelap</b>
            <span>Lebih nyaman di malam hari</span>
          </span>
          <Sakelar
            nyala={tema === "gelap"}
            onGanti={gantiTema}
            label="Mode gelap"
          />
        </div>
        <div className="li">
          <span className="ico" aria-hidden="true">
            <Ikon nama="bergerak" />
          </span>
          <span className="t">
            <b>Kurangi gerak dan hiasan</b>
            <span>Awan dan kartu tidak bergerak</span>
          </span>
          <Sakelar
            nyala={gerakKurang}
            onGanti={gantiGerak}
            label="Kurangi gerak dan hiasan"
          />
        </div>
      </section>

      <section className="kartu p" aria-label="Lainnya">
        <Link className="li" href="/bantuan">
          <span className="ico l" aria-hidden="true">
            <Ikon nama="tanya" />
          </span>
          <span className="t">
            <b>Bantuan</b>
            <span>Denda, saldo, faktur, dan lainnya</span>
          </span>
          <Ikon nama="lanjut" />
        </Link>
        <button type="button" className="li" onClick={() => logout()}>
          <span className="ico t" aria-hidden="true">
            <Ikon nama="keluar" />
          </span>
          <span className="t">
            <b>Keluar</b>
            <span>Masuk lagi kapan saja</span>
          </span>
        </button>
      </section>
    </>
  );
}
