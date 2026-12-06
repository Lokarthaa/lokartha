/** Every borrower screen with sample data, for the render test and for previews. */
import { createElement, type ReactElement } from "react";
import type { ApplicationView, LoanView, NeobankView } from "../../lib/api";
import { CardView } from "./card";
import { ChooseLoanScreen } from "./choose-loan";
import { ConsentScreen } from "./consent";
import { IdentityScreen } from "./identity";
import { IncomeScreen } from "./income";
import { LoanScreen } from "./loan-status";
import { MembershipScreen } from "./membership";
import { ConsentList, MyData } from "./my-data";
import { CardPay, QrisPay } from "./pay";
import { PayoutForm } from "./payout";
import { SignInScreen } from "./sign-in";

const noop = () => {};
const run = async () => {};

const koperasi = [{ id: "k1", slug: "maju", name: "Koperasi Maju Bersama" }];
const banks = [{ code: "CENAIDJA", name: "BCA" }];

const application = {
  id: "a1",
  koperasiId: "k1",
  segment: "micro",
  amount: 5_000_000,
  tenorDays: 30,
  tenorWeeks: 5,
  applicationRef: "APP-0001",
  applicationDate: "2026-11-27",
} as ApplicationView;

function loan(patch: Partial<LoanView> = {}): LoanView {
  return {
    id: "l1",
    applicationId: "a1",
    koperasiId: "k1",
    segment: "micro",
    status: "active",
    grade: "A",
    decisionMode: "auto",
    decisionNote: null,
    checks: {},
    requested: 5_000_000,
    creditLine: 6_300_000,
    principal: 5_000_000,
    aprBps: 900,
    tenorDays: 30,
    repayment: "weekly",
    tranches: {
      juniorBps: 2_000,
      junior: 1_000_000,
      senior: 4_000_000,
      seniorRateBps: 700,
      seniorOwed: 4_023_000,
      seniorPaid: 1_000_000,
      juniorPaid: 0,
    },
    outstanding: 3_750_000,
    daysPastDue: 0,
    escalationLevel: 0,
    disbursedAt: "2026-11-20T00:00:00.000Z",
    closedAt: null,
    installments: [
      {
        seq: 1,
        dueDate: "2026-11-27",
        principal: 1_250_000,
        interest: 8_000,
        paid: 1_258_000,
        status: "paid",
      },
      {
        seq: 2,
        dueDate: "2026-12-04",
        principal: 1_250_000,
        interest: 6_000,
        paid: 0,
        status: "due",
      },
    ],
    payments: [],
    events: [
      {
        kind: "funded",
        note: null,
        params: { junior: 1_000_000, senior: 4_000_000 },
        createdAt: "2026-11-20T00:00:00.000Z",
      },
      {
        kind: "disbursed",
        note: "Ditransfer via Xendit",
        params: { amount: 5_000_000 },
        createdAt: "2026-11-20T00:01:00.000Z",
      },
      {
        kind: "payment",
        note: null,
        params: { amount: 1_258_000, senior: 1_000_000, junior: 258_000 },
        createdAt: "2026-11-27T00:00:00.000Z",
      },
    ],
    sft: {
      tokenId: 7,
      kind: "cashflow",
      slot: "slot-7",
      value: 5_000_000,
      status: "active",
      allocations: [{ holder: "junior", value: 1_000_000 }],
    },
    ...patch,
  };
}

const card: NeobankView = {
  accountNumber: "8800 1234 5678",
  balance: 3_742_000,
  transactions: [
    {
      id: "t1",
      kind: "disbursement",
      amount: 5_000_000,
      loanId: "l1",
      note: "Setoran tunai (tiruan)",
      createdAt: "2026-11-20T00:01:00.000Z",
    },
  ],
};

const identity = {
  persona: "warung_qris_lancar" as const,
  onPersona: noop,
  busy: null,
  onDidit: noop,
  onDemo: noop,
  onRefresh: noop,
};

const income = {
  application,
  invoice: null,
  persona: "warung_qris_lancar" as const,
  busy: null,
  sites: null,
  run,
};
const noReclaim = { bank: false, qris: false, payroll: false, ideb: false };
const allReclaim = { bank: true, qris: true, payroll: true, ideb: true };

const status = {
  loan: loan(),
  koperasiId: "k1",
  xendit: false,
  demoTools: true,
  payoutBanks: banks,
  busy: null,
  run,
  onNew: noop,
};

