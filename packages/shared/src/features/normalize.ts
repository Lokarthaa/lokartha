const DOTTED_TITLES: RegExp =
  /(?<![A-Z0-9])(?:HJ\.|H\.|DR\.|IR\.|S\.E\.?|S\.T\.?|S\.KOM\.?|S\.H\.?|M\.M\.?)|\b(?:BAPAK|IBU)\b/g;

// Dot-less titles are stripped only as whole tokens. A lone "H" is kept unless written "H.".
const TITLE_TOKENS: ReadonlySet<string> = new Set([
  "HJ",
  "DR",
  "IR",
  "SE",
  "ST",
  "SKOM",
  "SH",
  "MM",
  "IBU",
  "BAPAK",
]);

export function normalizeName(s: string): string {
  return s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toUpperCase()
    .replace(DOTTED_TITLES, " ")
    .replace(/[^A-Z0-9]+/g, " ")
    .split(" ")
    .filter((token) => token !== "" && !TITLE_TOKENS.has(token))
    .join(" ");
}

export function namesMatch(a: string, b: string): boolean {
  const na = normalizeName(a);
  return na !== "" && na === normalizeName(b);
}
