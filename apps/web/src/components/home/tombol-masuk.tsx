"use client";

import { useLogin, usePrivy } from "@privy-io/react-auth";
import { useEffect, useRef, useState } from "react";
import { useT } from "@/components/d/bahasa";
import { LOGIN_METHODS } from "@/components/direct/sign-in";

/** Privy reports a closed window with this code; it is not an error. */
const batal = (error: unknown): boolean =>
  /exited_auth_flow|user_exited|closed/i.test(String(error));

/**
 * "Masuk" on the landing: opens the Privy window right here, then goes on to
 * /mulai, which sends a signed-in person to their dashboard (or asks for a
 * side first if they have none). Already signed in, it goes there directly.
 */
interface Props {
  className: string;
  /** Runs before the window opens, e.g. to close the menu sheet. */
  onSebelum?: () => void;
}

/**
 * The server render (and the landing test) has no Privy provider, so until the page is
 * running in the browser this is a plain link to /mulai.
 */
export function TombolMasuk(props: Props) {
  const [hidup, setHidup] = useState(false);
  useEffect(() => setHidup(true), []);
  if (!hidup) {
    return (
      <a className={props.className} href="/mulai">
        Masuk
      </a>
    );
  }
  return <TombolPrivy {...props} />;
}

function TombolPrivy({ className, onSebelum }: Props) {
  const t = useT();
  const { ready, authenticated } = usePrivy();
  const diminta = useRef(false);
  const [buka, setBuka] = useState(false);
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

  const masuk = () => {
    onSebelum?.();
    if (authenticated) {
      window.location.assign("/mulai");
      return;
    }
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
      {authenticated
        ? t("Buka akun", "Open account")
        : buka
          ? t("Membuka…", "Opening…")
          : t("Masuk", "Sign in")}
    </button>
  );
}
