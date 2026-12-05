"use client";

import { useEffect, useRef } from "react";

/**
 * The ground under the hero sky: layered hills with haze, a meadow, and a
 * strip of grass and flowers drawn on canvas. The grass sways in the wind and
 * parts around the pointer, flowers bob, butterflies (fireflies at night)
 * drift, and a tap throws up a few petals. Every layer moves a little with the
 * pointer and with scrolling, through CSS variables set on the hero section.
 *
 * With reduced motion (the system setting or the "Kurangi gerak" switch) it
 * draws one still frame and listens to nothing.
 */
export function Taman() {
  const wadah = useRef<HTMLDivElement>(null);
  const belakang = useRef<HTMLCanvasElement>(null);
  const depan = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const kotak = wadah.current;
    const kanvasB = belakang.current;
    const kanvasD = depan.current;
    const bagian = kotak?.closest("section");
    if (!kotak || !kanvasB || !kanvasD || !(bagian instanceof HTMLElement)) {
      return;
    }
    const cb = kanvasB.getContext("2d");
    const cd = kanvasD.getContext("2d");
    if (!cb || !cd) return;
    return jalankan({ kotak, kanvasB, kanvasD, cb, cd, bagian });
  }, []);

  return (
    <div ref={wadah} className="taman" aria-hidden="true">
      <div className="taman-lapis taman-jauh">
        <svg
          viewBox="0 0 1440 320"
          preserveAspectRatio="xMidYMax slice"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="tm-jauh" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" style={{ stopColor: "var(--tm-jauh-1)" }} />
              <stop offset="1" style={{ stopColor: "var(--tm-jauh-2)" }} />
            </linearGradient>
            <linearGradient id="tm-kabut" x1="0" y1="0" x2="0" y2="1">
              <stop
                offset="0"
                style={{ stopColor: "var(--tm-kabut)", stopOpacity: 0 }}
              />
              <stop
                offset="1"
                style={{ stopColor: "var(--tm-kabut)", stopOpacity: 0.7 }}
              />
            </linearGradient>
          </defs>
          <path
            d="M0 120 L70 92 L130 104 L210 46 L270 78 L330 64 L420 112 L520 86 L600 108 L700 60 L760 84 L840 40 L930 96 L1010 82 L1090 112 L1180 58 L1250 80 L1330 50 L1440 96 L1440 320 L0 320Z"
            style={{ fill: "var(--tm-jauh-0)" }}
            strokeLinejoin="round"
            opacity=".7"
          />
          <path
            d="M0 168 C80 128 170 104 260 132 C330 154 380 150 440 132 C540 100 640 104 720 140 C790 170 860 162 940 128 C1040 88 1150 96 1240 134 C1310 160 1380 150 1440 138 L1440 320 L0 320Z"
            fill="url(#tm-jauh)"
          />
          <rect x="0" y="40" width="1440" height="280" fill="url(#tm-kabut)" />
        </svg>
      </div>
      <div className="taman-lapis taman-padang">
        <svg
          viewBox="0 0 1440 320"
          preserveAspectRatio="xMidYMax slice"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="tm-padang" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" style={{ stopColor: "var(--tm-padang-1)" }} />
              <stop offset="1" style={{ stopColor: "var(--tm-padang-2)" }} />
            </linearGradient>
          </defs>
          <path
            d="M0 196 C220 170 420 186 640 200 C860 214 1080 176 1260 172 C1340 170 1400 176 1440 180 L1440 320 L0 320Z"
            fill="url(#tm-padang)"
          />
          <path
            d="M0 238 C300 222 620 246 960 236 C1180 230 1330 226 1440 230 L1440 320 L0 320Z"
            style={{ fill: "var(--tm-padang-2)" }}
            opacity=".8"
          />
        </svg>
      </div>
      <div className="taman-lapis taman-bukit">
        <svg
          viewBox="0 0 1440 320"
          preserveAspectRatio="xMidYMax slice"
          aria-hidden="true"
        >
          <defs>
            <linearGradient id="tm-hijau" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0" style={{ stopColor: "var(--tm-hijau-1)" }} />
              <stop offset="1" style={{ stopColor: "var(--tm-hijau-2)" }} />
            </linearGradient>
          </defs>
          <path
            d="M600 320 C660 262 740 222 850 194 C930 174 1010 160 1090 148 C1210 132 1340 140 1440 156 L1440 320Z"
            fill="url(#tm-hijau)"
          />
          <path
            d="M690 320 C735 276 798 238 880 210 C952 186 1022 172 1100 154"
            fill="none"
            style={{ stroke: "var(--tm-jalan)" }}
            strokeWidth="7"
            strokeLinecap="round"
            strokeDasharray="1 0"
            opacity=".9"
          />
          <path
            d="M0 222 C90 196 190 190 290 210 C360 224 420 250 470 320 L0 320Z"
            fill="url(#tm-hijau)"
          />
          <g transform="translate(1200 142)">
            <rect
              x="-2.5"
              y="-4"
              width="5"
              height="28"
              rx="2"
              style={{ fill: "var(--tm-batang)" }}
            />
            <circle
              cx="0"
              cy="-19"
              r="22"
              style={{ fill: "var(--tm-pohon-1)" }}
            />
            <circle
              cx="-9"
              cy="-15"
              r="13"
              style={{ fill: "var(--tm-pohon-2)" }}
            />
            <circle
              cx="7"
              cy="-27"
              r="9"
              style={{ fill: "var(--tm-pohon-0)" }}
              opacity=".8"
            />
          </g>
          <g transform="translate(1262 150)">
            <rect
              x="-2.5"
              y="-4"
              width="5"
              height="19"
              rx="2"
              style={{ fill: "var(--tm-batang)" }}
            />
            <circle
              cx="0"
              cy="-13"
              r="15"
              style={{ fill: "var(--tm-pohon-1)" }}
            />
            <circle
              cx="-6"
              cy="-10"
              r="9"
              style={{ fill: "var(--tm-pohon-2)" }}
            />
            <circle
              cx="5"
              cy="-18"
              r="6"
              style={{ fill: "var(--tm-pohon-0)" }}
              opacity=".8"
            />
          </g>
          <g transform="translate(1370 150)">
            <rect
              x="-2.5"
              y="-4"
              width="5"
              height="23"
              rx="2"
              style={{ fill: "var(--tm-batang)" }}
            />
            <circle
              cx="0"
              cy="-16"
              r="18"
              style={{ fill: "var(--tm-pohon-1)" }}
            />
            <circle
              cx="-8"
              cy="-12"
              r="11"
              style={{ fill: "var(--tm-pohon-2)" }}
            />
            <circle
              cx="6"
              cy="-22"
              r="8"
              style={{ fill: "var(--tm-pohon-0)" }}
              opacity=".8"
            />
          </g>
          <g transform="translate(150 200)">
            <rect
              x="-2.5"
              y="-4"
              width="5"
              height="22"
              rx="2"
              style={{ fill: "var(--tm-batang)" }}
            />
            <circle
              cx="0"
              cy="-15"
              r="17"
              style={{ fill: "var(--tm-pohon-1)" }}
            />
            <circle
              cx="-7"
              cy="-11"
              r="10"
              style={{ fill: "var(--tm-pohon-2)" }}
            />
            <circle
              cx="5"
              cy="-21"
              r="7"
              style={{ fill: "var(--tm-pohon-0)" }}
              opacity=".8"
            />
          </g>
          <g transform="translate(60 206)">
            <rect
              x="-2.5"
              y="-4"
              width="5"
              height="15"
              rx="2"
              style={{ fill: "var(--tm-batang)" }}
            />
            <circle
              cx="0"
              cy="-10"
              r="12"
              style={{ fill: "var(--tm-pohon-1)" }}
            />
            <circle
              cx="-5"
              cy="-8"
              r="7"
              style={{ fill: "var(--tm-pohon-2)" }}
            />
            <circle
              cx="4"
              cy="-15"
              r="5"
              style={{ fill: "var(--tm-pohon-0)" }}
              opacity=".8"
            />
          </g>
        </svg>
      </div>
      <div className="taman-lapis taman-dekat">
        <svg
          viewBox="0 0 1440 320"
          preserveAspectRatio="xMidYMax slice"
          aria-hidden="true"
        >
          <path
            d="M0 282 C200 266 420 290 700 280 C980 270 1220 288 1440 274 L1440 320 L0 320Z"
            style={{ fill: "var(--tm-dekat)" }}
          />
        </svg>
      </div>
      <div className="taman-cahaya" />
      <canvas ref={belakang} className="taman-kanvas taman-kanvas-b" />
      <canvas ref={depan} className="taman-kanvas taman-kanvas-d" />
    </div>
  );
}

