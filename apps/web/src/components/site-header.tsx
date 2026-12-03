"use client";

import { useLogin, usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import type { Me } from "@/lib/api";
import { navLinks } from "@/lib/borrower";
import { useApi } from "@/lib/use-api";
import { LOGIN_METHODS } from "./direct/sign-in";
import { Dekor } from "./ui/dekor";

export function SiteHeader() {
  const { ready, authenticated, login, logout } = usePrivy();
  const pathname = usePathname();
  const router = useRouter();
  // From the landing page a new visitor goes on to pick what they came for.
  const { login: loginFromLanding } = useLogin({
    onComplete: () => router.push("/mulai"),
  });
  const call = useApi();
  const [viewer, setViewer] = useState<Me | "unknown" | null>(null);

  // Roles change as people join or are added, so they are read on each page.
  // biome-ignore lint/correctness/useExhaustiveDependencies: pathname triggers the reload.
  useEffect(() => {
    if (!authenticated) {
      setViewer(null);
      return;
    }
    call<Me>("/me")
      .then(setViewer)
      .catch(() => setViewer("unknown"));
  }, [authenticated, call, pathname]);

  // If the roles cannot be read, offer the public menu rather than a dead end.
  const menu =
    viewer === "unknown"
      ? navLinks(false, null)
      : navLinks(authenticated, viewer);
  // Account is for anyone signed in.
  const links = authenticated
    ? [...menu, { href: "/akun", label: "Akun" }]
    : menu;

  if (pathname === "/") {
    return (
      <header className="landing-header">
        <div className="wadah">
          <Link href="/" className="brand">
            Lokartha
          </Link>
          <nav className="nav-landing" aria-label="Navigasi utama">
            <ul>
              <li>
                <a href="#cara-kerja">Cara kerja</a>
              </li>
              <li>
                <a href="#pendana">Untuk pendana</a>
              </li>
              <li>
                <a href="#risiko">Risiko dan biaya</a>
              </li>
              <li>
                <a href="#faq">Bantuan</a>
              </li>
            </ul>
          </nav>
          <button
            type="button"
            className="button small"
            onClick={() =>
              authenticated
                ? logout()
                : loginFromLanding({
                    loginMethods: [...LOGIN_METHODS.borrower],
                  })
            }
            disabled={!ready}
          >
            {ready ? (authenticated ? "Keluar" : "Masuk") : "Masuk"}
          </button>
        </div>
        <Dekor name="tenda" size={200} className="tenda-header" />
      </header>
    );
  }

  return (
    <header className="site-header">
      <a className="lompat" href="#isi">
        Lompat ke isi
      </a>
      <nav aria-label="Navigasi utama">
        <Link href="/" className="brand">
          Lokartha
        </Link>
        <ul>
          {links.map((link) => {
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
        <button
          type="button"
          className="button small"
          onClick={() =>
            authenticated
              ? logout()
              : login({
                  loginMethods: [
                    ...LOGIN_METHODS[
                      pathname.startsWith("/lend") ? "lender" : "borrower"
                    ],
                  ],
                })
          }
          disabled={!ready}
        >
          {ready ? (authenticated ? "Keluar" : "Masuk") : "Masuk"}
        </button>
      </nav>
    </header>
  );
}
