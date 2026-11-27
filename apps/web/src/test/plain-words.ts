/** Words a shop owner should never have to read. */
export const JARGON =
  /web3|blockchain|on-?chain|off-?chain|wallet|dompet (kripto|pintar|dibuat)|frasa pemulihan|\bgas\b|ERC-?\d|\bSFT\b|token|tranche|\bjunior\b|\bsenior\b|first-?loss|zk-?(TLS|proof)|reclaim|didit|xendit|webhook|\bUSDC\b|sepolia|testnet|\biDeb\b|\bICS\b|neobank|plafon|tenor|wanprestasi|\bpool\b|SHA-?256|privy|\bsegmen\b/i;

/** Text nodes plus the attributes a person reads or hears. */
export function visibleText(html: string): string {
  const attributes = [
    ...html.matchAll(/(?:placeholder|alt|title|aria-label)="([^"]*)"/g),
  ].map((match) => match[1]);
  return [html.replace(/<[^>]*>/g, " "), ...attributes].join(" ");
}
