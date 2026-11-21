import type {
  BankStatement,
  IdebReport,
  PayrollSlips,
  PersonaData,
  QrisSettlements,
  SourceKind,
} from "@lokartha/shared";

export type ServicePrefix = "bank" | "qris" | "hr" | "ideb";

export interface ServiceEndpoint {
  path: string;
  description: string;
}

export interface ServiceDef {
  prefix: ServicePrefix;
  kind: SourceKind;
  /** Display name, always carrying the word "Tiruan". */
  name: string;
  description: string;
  endpoints: readonly ServiceEndpoint[];
}

export const SERVICES: readonly ServiceDef[] = [
  {
    prefix: "bank",
    kind: "bank",
    name: "Bank Tiruan",
    description: "Rekening koran sintetis.",
    endpoints: [
      {
        path: "/api/statement",
        description: "Bank statement (optional ?month=YYYY-MM)",
      },
    ],
  },
  {
    prefix: "qris",
    kind: "qris",
    name: "Merchant QRIS Tiruan",
    description: "Settlement QRIS sintetis.",
    endpoints: [
      {
        path: "/api/settlements",
        description: "QRIS settlements (optional ?month=YYYY-MM)",
      },
    ],
  },
  {
    prefix: "hr",
    kind: "payroll",
    name: "Portal HR Tiruan",
    description: "Slip gaji sintetis.",
    endpoints: [{ path: "/api/slips", description: "Payroll slips" }],
  },
  {
    prefix: "ideb",
    kind: "ideb",
    name: "iDeb Tiruan",
    description: "Laporan biro kredit sintetis.",
    endpoints: [
      { path: "/api/report", description: "Credit bureau report (JSON)" },
      { path: "/report.json", description: "Credit bureau report (download)" },
    ],
  },
];

export type SourcePayload =
  | BankStatement
  | QrisSettlements
  | PayrollSlips
  | IdebReport;

export type PayloadResult =
  | { ok: true; payload: SourcePayload }
  | { ok: false; status: 400 | 404; error: "INVALID_MONTH" | "NO_DATA" };

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;
const NO_DATA: PayloadResult = { ok: false, status: 404, error: "NO_DATA" };

interface MonthBounds {
  start: string;
  end: string;
}

function monthBounds(month: string): MonthBounds | undefined {
  const match = MONTH.exec(month);
  if (!match) {
    return undefined;
  }
  const year = Number(match[1]);
  const index = Number(match[2]);
  const lastDay = new Date(Date.UTC(year, index, 0)).getUTCDate();
  return {
    start: `${month}-01`,
    end: `${month}-${String(lastDay).padStart(2, "0")}`,
  };
}

/** ISO dates order correctly as plain strings. */
function laterDate(a: string, b: string): string {
  return a > b ? a : b;
}

function earlierDate(a: string, b: string): string {
  return a < b ? a : b;
}

function bankForMonth(
  statement: BankStatement,
  bounds: MonthBounds,
): PayloadResult {
  if (
    bounds.end < statement.periodStart ||
    bounds.start > statement.periodEnd
  ) {
    return NO_DATA;
  }
  const carried = statement.transactions.findLast((t) => t.date < bounds.start);
  return {
    ok: true,
    payload: {
      ...statement,
      periodStart: laterDate(bounds.start, statement.periodStart),
      periodEnd: earlierDate(bounds.end, statement.periodEnd),
      openingBalance: carried?.balanceAfter ?? statement.openingBalance,
      transactions: statement.transactions.filter(
        (t) => t.date >= bounds.start && t.date <= bounds.end,
      ),
    },
  };
}

function qrisForMonth(
  qris: QrisSettlements,
  bounds: MonthBounds,
): PayloadResult {
  const settlements = qris.settlements.filter(
    (s) => s.date >= bounds.start && s.date <= bounds.end,
  );
  return settlements.length === 0
    ? NO_DATA
    : { ok: true, payload: { ...qris, settlements } };
}

/**
 * The JSON a service serves for a persona. `month` (YYYY-MM) narrows bank and
 * QRIS data and is ignored by the other sources. Shared with the dev-proof
 * endpoint so a proof carries exactly what the data endpoint serves.
 */
export function payloadFor(
  kind: SourceKind,
  persona: PersonaData,
  month?: string,
): PayloadResult {
  const bounds = month === undefined ? undefined : monthBounds(month);
  const filtered = kind === "bank" || kind === "qris";
  if (filtered && month !== undefined && !bounds) {
    return { ok: false, status: 400, error: "INVALID_MONTH" };
  }
  switch (kind) {
    case "bank":
      return bounds
        ? bankForMonth(persona.statement, bounds)
        : { ok: true, payload: persona.statement };
    case "qris":
      if (!persona.qris) {
        return NO_DATA;
      }
      return bounds
        ? qrisForMonth(persona.qris, bounds)
        : { ok: true, payload: persona.qris };
    case "payroll":
      return persona.payroll ? { ok: true, payload: persona.payroll } : NO_DATA;
    case "ideb":
      return { ok: true, payload: persona.ideb };
  }
}
