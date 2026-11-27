/** Every level 1 screen with sample data, for the render test and for previews. */
import { createElement, type ReactElement } from "react";
import type { DirectLoan } from "../../lib/direct";
import {
  ApplyForm,
  ChooseProduct,
  DefaultedCard,
  DemoBankCard,
  IdentityCard,
  RejectedCard,
  RepaidCard,
  RepayingCard,
  ScoreResultCard,
  ScoringCard,
  VerifyCard,
  WaitingCard,
} from "./borrower-screens";
import { LenderHome } from "./lender-screens";
import { SignIn } from "./sign-in";

const noop = () => {};
const run = async () => {};

function loan(patch: Partial<DirectLoan> = {}): DirectLoan {
  return {
    id: "l1",
    status: "open",
    businessName: "Warung Bu Sari",
    purpose: "Tambah stok dagangan",
    amount: 5_000_000,
    aprBps: 1_200,
    tenorDays: 28,
    totalDue: 5_072_000,
    outstanding: 0,
    monthlyIncome: 18_400_000,
    requested: 5_000_000,
    funded: 0,
    myShare: 0,
    received: 0,
    grade: "A",
    score: 92,
    dscr: 1.8,
    rejectReason: null,
    daysLate: 0,
    createdAt: "2026-11-27T00:00:00.000Z",
    installments: [],
    ...patch,
  };
}

const schedule = [
  {
    seq: 1,
    dueDate: "2026-12-04",
    principal: 1_250_000,
    interest: 11_500,
    paid: 1_261_500,
    status: "paid" as const,
  },
  {
    seq: 2,
    dueDate: "2026-12-11",
    principal: 1_250_000,
    interest: 8_600,
    paid: 0,
    status: "due" as const,
  },
  {
    seq: 3,
    dueDate: "2026-12-18",
    principal: 1_250_000,
    interest: 5_800,
    paid: 0,
    status: "due" as const,
  },
  {
    seq: 4,
    dueDate: "2026-12-25",
    principal: 1_250_000,
    interest: 2_900,
    paid: 0,
    status: "due" as const,
  },
];
const active = loan({
  status: "active",
  installments: schedule,
  outstanding: 3_767_300,
});

type Fixture = { name: string; element: ReactElement; primary: number };

