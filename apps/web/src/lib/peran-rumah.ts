/** The one side an account uses. Chosen before signing in, kept by the server for good. */
export type PeranAkun = "borrower" | "lender";

export const RUMAH: Record<PeranAkun, string> = {
  borrower: "/beranda",
  lender: "/lend",
};

/**
 * Cookie holding the side of the account signed in on this browser, so the
 * landing page can send them home from the server without loading anything.
 * Only a hint: every page still checks the account itself.
 */
export const KUKI_PERAN = "lokartha-peran";

export const bacaPeran = (
  nilai: string | undefined | null,
): PeranAkun | null =>
  nilai === "borrower" || nilai === "lender" ? nilai : null;
