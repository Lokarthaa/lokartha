/** What the borrower pages decide from loaded data. Pure, so it is tested directly. */
import { ApiError, type LoanView, STAFF_ROLES } from "./api";
import { type Segment, simulate } from "./loan";

export const CONSENT_KINDS = [
  "cashflow_scoring",
  "credit_history_review",
] as const;
export type ConsentKind = (typeof CONSENT_KINDS)[number];

export type BorrowerScreen =
  | "membership"
  | "identity"
  | "consent"
  | "choose"
  | "income"
  | "status";

export interface BorrowerState {
  isMember: boolean;
  kycStatus: string | undefined;
  /** Kinds with an active consent. */
  consents: readonly string[];
  hasApplication: boolean;
  /** Status of the newest application's financing; null while it has none. */
  loanStatus: LoanView["status"] | null;
  /** The borrower asked for another loan after a finished one. */
  startingNew: boolean;
}

export const CLOSED_STATUSES: ReadonlySet<LoanView["status"]> = new Set([
  "repaid",
  "rejected",
  "defaulted",
]);

/**
 * The one thing to show. A loan comes first, so nothing (a revoked consent
 * included) can come between a borrower and their repayment.
 */
export function borrowerScreen(state: BorrowerState): BorrowerScreen {
  const startingNew =
    state.startingNew &&
    state.loanStatus !== null &&
    CLOSED_STATUSES.has(state.loanStatus);
  if (state.loanStatus !== null && !startingNew) return "status";
  if (!state.isMember) return "membership";
  if (state.kycStatus !== "verified") return "identity";
  if (missingConsents(state.consents).length > 0) return "consent";
  if (!state.hasApplication || startingNew) return "choose";
  return "income";
}

export function missingConsents(granted: readonly string[]): ConsentKind[] {
  return CONSENT_KINDS.filter((kind) => !granted.includes(kind));
}

/** What the borrower agrees to, as the API records it (UU PDP, §8.3). */
const CONSENT_SCOPE: Record<ConsentKind, object> = {
  cashflow_scoring: {
    sources: ["bank", "qris", "payroll"],
    periodDays: 90,
    purpose: "Penilaian kelayakan kredit dari arus kas usaha.",
    retentionDays: 365,
  },
  credit_history_review: {
    sources: ["ideb"],
    periodDays: 90,
    purpose: "Pengecekan silang riwayat kredit (SLIK/FDC).",
    retentionDays: 365,
  },
};

/**
 * Records each consent separately. One that is already active is fine: a retry
 * after a half-finished attempt must be able to complete.
 */
export async function grantConsents(
  call: (
    path: string,
    init: { body: { kind: ConsentKind; [key: string]: unknown } },
  ) => Promise<unknown>,
  koperasiId: string,
  kinds: ConsentKind[],
): Promise<void> {
  for (const kind of kinds) {
    try {
      await call("/consents", {
        body: {
          koperasiId,
          kind,
          textVersion: "prd-v1",
          scope: CONSENT_SCOPE[kind],
        },
      });
    } catch (cause) {
      if (!(cause instanceof ApiError) || cause.code !== "CONSENT_ACTIVE") {
        throw cause;
      }
    }
  }
}

export function nextInstallment(
  rows: LoanView["installments"],
): { dueDate: string; amount: number } | null {
  const next = rows
    .filter((row) => row.status === "due")
    .sort((a, b) => a.dueDate.localeCompare(b.dueDate))[0];
  return next
    ? {
        dueDate: next.dueDate,
        amount: next.principal + next.interest - next.paid,
      }
    : null;
}

/** The first installment at the best and the worst rate the segment can get. */
export function installmentEstimate(
  segment: Segment,
  principal: number,
  tenorDays: number,
): { low: number; high: number } {
  const first = (grade: "A" | "B" | "C") =>
    simulate(segment, principal, grade, tenorDays).schedule[0]?.amount ?? 0;
  // Grade C is for micro businesses only (PRD §4.2).
  return { low: first("A"), high: first(segment === "micro" ? "C" : "B") };
}

const LINKS = {
  apply: { href: "/beranda", label: "Pinjam modal" },
  lend: { href: "/lend", label: "Danai usaha" },
  koperasi: { href: "/koperasi", label: "Koperasi" },
  investor: { href: "/investor", label: "Investor" },
  admin: { href: "/admin", label: "Admin" },
};

export interface NavViewer {
  isAdmin: boolean;
  memberships: ReadonlyArray<{ role: string }>;
}

/**
 * Menu entries: borrowing and lending for everyone; staff pages for staff only.
 * Hidden pages stay reachable by URL. `viewer` is null for a visitor and while
 * a signed-in user's roles are loading.
 */
export function navLinks(
  authenticated: boolean,
  viewer: NavViewer | null,
): Array<{ href: string; label: string }> {
  const base = [LINKS.apply, LINKS.lend];
  if (!authenticated || !viewer) return base;
  if (viewer.isAdmin) {
    return [...base, LINKS.koperasi, LINKS.investor, LINKS.admin];
  }
  const staff = viewer.memberships.some((row) =>
    (STAFF_ROLES as readonly string[]).includes(row.role),
  );
  return staff ? [...base, LINKS.koperasi] : base;
}