export const borrowerFixtures: Fixture[] = [
  {
    name: "sign-in",
    element: createElement(SignIn, { side: "borrower" }),
    primary: 1,
  },
  {
    name: "identity",
    element: createElement(IdentityCard, {
      status: "pending",
      busy: null,
      onStart: noop,
      onRefresh: noop,
    }),
    primary: 1,
  },
  {
    name: "identity-failed",
    element: createElement(IdentityCard, {
      status: "failed",
      busy: null,
      onStart: noop,
      onRefresh: noop,
    }),
    primary: 1,
  },
  {
    name: "choose",
    element: createElement(ChooseProduct, { onLoan: noop }),
    // The invoice product is not available yet, so only the loan is offered.
    primary: 1,
  },
  {
    name: "apply",
    element: createElement(ApplyForm, { busy: null, onSubmit: noop }),
    primary: 1,
  },
  {
    name: "verify-online",
    element: createElement(VerifyCard, {
      loan: loan({ status: "verifying", monthlyIncome: null }),
      connect: true,
      busy: null,
      onConnect: noop,
      onRefresh: noop,
      onCancel: noop,
    }),
    primary: 1,
  },
  {
    name: "verify-offline",
    element: createElement(VerifyCard, {
      loan: loan({ status: "verifying", monthlyIncome: null }),
      connect: false,
      busy: null,
      onConnect: noop,
      onRefresh: noop,
      onCancel: noop,
    }),
    // Nothing can be done until the bank check is set up.
    primary: 0,
  },
  {
    name: "demo-bank",
    element: createElement(DemoBankCard, {
      persona: "warung_qris_lancar",
      onPersona: noop,
      busy: null,
      onRead: noop,
      onBack: noop,
    }),
    primary: 1,
  },
  {
    name: "scoring",
    element: createElement(ScoringCard),
    primary: 0,
  },
  {
    name: "score-result",
    element: createElement(ScoreResultCard, {
      loan: loan({ status: "open" }),
      onDone: noop,
    }),
    primary: 1,
  },
  {
    name: "verify-demo",
    element: createElement(VerifyCard, {
      loan: loan({ status: "verifying", monthlyIncome: null }),
      connect: false,
      demo: true,
      busy: null,
      onConnect: noop,
      onDemo: noop,
      onRefresh: noop,
      onCancel: noop,
    }),
    primary: 1,
  },
  {
    name: "waiting",
    element: createElement(WaitingCard, {
      loan: loan({ funded: 2_000_000 }),
      busy: null,
      onCancel: noop,
    }),
    // Nothing to do but wait: the page checks for a lender by itself.
    primary: 0,
  },
  {
    name: "waiting-reduced",
    element: createElement(WaitingCard, {
      loan: loan({
        grade: "B",
        aprBps: 1_050,
        amount: 6_100_000,
        requested: 20_000_000,
        funded: 3_000_000,
      }),
      busy: null,
      onCancel: noop,
    }),
    primary: 0,
  },
  {
    name: "rejected",
    element: createElement(RejectedCard, {
      loan: loan({ status: "rejected", grade: "D", rejectReason: "GRADE_D" }),
      onNew: noop,
    }),
    primary: 1,
  },
  {
    name: "rejected-small",
    element: createElement(RejectedCard, {
      loan: loan({
        status: "rejected",
        grade: "C",
        rejectReason: "BELOW_MINIMUM",
      }),
      onNew: noop,
    }),
    primary: 1,
  },
  {
    name: "rejected-dscr",
    element: createElement(RejectedCard, {
      loan: loan({
        status: "rejected",
        grade: "B",
        rejectReason: "DSCR_TOO_LOW",
      }),
      onNew: noop,
    }),
    primary: 1,
  },
  {
    name: "rejected-anomaly",
    element: createElement(RejectedCard, {
      loan: loan({
        status: "rejected",
        grade: "D",
        rejectReason: "ANOMALY",
      }),
      onNew: noop,
    }),
    primary: 1,
  },
  {
    name: "rejected-defaulted",
    element: createElement(RejectedCard, {
      loan: loan({
        status: "rejected",
        grade: "D",
        rejectReason: "DEFAULTED",
      }),
      onNew: noop,
    }),
    primary: 1,
  },
  {
    name: "repaying",
    element: createElement(RepayingCard, { loan: active, busy: null, run }),
    primary: 1,
  },
  {
    name: "repaying-needs-saldo",
    element: createElement(RepayingCard, {
      loan: active,
      busy: null,
      run,
      balance: 0,
      onTopUp: noop,
    }),
    primary: 1,
  },
  {
    name: "repaying-just-paid-out",
    element: createElement(RepayingCard, {
      loan: loan({
        status: "active",
        installments: schedule.map((row) => ({
          ...row,
          paid: 0,
          status: "due" as const,
        })),
        outstanding: 5_028_800,
      }),
      busy: null,
      run,
      balance: 5_000_000,
      onTopUp: noop,
    }),
    primary: 1,
  },
  {
    name: "defaulted",
    element: createElement(DefaultedCard, {
      loan: loan({
        status: "defaulted",
        installments: schedule,
        outstanding: 3_767_300,
        daysLate: 91,
      }),
      busy: null,
      run,
      balance: 5_000_000,
      onTopUp: noop,
    }),
    primary: 1,
  },
  {
    name: "repaid",
    element: createElement(RepaidCard, {
      loan: loan({ status: "repaid" }),
      onNew: noop,
    }),
    primary: 1,
  },
];

export const lenderFixtures: Fixture[] = [
  {
    name: "sign-in",
    element: createElement(SignIn, { side: "lender" }),
    primary: 1,
  },
  {
    name: "home",
    element: createElement(LenderHome, {
      overview: {
        borrowing: [],
        open: [
          loan(),
          loan({
            id: "l2",
            businessName: "Kios Pak Budi",
            amount: 12_000_000,
            tenorDays: 84,
            totalDue: 12_396_000,
          }),
        ],
        lending: [
          { ...active, myShare: 3_000_000, received: 1_000_000 },
          loan({
            id: "l3",
            status: "repaid",
            myShare: 2_000_000,
            installments: schedule.map((row) => ({
              ...row,
              paid: row.principal + row.interest,
              status: "paid" as const,
            })),
          }),
        ],
      },
      saldo: 20_000_000,
      busy: null,
      onFund: noop,
      onTopUp: noop,
    }),
    // One "Danai" per request; each asks again before it commits.
    primary: 2,
  },
  {
    name: "home-without-saldo",
    element: createElement(LenderHome, {
      overview: { borrowing: [], open: [loan()], lending: [] },
      saldo: 0,
      busy: null,
      onFund: noop,
      onTopUp: noop,
    }),
    primary: 1,
  },
  {
    name: "empty",
    element: createElement(LenderHome, {
      overview: { borrowing: [], open: [], lending: [] },
      saldo: 0,
      busy: null,
      onFund: noop,
      onTopUp: noop,
    }),
    primary: 0,
  },
];
