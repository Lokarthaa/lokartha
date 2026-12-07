"use client";

import { useEffect, useState } from "react";
import { RUMAH, usePeranAkun } from "@/lib/peran-akun";

/**
 * Someone already signed in has no use for the landing page: they go straight
 * to their own side's home, or to /mulai when they have not picked one yet.
 * Renders nothing.
 */
export function LangsungMasuk() {
  const [hidup, setHidup] = useState(false);
  useEffect(() => setHidup(true), []);
  return hidup ? <Cek /> : null;
}

function Cek() {
  const akun = usePeranAkun();
  const tujuan =
    akun.status === "siap"
      ? RUMAH[akun.peran]
      : akun.status === "belum" || akun.status === "bentrok"
        ? "/mulai"
        : null;
  useEffect(() => {
    if (tujuan) window.location.replace(tujuan);
  }, [tujuan]);
  return null;
}