/* ------------------------------------------------------------ the scene */

interface Palet {
  rumput: string[];
  batang: string;
  kelopak: string;
  putik: string;
  pink: string;
  malam: boolean;
}

const TERANG: Palet = {
  rumput: ["#5E9A3B", "#6FA548", "#7CB052", "#8FC266", "#A3D27A"],
  batang: "#5E9A3B",
  kelopak: "#FFFFFF",
  putik: "#F5C542",
  pink: "#DD88C1",
  malam: false,
};

const GELAP: Palet = {
  rumput: ["#173826", "#1E4530", "#25523A", "#2D5F43", "#386E4E"],
  batang: "#25523A",
  kelopak: "#C8D2EC",
  putik: "#D9B24A",
  pink: "#9F6391",
  malam: true,
};

interface Helai {
  x: number;
  d: number;
  h: number;
  w: number;
  warna: number;
  fase: number;
  a: number;
  v: number;
}

interface Bunga {
  x: number;
  h: number;
  jenis: "aster" | "kuncup";
  fase: number;
  ukuran: number;
  a: number;
  v: number;
}

interface Titik {
  x: number;
  y: number;
  ukuran: number;
  fase: number;
}

interface Kelopak {
  x: number;
  y: number;
  vx: number;
  vy: number;
  r: number;
  vr: number;
  umur: number;
  pink: boolean;
}

