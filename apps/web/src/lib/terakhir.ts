import type { DirectOverview } from "./direct";
import type { WalletView } from "./wallet";

/**
 * The last loans and saldo this tab saw, so Home opens with them at once after
 * a reload and refreshes them behind. Kept for this tab only, per account.
 */
export interface Terakhir {
  /** Whose answer it is: another account never sees it. */
  akun: string;
  overview: DirectOverview;
  wallet: WalletView | null;
}

const KUNCI = "lokartha-terakhir";

let diMemori: Terakhir | null = null;

export function bacaTerakhir(akun: string): Terakhir | null {
  if (!akun) return null;
  if (!diMemori) {
    try {
      const teks = sessionStorage.getItem(KUNCI);
      diMemori = teks ? (JSON.parse(teks) as Terakhir) : null;
    } catch {
      diMemori = null;
    }
  }
  return diMemori?.akun === akun ? diMemori : null;
}

export function tulisTerakhir(baru: Terakhir): void {
  if (!baru.akun) return;
  diMemori = baru;
  try {
    sessionStorage.setItem(KUNCI, JSON.stringify(baru));
  } catch {
    // Kept in memory only.
  }
}

/** Call it when signing out. */
export function lupakanTerakhir(): void {
  diMemori = null;
  try {
    sessionStorage.removeItem(KUNCI);
  } catch {
    // Nothing kept.
  }
}
