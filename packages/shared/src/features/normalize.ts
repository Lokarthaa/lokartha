const TITLES: RegExp =
  /(?<![A-Z0-9])(?:HJ\.|H\.|DR\.|IR\.|S\.E\.?|S\.T\.?|S\.KOM\.?|S\.H\.?|M\.M\.?)|\b(?:BAPAK|IBU)\b/g;

export function normalizeName(s: string): string {
  return s
    .toUpperCase()
    .replace(TITLES, " ")
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
}

export function namesMatch(a: string, b: string): boolean {
  const na = normalizeName(a);
  return na !== "" && na === normalizeName(b);
}
