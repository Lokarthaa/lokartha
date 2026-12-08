"use client";

import { useLogin, usePrivy } from "@privy-io/react-auth";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { LOGIN_METHODS } from "@/components/direct/sign-in";
import { useNamaPendek } from "@/lib/nama-pendek";
import { peranTersimpan } from "@/lib/peran-akun";
import { type PeranAkun, RUMAH } from "@/lib/peran-rumah";

/** Privy reports a closed window with this code; it is not an error. */
const batal = (error: unknown): boolean =>
  /exited_auth_flow|user_exited|closed/i.test(String(error));

interface Props {
  className: string;
  /** Runs before the window opens, e.g. to close the menu sheet. */
  onSebelum?: () => void;
  /**
   * The side of the account signed in on this browser, read by the server
   * from its cookie, so the profile chip shows from the first paint.
   */
  peran?: PeranAkun | null;
}

const tujuan = (peran: PeranAkun | null | undefined): string =>
  peran ? RUMAH[peran] : "/mulai";

/** The chip a signed-in person sees: their initial and name, straight to their home. */
function ChipAkun({
  peran,
  nama,
  huruf,
  onSebelum,
}: {
  peran: PeranAkun | null | undefined;
  nama: string;
  huruf: string;
  onSebelum?: () => void;
}) {
  return (
    <a
      className="lp-akun"
      href={tujuan(peran)}
      data-peran={peran ?? undefined}
      onClick={onSebelum}
    >
      <span aria-hidden="true">{huruf}</span>
      {nama}
    </a>
  );
}

/**
 * "Masuk" on the landing. Someone signed in stays on the landing page, and
 * sees their own chip instead: one tap takes them into their home. Signed
 * out, it opens the Privy window right here and goes on to /mulai.
 *
 * The server render (and the landing test) has no Privy provider, so until
 * the page is running in the browser this is a plain link.
 */
export function TombolMasuk(props: Props) {
  const t = useT();
  const [hidup, setHidup] = useState(false);
  useEffect(() => setHidup(true), []);
  if (!hidup) {
    return props.peran ? (
      <ChipAkun
        peran={props.peran}
        nama={t("Akunku", "My account")}
        huruf="•"
      />
    ) : (
      <a className={props.className} href="/mulai">
        Masuk
      </a>
    );
  }
  return <TombolPrivy {...props} />;
}

function TombolPrivy({ className, onSebelum, peran: peranAwal }: Props) {
  const t = useT();
  const { ready, authenticated } = usePrivy();
  const saya = useNamaPendek();
  const diminta = useRef(false);
  const [buka, setBuka] = useState(false);
  const [peran, setPeran] = useState(peranAwal ?? null);
  useEffect(() => setPeran(peranTersimpan() ?? peranAwal ?? null), [peranAwal]);
  const { login } = useLogin({
    onComplete: () => {
      if (!diminta.current) return;
      diminta.current = false;
      window.location.assign("/mulai");
    },
    onError: (error) => {
      diminta.current = false;
      setBuka(false);
      if (!batal(error)) window.location.assign("/mulai");
    },
  });

  // Signed in (or, before Privy loads, a side remembered on this browser).
  if (authenticated || (!ready && peran)) {
    return (
      <ChipAkun
        peran={peran}
        nama={saya?.nama || t("Akunku", "My account")}
        huruf={saya?.huruf ?? "•"}
        onSebelum={onSebelum}
      />
    );
  }

  const masuk = () => {
    onSebelum?.();
    diminta.current = true;
    setBuka(true);
    // Every way in, so both borrowers and funders can come back from here.
    login({ loginMethods: [...LOGIN_METHODS.lender] });
  };

  return (
    <button
      type="button"
      className={className}
      onClick={masuk}
      disabled={!ready || buka}
      aria-busy={buka}
    >
      {buka ? t("Membuka…", "Opening…") : t("Masuk", "Sign in")}
    </button>
  );
}