/** A small seeded random so the meadow keeps its look between resizes. */
function acak(benih: number) {
  let s = benih >>> 0;
  return () => {
    s += 0x6d2b79f5;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gerakTenang(): boolean {
  return (
    window.matchMedia("(prefers-reduced-motion: reduce)").matches ||
    document.documentElement.dataset.gerak === "kurang"
  );
}

function jalankan({
  kotak,
  kanvasB,
  kanvasD,
  cb,
  cd,
  bagian,
}: {
  kotak: HTMLDivElement;
  kanvasB: HTMLCanvasElement;
  kanvasD: HTMLCanvasElement;
  cb: CanvasRenderingContext2D;
  cd: CanvasRenderingContext2D;
  bagian: HTMLElement;
}): () => void {
  let lebar = 0;
  let tinggi = 0;
  let dpr = 1;
  let helai: Helai[] = [];
  let bunga: Bunga[] = [];
  let bintik: Titik[] = [];
  let terbang: Titik[] = [];
  const kelopak: Kelopak[] = [];
  let palet = TERANG;
  let tenang = gerakTenang();
  let terlihat = true;
  let bingkai = 0;
  let mulai = performance.now();

  // Pointer in canvas pixels; null when it is away.
  const penunjuk = { x: 0, y: 0, ada: false };
  // Smoothed parallax values, -1..1, and scroll progress 0..1.
  const geser = { x: 0, y: 0, gx: 0, gy: 0, gulir: 0 };

  const bacaPalet = () => {
    palet = document.documentElement.dataset.tema === "gelap" ? GELAP : TERANG;
  };

  const susun = () => {
    const r = kotak.getBoundingClientRect();
    lebar = Math.max(1, Math.round(r.width));
    tinggi = Math.max(1, Math.round(r.height));
    dpr = Math.min(2, window.devicePixelRatio || 1);
    for (const k of [kanvasB, kanvasD]) {
      k.width = Math.round(lebar * dpr);
      k.height = Math.round(tinggi * dpr);
    }
    const rnd = acak(20261204);
    const skala = Math.min(1.15, Math.max(0.7, tinggi / 260));
    const jarak = lebar < 600 ? 5 : 6;
    helai = [];
    for (let x = -10; x < lebar + 10; x += jarak * (0.6 + rnd() * 0.8)) {
      const d = rnd();
      helai.push({
        x,
        d,
        h: (14 + rnd() * 30) * (0.65 + d * 0.55) * skala,
        w: (1.6 + rnd() * 1.6) * (0.7 + d * 0.5),
        warna: Math.min(4, Math.floor(rnd() * 3 + d * 2)),
        fase: rnd() * Math.PI * 2,
        a: 0,
        v: 0,
      });
    }
    helai.sort((p, q) => p.d - q.d);
    bunga = [];
    const nBunga = Math.max(6, Math.round(lebar / 70));
    for (let i = 0; i < nBunga; i++) {
      bunga.push({
        x: ((i + 0.2 + rnd() * 0.6) / nBunga) * lebar,
        h: (26 + rnd() * 30) * skala,
        jenis: rnd() < 0.7 ? "aster" : "kuncup",
        fase: rnd() * Math.PI * 2,
        ukuran: (0.8 + rnd() * 0.5) * skala,
        a: 0,
        v: 0,
      });
    }
    bintik = [];
    const nBintik = Math.round(lebar / 26);
    for (let i = 0; i < nBintik; i++) {
      bintik.push({
        x: rnd() * lebar,
        y: tinggi * (0.42 + rnd() * 0.3),
        ukuran: 1.2 + rnd() * 1.8,
        fase: rnd() * Math.PI * 2,
      });
    }
    terbang = [];
    const nTerbang = palet.malam ? Math.round(lebar / 70) : lebar < 600 ? 1 : 2;
    for (let i = 0; i < nTerbang; i++) {
      terbang.push({
        x: rnd() * lebar,
        y: tinggi * (0.15 + rnd() * 0.45),
        ukuran: 0.8 + rnd() * 0.6,
        fase: rnd() * Math.PI * 2,
      });
    }
  };

  /* ---------------------------------------------------------- drawing */

  const gambarBelakang = (t: number) => {
    const c = cb;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, lebar, tinggi);
    const gx = geser.gx * 10;
    // Tiny daisies on the meadow, twinkling as the light moves.
    for (const b of bintik) {
      const kedip = tenang ? 1 : 0.75 + 0.25 * Math.sin(t * 1.4 + b.fase);
      c.globalAlpha = (palet.malam ? 0.55 : 0.9) * kedip;
      c.fillStyle = palet.kelopak;
      c.beginPath();
      c.arc(b.x + gx * 0.9, b.y, b.ukuran, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = palet.pink;
      c.beginPath();
      c.arc(b.x + gx * 0.9, b.y, b.ukuran * 0.42, 0, Math.PI * 2);
      c.fill();
    }
    c.globalAlpha = 1;
    // Butterflies by day, fireflies by night.
    for (const f of terbang) {
      const ikut = penunjuk.ada && !tenang ? 1 : 0;
      const x =
        f.x +
        Math.sin(t * 0.35 + f.fase) * 60 +
        ikut * (penunjuk.x - f.x) * 0.08;
      const y =
        f.y +
        Math.sin(t * 0.8 + f.fase * 2) * 18 +
        ikut * (penunjuk.y - f.y) * 0.05;
      if (palet.malam) {
        const nyala = tenang
          ? 0.7
          : 0.45 + 0.55 * Math.sin(t * 2 + f.fase) ** 2;
        const g = c.createRadialGradient(x, y, 0, x, y, 10 * f.ukuran);
        g.addColorStop(0, `rgba(255,226,122,${0.9 * nyala})`);
        g.addColorStop(1, "rgba(255,226,122,0)");
        c.fillStyle = g;
        c.beginPath();
        c.arc(x, y, 10 * f.ukuran, 0, Math.PI * 2);
        c.fill();
      } else {
        const kepak = tenang ? 0.8 : Math.abs(Math.sin(t * 11 + f.fase));
        const s = 6 * f.ukuran;
        c.save();
        c.translate(x, y);
        c.rotate(Math.sin(t * 0.8 + f.fase) * 0.3);
        c.fillStyle = f.fase > Math.PI ? "#F7A8D3" : "#FFD36E";
        for (const sisi of [-1, 1]) {
          c.beginPath();
          c.ellipse(
            sisi * s * 0.55 * kepak,
            -s * 0.2,
            s * 0.6 * kepak + 0.6,
            s * 0.75,
            0,
            0,
            Math.PI * 2,
          );
          c.fill();
        }
        c.fillStyle = "#3A2340";
        c.fillRect(-0.8, -s * 0.6, 1.6, s * 1.1);
        c.restore();
      }
    }
  };

  const gambarBunga = (c: CanvasRenderingContext2D, b: Bunga, t: number) => {
    const dasarY = tinggi + 2;
    const goyang = tenang ? 0 : Math.sin(t * 1.6 + b.fase) * 2;
    const ujungX = b.x + Math.sin(b.a) * b.h;
    const ujungY = dasarY - Math.cos(b.a) * b.h + goyang;
    c.strokeStyle = palet.batang;
    c.lineWidth = 2;
    c.beginPath();
    c.moveTo(b.x, dasarY);
    c.quadraticCurveTo(
      b.x + Math.sin(b.a) * b.h * 0.3,
      dasarY - b.h * 0.55,
      ujungX,
      ujungY,
    );
    c.stroke();
    const s = b.ukuran;
    c.save();
    c.translate(ujungX, ujungY);
    c.rotate(b.a * 0.6);
    if (b.jenis === "aster") {
      c.fillStyle = palet.kelopak;
      for (let i = 0; i < 7; i++) {
        c.rotate((Math.PI * 2) / 7);
        c.beginPath();
        c.ellipse(0, -6 * s, 2.6 * s, 5.2 * s, 0, 0, Math.PI * 2);
        c.fill();
      }
      c.fillStyle = palet.putik;
      c.beginPath();
      c.arc(0, 0, 3 * s, 0, Math.PI * 2);
      c.fill();
    } else {
      c.fillStyle = palet.pink;
      c.beginPath();
      c.ellipse(0, -2 * s, 4.2 * s, 6 * s, 0, 0, Math.PI * 2);
      c.fill();
      c.fillStyle = palet.batang;
      c.beginPath();
      c.ellipse(-3 * s, 3 * s, 3 * s, 1.6 * s, 0.6, 0, Math.PI * 2);
      c.ellipse(3 * s, 3 * s, 3 * s, 1.6 * s, -0.6, 0, Math.PI * 2);
      c.fill();
    }
    c.restore();
  };

  const dorong = (x: number, ujungY: number): number => {
    if (!penunjuk.ada || tenang) return 0;
    const dx = x - penunjuk.x;
    const jangkau = 120;
    if (Math.abs(dx) > jangkau) return 0;
    const dekatY = Math.max(0, 1 - Math.max(0, ujungY - 50 - penunjuk.y) / 140);
    const kuat = (1 - Math.abs(dx) / jangkau) ** 1.5;
    return Math.sign(dx || 1) * kuat * dekatY * 1.05;
  };

  const angin = (t: number, x: number): number => {
    if (tenang) return 0.04;
    const hembus = 0.12 * Math.max(0, Math.sin(t * 0.33)) ** 3;
    return (
      0.13 * Math.sin(t * 1.25 + x * 0.011) +
      0.06 * Math.sin(t * 2.6 + x * 0.029) +
      hembus +
      0.03
    );
  };

  const gambarDepan = (t: number) => {
    const c = cd;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, lebar, tinggi);
    const dasarY = tinggi + 2;
    const gx = geser.gx * 22;
    // Flowers first: grass grows over their stems.
    for (const b of bunga) {
      const target = angin(t, b.x) * 0.6 + dorong(b.x + gx, dasarY - b.h) * 0.8;
      b.v += (target - b.a) * 0.05;
      b.v *= 0.86;
      b.a += b.v;
      c.save();
      c.translate(gx, 0);
      gambarBunga(c, b, t);
      c.restore();
    }
    for (const h of helai) {
      const x = h.x + gx * (0.6 + h.d * 0.4);
      const target =
        angin(t, h.x) * (0.7 + h.d * 0.5) + dorong(x, dasarY - h.h);
      h.v += (target - h.a) * 0.09;
      h.v *= 0.84;
      h.a += h.v;
      const ujungX = x + Math.sin(h.a) * h.h;
      const ujungY = dasarY - Math.cos(h.a) * h.h;
      const kX = x + Math.sin(h.a) * h.h * 0.45;
      const kY = dasarY - h.h * 0.55;
      c.fillStyle = palet.rumput[h.warna] ?? palet.batang;
      c.beginPath();
      c.moveTo(x - h.w, dasarY);
      c.quadraticCurveTo(kX - h.w * 0.4, kY, ujungX, ujungY);
      c.quadraticCurveTo(kX + h.w * 0.4, kY, x + h.w, dasarY);
      c.closePath();
      c.fill();
    }
    // Petals from a tap.
    for (let i = kelopak.length - 1; i >= 0; i--) {
      const k = kelopak[i];
      if (!k) continue;
      k.vy += 0.045;
      k.vx *= 0.99;
      k.vx += Math.sin(t * 3 + i) * 0.02;
      k.x += k.vx;
      k.y += k.vy;
      k.r += k.vr;
      k.umur -= 1 / 90;
      if (k.umur <= 0) {
        kelopak.splice(i, 1);
        continue;
      }
      c.save();
      c.globalAlpha = Math.min(1, k.umur * 1.6);
      c.translate(k.x, k.y);
      c.rotate(k.r);
      c.fillStyle = k.pink ? palet.pink : palet.kelopak;
      c.beginPath();
      c.ellipse(0, 0, 2.4, 4.6, 0, 0, Math.PI * 2);
      c.fill();
      c.restore();
    }
    c.globalAlpha = 1;
  };

  /* ---------------------------------------------------------- loop */

  const setVar = () => {
    bagian.style.setProperty("--gx", geser.gx.toFixed(3));
    bagian.style.setProperty("--gy", geser.gy.toFixed(3));
    bagian.style.setProperty("--gulir", geser.gulir.toFixed(3));
  };

  const langkah = (kini: number) => {
    bingkai = 0;
    const t = (kini - mulai) / 1000;
    geser.gx += (geser.x - geser.gx) * 0.06;
    geser.gy += (geser.y - geser.gy) * 0.06;
    const r = bagian.getBoundingClientRect();
    geser.gulir = Math.min(1, Math.max(0, -r.top / Math.max(1, r.height)));
    setVar();
    gambarBelakang(t);
    gambarDepan(t);
    if (terlihat && !tenang && !document.hidden) {
      bingkai = requestAnimationFrame(langkah);
    }
  };

  const jalan = () => {
    if (bingkai || tenang || !terlihat) return;
    bingkai = requestAnimationFrame(langkah);
  };

  const gambarDiam = () => {
    geser.gx = 0;
    geser.gy = 0;
    for (const h of helai) h.a = angin(0, h.x);
    for (const b of bunga) b.a = angin(0, b.x) * 0.6;
    setVar();
    gambarBelakang(0);
    gambarDepan(0);
  };

  const ulang = () => {
    bacaPalet();
    tenang = gerakTenang();
    susun();
    if (tenang) {
      cancelAnimationFrame(bingkai);
      bingkai = 0;
      gambarDiam();
    } else {
      jalan();
    }
  };

  /* ---------------------------------------------------------- input */

  const posisi = (e: PointerEvent) => {
    const rk = kotak.getBoundingClientRect();
    const rb = bagian.getBoundingClientRect();
    penunjuk.x = e.clientX - rk.left;
    penunjuk.y = e.clientY - rk.top;
    geser.x = ((e.clientX - rb.left) / rb.width - 0.5) * 2;
    geser.y = ((e.clientY - rb.top) / rb.height - 0.5) * 2;
  };
  const gerak = (e: PointerEvent) => {
    if (tenang) return;
    posisi(e);
    penunjuk.ada = true;
  };
  const pergi = () => {
    penunjuk.ada = false;
    geser.x = 0;
    geser.y = 0;
  };
  const ketuk = (e: PointerEvent) => {
    if (tenang) return;
    posisi(e);
    // Only on the ground, and not when the tap is on a button or link.
    if (penunjuk.y < tinggi * 0.25) return;
    if ((e.target as Element | null)?.closest("a, button, input, label"))
      return;
    penunjuk.ada = e.pointerType === "mouse";
    for (let i = 0; i < 14; i++) {
      const sudut = -Math.PI / 2 + (Math.random() - 0.5) * 1.8;
      const laju = 2.2 + Math.random() * 3.2;
      kelopak.push({
        x: penunjuk.x,
        y: penunjuk.y,
        vx: Math.cos(sudut) * laju,
        vy: Math.sin(sudut) * laju,
        r: Math.random() * Math.PI,
        vr: (Math.random() - 0.5) * 0.25,
        umur: 1 + Math.random() * 0.6,
        pink: Math.random() < 0.45,
      });
    }
    if (kelopak.length > 120) kelopak.splice(0, kelopak.length - 120);
    jalan();
  };

  bagian.addEventListener("pointermove", gerak, { passive: true });
  bagian.addEventListener("pointerleave", pergi, { passive: true });
  bagian.addEventListener("pointerdown", ketuk, { passive: true });

  const ukur = new ResizeObserver(() => {
    susun();
    if (tenang) gambarDiam();
  });
  ukur.observe(kotak);

  const lihat = new IntersectionObserver((entri) => {
    terlihat = entri.some((e) => e.isIntersecting);
    if (terlihat) jalan();
  });
  lihat.observe(bagian);

  const amati = new MutationObserver(ulang);
  amati.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-tema", "data-gerak"],
  });
  const media = window.matchMedia("(prefers-reduced-motion: reduce)");
  media.addEventListener("change", ulang);
  const kembali = () => {
    if (!document.hidden) {
      mulai = performance.now() - 1000;
      jalan();
    }
  };
  document.addEventListener("visibilitychange", kembali);

  ulang();

  return () => {
    cancelAnimationFrame(bingkai);
    bagian.removeEventListener("pointermove", gerak);
    bagian.removeEventListener("pointerleave", pergi);
    bagian.removeEventListener("pointerdown", ketuk);
    ukur.disconnect();
    lihat.disconnect();
    amati.disconnect();
    media.removeEventListener("change", ulang);
    document.removeEventListener("visibilitychange", kembali);
  };
}
