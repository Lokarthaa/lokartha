"use client";

import { PrivyProvider } from "@privy-io/react-auth";
import { SmartWalletsProvider } from "@privy-io/react-auth/smart-wallets";
import type { ReactNode } from "react";
import { baseSepolia } from "viem/chains";
import { SaldoWalletBind } from "./saldo-wallet-bind";

const appId = process.env.NEXT_PUBLIC_PRIVY_APP_ID;

export function Providers({ children }: { children: ReactNode }) {
  if (!appId) {
    return (
      <main id="isi">
        <p className="notice" role="alert">
          <code>NEXT_PUBLIC_PRIVY_APP_ID</code> belum diisi. Isi di{" "}
          <code>.env.local</code> di root repositori, lalu restart server.
        </p>
      </main>
    );
  }

  return (
    <PrivyProvider
      appId={appId}
      config={{
        loginMethods: ["google", "email", "sms"],
        appearance: { theme: "light", accentColor: "#407ADD" },
        defaultChain: baseSepolia,
        supportedChains: [baseSepolia],
        embeddedWallets: {
          // Every account gets a Lokartha wallet: its IDRX is the saldo.
          ethereum: { createOnLogin: "all-users" },
          // It signs out of sight: no popups, no crypto words.
          showWalletUIs: false,
        },
      }}
    >
      <SmartWalletsProvider>
        <SaldoWalletBind />
        {children}
      </SmartWalletsProvider>
    </PrivyProvider>
  );
}
