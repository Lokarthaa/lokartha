/**
 * The last access token this tab used, so a reload can ask the API at once
 * instead of waiting for Privy to load. The API checks every token; one that
 * expired or was refused is dropped and Privy is asked again.
 */

const KUNCI = "lokartha-token";
/** A token this close to its end is not worth sending. */
const SISA_MS = 60_000;

/** The token's account (`sub`) and end (`exp`, in ms), or null when unreadable. */
export function isiToken(token: string): { sub: string; expMs: number } | null {
  const bagian = token.split(".")[1];
  if (!bagian) return null;
  try {
    const json = atob(bagian.replace(/-/g, "+").replace(/_/g, "/"));
    const isi = JSON.parse(json) as { sub?: unknown; exp?: unknown };
    if (typeof isi.sub !== "string" || typeof isi.exp !== "number") return null;
    return { sub: isi.sub, expMs: isi.exp * 1000 };
  } catch {
    return null;
  }
}

/** The kept token while it still has a minute left, with its account. */
export function tokenCepat(
  nowMs: number,
): { token: string; sub: string } | null {
  let token: string | null = null;
  try {
    token = sessionStorage.getItem(KUNCI);
  } catch {
    return null;
  }
  if (!token) return null;
  const isi = isiToken(token);
  if (!isi || isi.expMs - nowMs < SISA_MS) return null;
  return { token, sub: isi.sub };
}

export function simpanToken(token: string): void {
  try {
    sessionStorage.setItem(KUNCI, token);
  } catch {
    // Without storage every request waits for Privy, as before.
  }
}

/** Call it when signing out, or when the API refuses the kept token. */
export function lupakanToken(): void {
  try {
    sessionStorage.removeItem(KUNCI);
  } catch {
    // Nothing kept.
  }
}