export const screenFixtures: Array<{
  name: string;
  element: ReactElement;
  /** How many main buttons the screen offers. */
  primary: number;
}> = [
  { name: "sign-in", element: createElement(SignInScreen), primary: 1 },
  {
    name: "join",
    element: createElement(MembershipScreen, {
      koperasi,
      pending: undefined,
      busy: null,
      onSubmit: noop,
      onRefresh: noop,
    }),
    primary: 1,
  },
  {
    name: "join-waiting",
    element: createElement(MembershipScreen, {
      koperasi,
      pending: "Koperasi Maju Bersama",
      busy: null,
      onSubmit: noop,
      onRefresh: noop,
    }),
    primary: 1,
  },
  {
    name: "identity",
    element: createElement(IdentityScreen, {
      ...identity,
      status: undefined,
      didit: true,
    }),
    primary: 1,
  },
  {
    name: "identity-demo",
    element: createElement(IdentityScreen, {
      ...identity,
      status: "failed",
      didit: false,
    }),
    primary: 1,
  },
  {
    name: "identity-waiting",
    element: createElement(IdentityScreen, {
      ...identity,
      status: "pending",
      didit: true,
    }),
    primary: 1,
  },
  {
    name: "consent",
    element: createElement(ConsentScreen, {
      missing: ["cashflow_scoring", "credit_history_review"],
      busy: null,
      onAgree: noop,
    }),
    primary: 1,
  },
  {
    name: "choose",
    element: createElement(ChooseLoanScreen, { busy: null, onSubmit: noop }),
    primary: 1,
  },
  {
    name: "income-demo",
    element: createElement(IncomeScreen, { ...income, reclaim: noReclaim }),
    primary: 1,
  },
  {
    name: "income-connected",
    element: createElement(IncomeScreen, { ...income, reclaim: allReclaim }),
    primary: 1,
  },
  {
    name: "income-invoice",
    element: createElement(IncomeScreen, {
      ...income,
      application: { ...application, segment: "small", amount: 56_000_000 },
      reclaim: noReclaim,
    }),
    // The invoice button, and "send" which stays disabled until it is checked.
    primary: 2,
  },
  {
    name: "loan-active",
    element: createElement(LoanScreen, status),
    primary: 1,
  },
  {
    name: "loan-late",
    element: createElement(LoanScreen, {
      ...status,
      loan: loan({ daysPastDue: 9, escalationLevel: 2 }),
      xendit: true,
    }),
    primary: 1,
  },
  {
    name: "loan-review",
    element: createElement(LoanScreen, {
      ...status,
      loan: loan({ status: "under_review", installments: [], events: [] }),
    }),
    primary: 1,
  },
  {
    name: "loan-waiting-funds",
    element: createElement(LoanScreen, {
      ...status,
      loan: loan({ status: "awaiting_funding", installments: [], events: [] }),
    }),
    primary: 1,
  },
  {
    name: "loan-repaid",
    element: createElement(LoanScreen, {
      ...status,
      loan: loan({ status: "repaid", outstanding: 0 }),
    }),
    primary: 1,
  },
  {
    name: "loan-rejected",
    element: createElement(LoanScreen, {
      ...status,
      loan: loan({
        status: "rejected",
        decisionNote: "Plafon di bawah batas minimum segmen.",
        installments: [],
        events: [],
      }),
    }),
    primary: 1,
  },
  {
    name: "loan-defaulted",
    element: createElement(LoanScreen, {
      ...status,
      loan: loan({ status: "defaulted" }),
    }),
    primary: 1,
  },
  {
    name: "pay-card",
    element: createElement(CardPay, {
      loanId: "l1",
      outstanding: 3_750_000,
      suggested: 1_256_000,
      busy: null,
      run,
    }),
    primary: 1,
  },
  {
    name: "pay-qris",
    element: createElement(QrisPay, {
      loanId: "l1",
      outstanding: 3_750_000,
      suggested: 1_256_000,
      demoTools: true,
      busy: null,
      run,
    }),
    primary: 1,
  },
  {
    name: "card",
    element: createElement(CardView, {
      card,
      splitOnly: false,
      note: null,
      busy: null,
      onSale: noop,
      onTopup: noop,
    }),
    primary: 0,
  },
  {
    name: "payout-form",
    element: createElement(PayoutForm, {
      banks,
      busy: null,
      onSubmit: noop,
    }),
    primary: 1,
  },
  {
    name: "my-data",
    element: createElement(MyData, {
      koperasiName: "Koperasi Maju Bersama",
      koperasiId: "k1",
      payoutBanks: banks,
      showPayout: true,
      consents: [],
      busy: null,
      run,
    }),
    primary: 0,
  },
  {
    name: "my-consents",
    element: createElement(ConsentList, {
      consents: [
        {
          id: "c1",
          kind: "cashflow_scoring",
          grantedAt: "2026-11-27T00:00:00.000Z",
        },
      ],
      busy: null,
      onRevoke: noop,
    }),
    primary: 0,
  },
];
