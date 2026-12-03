"use client";

import { usePrivy } from "@privy-io/react-auth";
import { Loading } from "../loading";
import { SignIn } from "./sign-in";
import { TelegramPanel } from "./telegram-panel";

/** Account: reminders on Telegram, fewer decorations, sign out. The panel hides itself until the bot is set up. */
export function Account() {
  const { ready, authenticated, logout } = usePrivy();
  if (!ready) return <Loading label="Menyiapkan…" />;
  if (!authenticated) return <SignIn side="borrower" />;
  return (
    <div className="borrower">
      <section className="task">
        <h1>Akun</h1>
        <p className="muted">Atur pengingat supaya cicilan tidak terlewat.</p>
      </section>
      <TelegramPanel explainMissing />
      <section className="task">
        <button type="button" className="button" onClick={() => logout()}>
          Keluar
        </button>
      </section>
    </div>
  );
}
