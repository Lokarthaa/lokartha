"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "./api";

/** The one side an account uses. Chosen before signing in, kept by the server for good. */
export type PeranAkun = "borrower" | "lender";

export const RUMAH: Record<PeranAkun, string> = {
  borrower: "/beranda",
  lender: "/lend",
};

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

/** The side last seen in this tab, so the next page opens without waiting for /me. */
const KUNCI_PERAN = "lokartha.peran";

function peranTersimpan(): PeranAkun | null {
  try {
    const nilai = sessionStorage.getItem(KUNCI_PERAN);
    return nilai === "borrower" || nilai === "lender" ? nilai : null;
  } catch {
    return null;
  }
}

function simpanPeran(peran: PeranAkun | null): void {
  try {
    if (peran) sessionStorage.setItem(KUNCI_PERAN, peran);
    else sessionStorage.removeItem(KUNCI_PERAN);
  } catch {
    // Without storage every page asks the server, as before.
  }
}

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
