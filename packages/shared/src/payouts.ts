/**
 * Where a saldo can be sent: Indonesian banks and e-wallets, with Xendit's
 * channel codes. Limits come from `GET /payouts_channels?currency=IDR` (read 27
 * November 2026); a missing limit means only the app's own floor applies.
 */
export const PAYOUT_DESTINATIONS = {
  BCA: { name: "BCA", channel: "ID_BCA", wallet: false },
  BRI: { name: "BRI", channel: "ID_BRI", wallet: false },
  MANDIRI: { name: "Mandiri", channel: "ID_MANDIRI", wallet: false },
  BNI: { name: "BNI", channel: "ID_BNI", wallet: false },
  PERMATA: { name: "Permata", channel: "ID_PERMATA", wallet: false },
  CIMB: { name: "CIMB Niaga", channel: "ID_CIMB", wallet: false, min: 10_000 },
  BSI: { name: "BSI", channel: "ID_BSI", wallet: false, min: 10_000 },
  GOPAY: {
    name: "GoPay",
    channel: "ID_GOPAY",
    wallet: true,
    min: 10_000,
    max: 10_000_000,
  },
  DANA: { name: "DANA", channel: "ID_DANA", wallet: true, max: 10_000_000 },
  OVO: { name: "OVO", channel: "ID_OVO", wallet: true, max: 10_000_000 },
  SHOPEEPAY: {
    name: "ShopeePay",
    channel: "ID_SHOPEEPAY",
    wallet: true,
    min: 8_000,
    max: 10_000_000,
  },
  LINKAJA: {
    name: "LinkAja",
    channel: "ID_LINKAJA",
    wallet: true,
    max: 10_000_000,
  },
} as const satisfies Record<
  string,
  { name: string; channel: string; wallet: boolean; min?: number; max?: number }
>;

export type PayoutDestination = keyof typeof PAYOUT_DESTINATIONS;

export const PAYOUT_DESTINATION_CODES = Object.keys(
  PAYOUT_DESTINATIONS,
) as PayoutDestination[];

/** A bank account number, or an e-wallet's Indonesian mobile number (08…). */
export function validPayoutNumber(
  destination: PayoutDestination,
  number: string,
): boolean {
  return PAYOUT_DESTINATIONS[destination].wallet
    ? /^08\d{7,12}$/.test(number)
    : /^\d{5,20}$/.test(number);
}

/**
 * The smallest transfer the app sends. Xendit takes less to most banks; this
 * matches the smallest top-up and keeps fees from outweighing the money.
 */
export const MIN_PAYOUT = 10_000;

/** The limit an amount breaks, or null when the destination takes it. */
export function payoutLimit(
  destination: PayoutDestination,
  amount: number,
): { min: number } | { max: number } | null {
  const limits = PAYOUT_DESTINATIONS[destination] as {
    min?: number;
    max?: number;
  };
  const min = Math.max(MIN_PAYOUT, limits.min ?? 0);
  if (amount < min) return { min };
  return limits.max !== undefined && amount > limits.max
    ? { max: limits.max }
    : null;
}

/**
 * Banks a virtual account can be made at; each was created with the Xendit test
 * key (channel `<code>_VIRTUAL_ACCOUNT`).
 */
export const VIRTUAL_ACCOUNT_BANKS = ["BCA", "BNI", "BRI", "MANDIRI"] as const;
export type VirtualAccountBank = (typeof VIRTUAL_ACCOUNT_BANKS)[number];
