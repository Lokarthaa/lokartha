"use client";

import { usePrivy } from "@privy-io/react-auth";
import { useEffect, useState } from "react";

/**
 * Someone already signed in has no use for the landing page: they go straight
 * to their own side (/mulai sends them to the right one). Renders nothing.
 */
export function LangsungMasuk() {
  const [hidup, setHidup] = useState(false);
  useEffect(() => setHidup(true), []);
  return hidup ? <Cek /> : null;
}

function Cek() {
  const { ready, authenticated } = usePrivy();
  useEffect(() => {
    if (ready && authenticated) window.location.replace("/mulai");
  }, [ready, authenticated]);
  return null;
}
