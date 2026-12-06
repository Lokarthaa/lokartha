/** The line icons drawn in the design, one stroke weight, 24px grid. */
const PATHS = {
  bulan: ["M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"],
  matahari: [
    "M12 8a4 4 0 1 0 0 8a4 4 0 1 0 0-8z",
    "M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4",
  ],
  menu: ["M4 7h16M4 12h16M4 17h10"],
  serong: ["M7 17L17 7M8 7h9v9"],
  kanan: ["M5 12h14M13 6l6 6-6 6"],
  kembali: ["M19 12H5M11 6l-6 6 6 6"],
  lonceng: ["M6 16v-5a6 6 0 0 1 12 0v5l2 2H4z", "M10 20a2 2 0 0 0 4 0"],
  centang: ["M5 12.5l4.5 4.5L19 7"],
  info: ["M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z", "M12 11v5M12 8h.01"],
  awas: ["M12 3l10 18H2z", "M12 10v5M12 18h.01"],
  rak: [
    "M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
    "M3 11h18",
  ],
  tambah: ["M12 5v14M5 12h14"],
  putar: ["M3 12a9 9 0 1 0 3-6.7L3 8", "M3 3v5h5"],
  jam: ["M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z", "M12 7v5l3 2"],
  orang: [
    "M12 4a4 4 0 1 0 0 8a4 4 0 1 0 0-8z",
    "M4 21c1.5-4 4.5-6 8-6s6.5 2 8 6",
  ],
  cari: ["M11 4a7 7 0 1 0 0 14a7 7 0 1 0 0-14z", "M20 20l-4-4"],
  dompet: [
    "M3 7h15a3 3 0 0 1 3 3v7a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3z",
    "M3 7l12-3v3M16.5 13.5h.01",
  ],
  bank: ["M3 10l9-6 9 6M5 10v8M9 10v8M15 10v8M19 10v8M3 20h18"],
  telegram: ["M21 3L3 10.5l7 3 3 7z", "M10 13.5L21 3"],
  tutup: ["M6 6l12 12M18 6L6 18"],
  ulang: ["M20 12a8 8 0 1 1-3-6.2M20 4v5h-5"],
  lanjut: ["M9 6l6 6-6 6"],
  salin: [
    "M10 8h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z",
    "M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2",
  ],
  unduh: ["M12 4v12M6 10l6 6 6-6M4 20h16"],
  tameng: ["M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"],
  keluar: ["M15 4h4v16h-4M10 8l-4 4 4 4M6 12h10"],
  mata: [
    "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z",
    "M12 9a3 3 0 1 0 0 6a3 3 0 1 0 0-6z",
  ],
  dokumen: ["M7 3h7l5 5v13H7z", "M14 3v5h5"],
  naik: ["M3 17l6-6 4 4 8-8M15 7h6v6"],
  qris: [
    "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 18h2v2h-2zM18 14h2v2h-2zM14 18h2v2h-2z",
  ],
  tanya: [
    "M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18z",
    "M9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .9-1 1.6v.4M12 17h.01",
  ],
  bunga: [
    "M12 9.4a2.6 2.6 0 1 0 0 5.2a2.6 2.6 0 1 0 0-5.2z",
    "M12 3.5c1.6 1.6 1.6 4 0 5.9-1.6-1.9-1.6-4.3 0-5.9zM12 20.5c-1.6-1.6-1.6-4 0-5.9 1.6 1.9 1.6 4.3 0 5.9zM3.5 12c1.6-1.6 4-1.6 5.9 0-1.9 1.6-4.3 1.6-5.9 0zM20.5 12c-1.6 1.6-4 1.6-5.9 0 1.9-1.6 4.3-1.6 5.9 0z",
  ],
  kirim: ["M7 17L17 7M8 7h9v9"],
  bergerak: ["M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"],
} as const;

export type NamaIkon = keyof typeof PATHS;

export function Ikon({
  nama,
  className,
}: {
  nama: NamaIkon;
  className?: string;
}) {
  return (
    <svg
      className={className ? `ik ${className}` : "ik"}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      {PATHS[nama].map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}
