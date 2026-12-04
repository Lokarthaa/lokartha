import type { Metadata, Viewport } from "next";
import { Plus_Jakarta_Sans } from "next/font/google";
import type { ReactNode } from "react";
import { SKRIP_TEMA } from "@/components/d/tema";
import { ToastProvider } from "@/components/d/toast";
import { Providers } from "@/components/providers";
import "./tokens.css";
import "./globals.css";
import "./design.css";
import "./layar.css";
import "./beranda.css";

// One family for everything: titles, text, buttons and figures.
const sans = Plus_Jakarta_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
  variable: "--font-sans",
  display: "swap",
});

export const metadata: Metadata = {
  title: "Lokartha — pinjaman usaha kecil, cicilan mingguan",
  description:
    "Pinjaman untuk usaha kecil dengan cicilan tiap minggu. Hitung sendiri berapa cicilanmu, risikonya ditulis jujur.",
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#2c65cf" },
    { media: "(prefers-color-scheme: dark)", color: "#070f2b" },
  ],
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    // The theme script sets data-tema before React loads.
    <html lang="id" className={sans.variable} suppressHydrationWarning>
      <head>
        <script
          // biome-ignore lint/security/noDangerouslySetInnerHtml: a fixed string of our own, run before paint.
          dangerouslySetInnerHTML={{ __html: SKRIP_TEMA }}
        />
      </head>
      <body>
        <ToastProvider>
          <Providers>{children}</Providers>
        </ToastProvider>
      </body>
    </html>
  );
}
