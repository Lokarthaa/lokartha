"use client";

import { useLayoutEffect } from "react";
import { gerakDikurangi } from "./gulir";

/** Blocks that rise into view on their own. */
const SATU = [
  ".lp-catatan",
  ".lp-fitur-judul",
  ".lp-map-panel",
  ".lp-hitung-kiri",
  ".lp-aturan-atas",
  ".lp-siapa",
  ".lp-cara-atas",
  ".lp-pendana-panel",
  ".lp-risiko-bagian > div",
  ".lp-penutup-isi",
  ".lp-kaki",
];

/** Rows of cards whose children come in one after another. */
const GRUP = [
  ".lp-fitur-daftar",
  ".lp-hitung",
  ".lp-tile-daftar",
  ".lp-siapa-daftar",
  ".lp-risiko-kartu",
];

/**
 * Scroll reveal for the landing. The page renders fully visible on the
 * server; this only hides what is still below the fold, then lets each block
 * rise in as it comes into view. With motion turned down it does nothing.
 */
export function Muncul() {
  useLayoutEffect(() => {
    if (gerakDikurangi() || !("IntersectionObserver" in window)) return;
    const root = document.querySelector("main.lp");
    if (!root) return;

    const satu = Array.from(root.querySelectorAll<HTMLElement>(SATU.join(",")));
    const grup = Array.from(root.querySelectorAll<HTMLElement>(GRUP.join(",")));
    const tinggi = window.innerHeight;
    const sudahTampak = (el: HTMLElement) =>
      el.getBoundingClientRect().top < tinggi * 0.92;

    const amati = new IntersectionObserver(
      (entri) => {
        for (const e of entri) {
          if (!e.isIntersecting) continue;
          const el = e.target;
          el.classList.add("tampak");
          amati.unobserve(el);
          // Once in, hand the cards back their own hover transitions.
          window.setTimeout(
            () => el.classList.remove("muncul", "muncul-grup", "tampak"),
            1600,
          );
        }
      },
      { rootMargin: "0px 0px -8% 0px", threshold: 0.08 },
    );

    for (const el of satu) {
      if (sudahTampak(el)) continue;
      el.classList.add("muncul");
      amati.observe(el);
    }
    for (const el of grup) {
      if (sudahTampak(el)) continue;
      el.classList.add("muncul-grup");
      Array.from(el.children).forEach((anak, i) => {
        (anak as HTMLElement).style.setProperty(
          "--urut",
          String(Math.min(i, 7)),
        );
      });
      amati.observe(el);
    }
    return () => {
      amati.disconnect();
      for (const el of [...satu, ...grup]) {
        el.classList.remove("muncul", "muncul-grup", "tampak");
      }
    };
  }, []);
  return null;
}
