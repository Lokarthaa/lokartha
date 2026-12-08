"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import { ApiError, api } from "./api";
import { bacaPeran, KUKI_PERAN, type PeranAkun, RUMAH } from "./peran-rumah";
import { lupakanTerakhir } from "./terakhir";
import { lupakanToken } from "./token-cepat";

export { type PeranAkun, RUMAH };

export const NAMA_PERAN: Record<PeranAkun, string> = {
  borrower: "Peminjam",
  lender: "Pendana",
};

export const NAMA_PERAN_EN: Record<PeranAkun, string> = {
  borrower: "borrower",
  lender: "lender",
};

/** The side picked on the sign-in page, waiting for the account to exist. */
const KUNCI_TUNDA = "lokartha-peran-tunda";

export function simpanPeranTunda(peran: PeranAkun): void {
  try {
    sessionStorage.setItem(KUNCI_TUNDA, peran);
  } catch {
    // Private mode: the picker asks again after sign-in.
  }
}

function ambilPeranTunda(): PeranAkun | null {
  try {
    const nilai = sessionStorage.getItem(KUNCI_TUNDA);
    return nilai === "borrower" || nilai === "lender" ? nilai : null;
  } catch {
    return null;
  }
}

function hapusPeranTunda(): void {
  try {
    sessionStorage.removeItem(KUNCI_TUNDA);
  } catch {
    // Nothing to clear.
  }
}

/** The side last seen on this browser, so pages open without waiting for /me. */
const KUNCI_PERAN = "lokartha.peran";
const SEBULAN = 30 * 86_400;

export function peranTersimpan(): PeranAkun | null {
  try {
    return bacaPeran(localStorage.getItem(KUNCI_PERAN));
  } catch {
    return null;
  }
}

function simpanPeran(peran: PeranAkun | null): void {
  try {
    if (peran) localStorage.setItem(KUNCI_PERAN, peran);
    else localStorage.removeItem(KUNCI_PERAN);
  } catch {
    // Without storage every page asks the server, as before.
  }
  // biome-ignore lint/suspicious/noDocumentCookie: a plain hint cookie, read by the landing page
  document.cookie = peran
    ? `${KUKI_PERAN}=${peran}; path=/; max-age=${SEBULAN}; samesite=lax`
    : `${KUKI_PERAN}=; path=/; max-age=0; samesite=lax`;
}

/** Forgets the side on this browser; call it when signing out. */
export function lupakanPeran(): void {
  simpanPeran(null);
  lupakanToken();
  lupakanTerakhir();
}

/**
 * Whether Privy keeps a session on this browser. Without one nobody is signed
 * in, so a page can say so at once instead of waiting for Privy to load.
 */
function adaSesi(): boolean {
  try {
    return (
      localStorage.getItem("privy:refresh_token") !== null ||
      localStorage.getItem("privy:token") !== null
    );
  } catch {
    return true;
  }
}

const useAwal = typeof window === "undefined" ? useEffect : useLayoutEffect;

export type StatusPeran =
  | { status: "memuat" }
  | { status: "keluar" }
  | { status: "belum" }
  | { status: "bentrok"; dipilih: PeranAkun; terdaftar: PeranAkun }
  | { status: "gagal" }
  | { status: "siap"; peran: PeranAkun };

/**
 * The signed-in account's side. A side picked before sign-in is saved right after it;
 * when the account already has the other side, that is reported as `bentrok`.
 */
export function usePeranAkun(): StatusPeran & {
  pilih: (peran: PeranAkun) => Promise<void>;
} {
  const { ready, authenticated, getAccessToken } = usePrivy();
  const [keadaan, setKeadaanMentah] = useState<StatusPeran>({
    status: "memuat",
  });
  const setKeadaan = useCallback((baru: StatusPeran) => {
    if (baru.status === "siap") simpanPeran(baru.peran);
    else if (baru.status !== "memuat" && baru.status !== "gagal") {
      simpanPeran(null);
    }
    setKeadaanMentah(baru);
  }, []);

  const kirim = useCallback(
    async (peran: PeranAkun): Promise<StatusPeran> => {
      const token = await getAccessToken();
      if (!token) return { status: "gagal" };
      try {
        const hasil = await api<{ role: PeranAkun }>(token, "/me/role", {
          body: { role: peran },
        });
        return { status: "siap", peran: hasil.role };
      } catch (error) {
        if (error instanceof ApiError && error.code === "ROLE_TAKEN") {
          const me = await api<{ role: PeranAkun | null }>(token, "/me");
          return me.role
            ? { status: "bentrok", dipilih: peran, terdaftar: me.role }
            : { status: "gagal" };
        }
        return { status: "gagal" };
      }
    },
    [getAccessToken],
  );

  // Before Privy has loaded: no session means signed out, and a side seen
  // before opens the page at once. Privy's answer below has the last word.
  useAwal(() => {
    if (!adaSesi()) {
      setKeadaanMentah({ status: "keluar" });
      return;
    }
    const tadi = peranTersimpan();
    if (tadi) setKeadaanMentah({ status: "siap", peran: tadi });
  }, []);

  useEffect(() => {
    if (!ready) return;
    if (!authenticated) {
      setKeadaan({ status: "keluar" });
      return;
    }
    // Open with the side seen a moment ago; the server's answer replaces it.
    const tadi = peranTersimpan();
    if (tadi) setKeadaanMentah({ status: "siap", peran: tadi });
    let batal = false;
    (async () => {
      const token = await getAccessToken();
      if (!token) {
        if (!batal) setKeadaan({ status: "gagal" });
        return;
      }
      try {
        const me = await api<{ role: PeranAkun | null }>(token, "/me");
        const tunda = ambilPeranTunda();
        hapusPeranTunda();
        let hasil: StatusPeran;
        if (me.role && tunda && tunda !== me.role) {
          hasil = { status: "bentrok", dipilih: tunda, terdaftar: me.role };
        } else if (me.role) {
          hasil = { status: "siap", peran: me.role };
        } else if (tunda) {
          hasil = await kirim(tunda);
        } else {
          hasil = { status: "belum" };
        }
        if (!batal) setKeadaan(hasil);
      } catch {
        if (!batal) setKeadaan({ status: "gagal" });
      }
    })();
    return () => {
      batal = true;
    };
  }, [ready, authenticated, getAccessToken, kirim, setKeadaan]);

  const pilih = useCallback(
    async (peran: PeranAkun) => {
      setKeadaan({ status: "memuat" });
      setKeadaan(await kirim(peran));
    },
    [kirim, setKeadaan],
  );

  return { ...keadaan, pilih };
}
