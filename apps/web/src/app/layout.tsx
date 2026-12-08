import type { Metadata, Viewport } from "next";
import { Plus_Jakarta_Sans } from "next/font/google";
import { cookies } from "next/headers";
import type { ReactNode } from "react";
import { BahasaProvider } from "@/components/d/bahasa";
import { SKRIP_TEMA } from "@/components/d/tema";
import { ToastProvider } from "@/components/d/toast";
import { Providers } from "@/components/providers";
import { bacaBahasa, KUNCI_BAHASA } from "@/lib/bahasa";
import { teksServer } from "@/lib/bahasa-server";
import "./tokens.css";
import "./globals.css";
import "./design.css";
import "./layar.css";
import "./beranda.css";
import "./dk.css";
import "./gerak.css";
import "./dompet.css";

// One family for everything: titles, text, buttons and figures.
const sans = Plus_Jakarta_Sans({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700", "800"],
  variable: "--font-sans",
  display: "swap",
});

export async function generateMetadata(): Promise<Metadata> {
  const t = await teksServer();
  return {
    title: t(
      "Lokartha — pinjaman usaha kecil, cicilan mingguan",
      "Lokartha — small business loans, paid back weekly",
    ),
    description: t(
      "Pinjaman untuk usaha kecil dengan cicilan tiap minggu. Hitung sendiri berapa cicilanmu, risikonya ditulis jujur.",
      "Loans for small businesses with weekly payments. Work out your payments yourself; the risks are written plainly.",
    ),
  };
}

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#2c65cf" },
    { media: "(prefers-color-scheme: dark)", color: "#070f2b" },
  ],
};

export default async function RootLayout({
  children,
}: {
  children: ReactNode;
}) {
  const bahasa = bacaBahasa((await cookies()).get(KUNCI_BAHASA)?.value);
  return (
    // The theme script sets data-tema before React loads.
    <html lang={bahasa} className={sans.variable} suppressHydrationWarning>
      <head>
        <script
          // biome-ignore lint/security/noDangerouslySetInnerHtml: a fixed string of our own, run before paint.
          dangerouslySetInnerHTML={{ __html: SKRIP_TEMA }}
        />
      </head>
      <body>
        <BahasaProvider awal={bahasa}>
          <ToastProvider>
            <Providers>{children}</Providers>
          </ToastProvider>
        </BahasaProvider>
      </body>
    </html>
  );
}
