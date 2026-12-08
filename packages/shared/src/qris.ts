/**
 * Reads a QRIS payload (EMVCo merchant-presented QR): the merchant's name and
 * city, and the amount when the code carries one. Checks the CRC so a
 * mistyped or cut-off code is refused. Nothing is paid from here.
 */

export interface QrisInfo {
  merchantName: string;
  merchantCity: string | null;
  /** Rupiah; null for a static code where the payer types the amount. */
  amount: number | null;
}

/** CRC-16/CCITT-FALSE, as EMVCo tag 63 uses it. */
function crc16(text: string): string {
  let crc = 0xffff;
  for (let i = 0; i < text.length; i += 1) {
    crc ^= text.charCodeAt(i) << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

function fields(payload: string): Map<string, string> | null {
  const out = new Map<string, string>();
  let at = 0;
  while (at < payload.length) {
    const tag = payload.slice(at, at + 2);
    const size = Number(payload.slice(at + 2, at + 4));
    if (!/^\d{2}$/.test(tag) || !Number.isInteger(size)) return null;
    const value = payload.slice(at + 4, at + 4 + size);
    if (value.length !== size) return null;
    out.set(tag, value);
    at += 4 + size;
  }
  return out;
}

export function readQris(raw: string): QrisInfo | null {
  const payload = raw.trim();
  if (payload.length < 30 || payload.length > 512) return null;
  if (!payload.startsWith("000201")) return null;
  const crcAt = payload.lastIndexOf("6304");
  if (crcAt !== payload.length - 8) return null;
  if (
    crc16(payload.slice(0, crcAt + 4)) !==
    payload.slice(crcAt + 4).toUpperCase()
  ) {
    return null;
  }
  const tags = fields(payload);
  if (!tags) return null;
  // 53: currency, 360 is Rupiah.
  if (tags.get("53") && tags.get("53") !== "360") return null;
  const merchantName = tags.get("59")?.trim();
  if (!merchantName) return null;
  const amountText = tags.get("54");
  const amount =
    amountText && /^\d+(\.\d{1,2})?$/.test(amountText)
      ? Math.round(Number(amountText))
      : null;
  return {
    merchantName,
    merchantCity: tags.get("60")?.trim() || null,
    amount: amount && amount > 0 ? amount : null,
  };
}

/** Builds a QRIS payload with its CRC; for tests and the demo. */
export function buildQris(input: {
  merchantName: string;
  merchantCity: string;
  amount?: number;
}): string {
  const tlv = (tag: string, value: string) =>
    `${tag}${String(value.length).padStart(2, "0")}${value}`;
  const body = [
    tlv("00", "01"),
    tlv("01", input.amount ? "12" : "11"),
    tlv("26", tlv("00", "ID.CO.QRIS.WWW") + tlv("01", "936000000000000000")),
    tlv("52", "5411"),
    tlv("53", "360"),
    ...(input.amount ? [tlv("54", String(input.amount))] : []),
    tlv("58", "ID"),
    tlv("59", input.merchantName),
    tlv("60", input.merchantCity),
  ].join("");
  const withCrc = `${body}6304`;
  return withCrc + crc16(withCrc);
}
