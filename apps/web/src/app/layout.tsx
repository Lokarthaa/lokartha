import type { Metadata } from "next";
import { Atkinson_Hyperlegible_Next, Bagel_Fat_One } from "next/font/google";
import type { ReactNode } from "react";
import { Providers } from "@/components/providers";
import { SiteHeader } from "@/components/site-header";
import { DekorSprite } from "@/components/ui/dekor";
import { DekorPrefInit } from "@/components/ui/dekor-pref";
import "./tokens.css";
import "./globals.css";

// Titles and big numbers. One weight only: hierarchy comes from size.
const bagel = Bagel_Fat_One({
  subsets: ["latin"],
  weight: "400",
  variable: "--font-bagel",
  display: "swap",
});

// Body text, buttons, labels, forms. Fallback: Atkinson Hyperlegible (in tokens.css).
const atkinson = Atkinson_Hyperlegible_Next({
  subsets: ["latin"],
  weight: "variable",
  variable: "--font-atkinson",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Lokartha — pinjaman usaha kecil, cicilan mingguan",
  description:
    "Pinjaman untuk usaha kecil dengan cicilan tiap minggu. Hitung sendiri berapa cicilanmu, risikonya ditulis jujur.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="id" className={`${bagel.variable} ${atkinson.variable}`}>
      <body>
        <DekorSprite />
        <DekorPrefInit />
        <Providers>
          <SiteHeader />
          {children}
        </Providers>
      </body>
    </html>
  );
}
