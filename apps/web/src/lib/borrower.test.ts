import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import {
  type BorrowerState,
  borrowerScreen,
  grantConsents,
  installmentEstimate,
  missingConsents,
  navLinks,
  nextInstallment,
} from "./borrower";

const ready: BorrowerState = {
  isMember: true,
  kycStatus: "verified",
  consents: ["cashflow_scoring", "credit_history_review"],
  hasApplication: true,
  loanStatus: null,
  startingNew: false,
};

describe("borrowerScreen", () => {
  it("starts with joining a koperasi", () => {
    expect(
      borrowerScreen({ ...ready, isMember: false, hasApplication: false }),
    ).toBe("membership");
  });

  it.each([undefined, "pending", "failed"])(
    "asks for identity while its status is %s",
    (kycStatus) => {
      expect(
        borrowerScreen({ ...ready, kycStatus, hasApplication: false }),
      ).toBe("identity");
    },
  );

  it("asks for consent until both are given", () => {
    expect(
      borrowerScreen({
        ...ready,
        consents: ["cashflow_scoring"],
        hasApplication: false,
      }),
    ).toBe("consent");
  });

  it("lets the borrower choose a loan when there is no application", () => {
    expect(borrowerScreen({ ...ready, hasApplication: false })).toBe("choose");
  });

  it("asks for proof of income while the application has no financing", () => {
    expect(borrowerScreen(ready)).toBe("income");
  });

  it.each([
    "under_review",
    "awaiting_funding",
    "active",
    "repaid",
    "rejected",
    "defaulted",
  ] as const)("shows the loan while it is %s", (loanStatus) => {
    expect(borrowerScreen({ ...ready, loanStatus })).toBe("status");
  });

  it("never hides a running loan behind a revoked consent or identity", () => {
    expect(
      borrowerScreen({
        ...ready,
        loanStatus: "active",
        consents: [],
        kycStatus: "failed",
      }),
    ).toBe("status");
  });

  it("goes back to choosing after a finished loan when asked", () => {
    expect(
      borrowerScreen({ ...ready, loanStatus: "repaid", startingNew: true }),
    ).toBe("choose");
  });

  it("asks for a revoked consent again before a new loan", () => {
    expect(
      borrowerScreen({
        ...ready,
        loanStatus: "repaid",
        startingNew: true,
        consents: [],
      }),
    ).toBe("consent");
  });

  it("ignores the new-loan request while the loan is still open", () => {
    expect(
      borrowerScreen({ ...ready, loanStatus: "active", startingNew: true }),
    ).toBe("status");
  });
});

describe("missingConsents", () => {
  it("lists what is not granted yet, in a fixed order", () => {
    expect(missingConsents([])).toEqual([
      "cashflow_scoring",
      "credit_history_review",
    ]);
    expect(missingConsents(["credit_history_review"])).toEqual([
      "cashflow_scoring",
    ]);
  });
});

const row = (
  seq: number,
  dueDate: string,
  paid = 0,
  status: "due" | "paid" | "superseded" = "due",
) => ({ seq, dueDate, principal: 100_000, interest: 1_000, paid, status });

describe("nextInstallment", () => {
  it("is the earliest unpaid row, minus what was already paid on it", () => {
    expect(
      nextInstallment([
        row(2, "2026-12-11"),
        row(1, "2026-12-04", 40_000),
        row(0, "2026-11-01", 0, "superseded"),
      ]),
    ).toEqual({ dueDate: "2026-12-04", amount: 61_000 });
  });

  it("is nothing once every row is paid", () => {
    expect(nextInstallment([row(1, "2026-12-04", 101_000, "paid")])).toBeNull();
  });
});

describe("installmentEstimate", () => {
  it("ranges from the best to the worst rate a micro business can get", () => {
    const { low, high } = installmentEstimate("micro", 5_000_000, 30);
    expect(low).toBeGreaterThan(0);
    expect(high).toBeGreaterThan(low);
  });

  it("stops at grade B for a small business, which cannot be grade C", () => {
    const micro = installmentEstimate("micro", 25_000_000, 60);
    const small = installmentEstimate("small", 25_000_000, 60);
    // A single bullet payment is far larger than a weekly installment.
    expect(small.low).toBeGreaterThan(micro.high);
    expect(small.high).toBeGreaterThan(small.low);
  });
});

describe("navLinks", () => {
  const hrefs = (...args: Parameters<typeof navLinks>) =>
    navLinks(...args).map((link) => link.href);
  const member = (role: string) => ({
    isAdmin: false,
    memberships: [{ role }],
  });

  it("offers borrowing and lending to everyone", () => {
    expect(hrefs(false, null)).toEqual(["/beranda", "/lend"]);
    expect(hrefs(true, null)).toEqual(["/beranda", "/lend"]);
    expect(hrefs(true, member("borrower"))).toEqual(["/beranda", "/lend"]);
  });

  it.each(["koperasi_officer", "koperasi_manager", "koperasi_supervisor"])(
    "adds the koperasi page for a %s",
    (role) => {
      expect(hrefs(true, member(role))).toEqual([
        "/beranda",
        "/lend",
        "/koperasi",
      ]);
    },
  );

  it("adds the staff pages for an admin", () => {
    expect(hrefs(true, { isAdmin: true, memberships: [] })).toEqual([
      "/beranda",
      "/lend",
      "/koperasi",
      "/investor",
      "/admin",
    ]);
  });
});
