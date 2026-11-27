"use client";

import { usePrivy } from "@privy-io/react-auth";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import type { Me } from "@/lib/api";
import { navLinks } from "@/lib/borrower";
import { useApi } from "@/lib/use-api";
import { LOGIN_METHODS } from "./direct/sign-in";

export function SiteHeader() {
  const { ready, authenticated, login, logout } = usePrivy();
  const pathname = usePathname();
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
  const links =
    viewer === "unknown"
      ? navLinks(false, null)
      : navLinks(authenticated, viewer);

  return (
    <header className="site-header">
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
