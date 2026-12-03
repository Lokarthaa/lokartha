import type { Metadata } from "next";
import { Archivo, Atkinson_Hyperlegible_Next } from "next/font/google";
import type { ReactNode } from "react";
import { Providers } from "@/components/providers";
import { SiteHeader } from "@/components/site-header";
import "./tokens.css";
import "./globals.css";

// Titles and big numbers: Archivo, narrow for titles, normal width for numbers.
const archivo = Archivo({
  subsets: ["latin"],
  weight: "variable",
  axes: ["wdth"],
  variable: "--font-archivo",
  display: "swap",
});

// Body text, buttons, labels, forms.
const atkinson = Atkinson_Hyperlegible_Next({
  subsets: ["latin"],
  weight: "variable",
  variable: "--font-atkinson",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Lokartha — Modal usaha untuk UMKM",
  description:
    "Pinjaman dan tagihan untuk usaha mikro dan kecil, dinilai dari pemasukan usaha.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="id" className={`${archivo.variable} ${atkinson.variable}`}>
      <body>
        <Providers>
          <SiteHeader />
          {children}
        </Providers>
      </body>
    </html>
  );
}
