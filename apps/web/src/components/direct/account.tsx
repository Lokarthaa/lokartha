"use client";

import { usePrivy } from "@privy-io/react-auth";
import { Loading } from "../loading";
import { SignIn } from "./sign-in";
import { TelegramPanel } from "./telegram-panel";

/** Account: reminders on Telegram. The panel hides itself until the bot is set up. */
export function Account() {
  const { ready, authenticated } = usePrivy();
  if (!ready) return <Loading label="Menyiapkan…" />;
  if (!authenticated) return <SignIn side="borrower" />;
  return (
    <div className="borrower">
      <section className="task">
        <h1>Akun</h1>
        <p className="muted">Atur pengingat supaya cicilan tidak terlewat.</p>
      </section>
      <TelegramPanel explainMissing />
    </div>
  );
}
