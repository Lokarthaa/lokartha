"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { usePathname } from "next/navigation";

const LINKS = [
  { href: "/", label: "Beranda" },
  { href: "/apply", label: "Pinjaman saya" },
  { href: "/koperasi", label: "Koperasi" },
  { href: "/investor", label: "Investor" },
  { href: "/admin", label: "Admin" },
];

export function SiteHeader() {
  const { ready, authenticated, login, logout } = usePrivy();
  const pathname = usePathname();

  return (
    <header className="site-header">
      <nav aria-label="Navigasi utama">
        <Link href="/" className="brand">
          Lokartha
        </Link>
        <ul>
          {LINKS.slice(1).map((link) => {
            const active =
              pathname === link.href || pathname.startsWith(`${link.href}/`);
            return (
              <li key={link.href}>
                <Link
                  href={link.href}
                  aria-current={active ? "page" : undefined}
                >
                  {link.label}
                </Link>
              </li>
            );
          })}
        </ul>
        {ready ? (
          <button
            type="button"
            className="button small"
            onClick={authenticated ? logout : login}
          >
            {authenticated ? "Keluar" : "Masuk"}
          </button>
        ) : null}
      </nav>
    </header>
  );
}
