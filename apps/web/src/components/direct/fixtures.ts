/** Every level 1 screen with sample data, for the render test and for previews. */
import { createElement, type ReactElement } from "react";
import type { DirectLoan } from "../../lib/direct";
import {
  ApplyForm,
  BankPicker,
  ChooseProduct,
  DefaultedCard,
  IdentityCard,
  InvoiceApplyForm,
  OfferCard,
  RejectedCard,
  RepaidCard,
  RepayingCard,
  ScoringCard,
  VerifyCard,
  WaitingCard,
} from "./borrower-screens";
import { FundConfirm, LenderHome } from "./lender-screens";
import { SendForm } from "./send-form";
import { SignIn } from "./sign-in";
import { UsdcTopupView } from "./usdc-topup";

const noop = () => {};
const run = async () => {};

function loan(patch: Partial<DirectLoan> = {}): DirectLoan {
  return {
    id: "l1",
    product: "cashflow",
    invoice: null,
    status: "open",
    businessName: "Warung Bu Sari",
    purpose: "Tambah stok dagangan",
    amount: 5_000_000,
    aprBps: 1_200,
    tenorDays: 28,
    totalDue: 5_072_000,
    lenderDue: 5_060_000,
    lateFee: 0,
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

function invoiceLoan(patch: Partial<DirectLoan> = {}): DirectLoan {
  return loan({
    id: "inv",
    product: "invoice",
    businessName: "Kafe Senja",
    purpose: "Beli bahan baku",
    amount: 56_000_000,
    requested: 56_000_000,
    aprBps: 1_050,
    tenorDays: 45,
    totalDue: 56_724_932,
    lenderDue: 56_621_000,
    lateFee: 0,
    grade: "B",
    score: 77,
    dscr: 1.41,
    invoice: {
      buyerName: "PT Sinar Ritel Nusantara",
      amount: 80_000_000,
      dueDate: "2027-01-11",
      buyerPayments: 3,
    },
    ...patch,
  });
}

const invoiceActive = invoiceLoan({
  status: "active",
  outstanding: 56_724_932,
  installments: [
    {
      seq: 1,
      dueDate: "2027-01-11",
      principal: 56_000_000,
      interest: 724_932,
      paid: 0,
      status: "due",
    },
  ],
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
    element: createElement(ChooseProduct, {
      onLoan: noop,
      onInvoice: noop,
    }),
    primary: 1,
  },
  {
    name: "choose-no-invoice",
    element: createElement(ChooseProduct, { onLoan: noop }),
    primary: 1,
  },
  {
    name: "invoice-apply",
    element: createElement(InvoiceApplyForm, { busy: null, onSubmit: noop }),
    primary: 1,
  },
  {
    name: "invoice-verify",
    element: createElement(VerifyCard, {
      loan: invoiceLoan({ status: "verifying", amount: 0, invoice: null }),
      available: true,
      connect: false,
      busy: null,
      onPickBank: noop,
      onRefresh: noop,
      onCancel: noop,
    }),
    primary: 1,
  },
  {
    name: "invoice-waiting",
    element: createElement(WaitingCard, {
      loan: invoiceLoan({ funded: 20_000_000 }),
      busy: null,
      onCancel: noop,
    }),
    primary: 0,
  },
  {
    name: "invoice-closed",
    element: createElement(WaitingCard, {
      loan: invoiceLoan({ tenorDays: 5 }),
      busy: null,
      onCancel: noop,
    }),
    primary: 1,
  },
  {
    name: "invoice-repaying",
    element: createElement(RepayingCard, {
      loan: invoiceActive,
      busy: null,
      run,
      balance: 60_000_000,
      onTopUp: noop,
    }),
    primary: 1,
  },
  {
    name: "invoice-rejected-paid",
    element: createElement(RejectedCard, {
      loan: invoiceLoan({ status: "rejected", rejectReason: "INVOICE_PAID" }),
      onNew: noop,
    }),
    primary: 1,
  },
  {
    name: "invoice-rejected-small",
    element: createElement(RejectedCard, {
      loan: invoiceLoan({
        status: "rejected",
        rejectReason: "BELOW_MINIMUM",
      }),
      onNew: noop,
    }),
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
      available: true,
      connect: true,
      busy: null,
      onPickBank: noop,
      onRefresh: noop,
      onCancel: noop,
    }),
    primary: 1,
  },
  {
    name: "verify-offline",
    element: createElement(VerifyCard, {
      loan: loan({ status: "verifying", monthlyIncome: null }),
      available: false,
      connect: false,
      busy: null,
      onPickBank: noop,
      onRefresh: noop,
      onCancel: noop,
    }),
    // Nothing can be done until a bank check is set up.
    primary: 0,
  },
  {
    name: "verify-demo",
    element: createElement(VerifyCard, {
      loan: loan({ status: "verifying", monthlyIncome: null }),
      available: true,
      connect: false,
      busy: null,
      onPickBank: noop,
      onRefresh: noop,
      onCancel: noop,
    }),
    primary: 1,
  },
  {
    name: "bank-picker",
    element: createElement(BankPicker, {
      product: "cashflow",
      demo: true,
      connect: false,
      busy: null,
      onSimulate: noop,
      onConnect: noop,
      onBack: noop,
    }),
    primary: 0,
  },
  {
    name: "bank-picker-connected",
    element: createElement(BankPicker, {
      product: "cashflow",
      demo: false,
      connect: true,
      busy: null,
      onSimulate: noop,
      onConnect: noop,
      onBack: noop,
    }),
    primary: 1,
  },
  {
    name: "bank-picker-unavailable",
    element: createElement(BankPicker, {
      product: "cashflow",
      demo: false,
      connect: false,
      busy: null,
      onSimulate: noop,
      onConnect: noop,
      onBack: noop,
    }),
    primary: 0,
  },
  {
    name: "bank-picker-invoice",
    element: createElement(BankPicker, {
      product: "invoice",
      demo: true,
      connect: false,
      busy: null,
      onSimulate: noop,
      onConnect: noop,
      onBack: noop,
    }),
    primary: 0,
  },
  {
    name: "offer",
    element: createElement(OfferCard, {
      loan: loan({ status: "offered" }),
      busy: null,
      onAccept: noop,
      onDecline: noop,
    }),
    primary: 1,
  },
  {
    name: "invoice-offer",
    element: createElement(OfferCard, {
      loan: invoiceLoan({ status: "offered" }),
      busy: null,
      onAccept: noop,
      onDecline: noop,
    }),
    primary: 1,
  },
  {
    name: "repaying-late",
    element: createElement(RepayingCard, {
      loan: loan({
        status: "active",
        installments: schedule,
        outstanding: 3_767_300,
        daysLate: 3,
        lateFee: 3_775,
      }),
      busy: null,
      run,
      balance: 5_000_000,
      onTopUp: noop,
    }),
    primary: 1,
  },
  {
    name: "scoring",
    element: createElement(ScoringCard),
    primary: 0,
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
  {
    name: "send-money",
    element: createElement(SendForm, {
      balance: 5_000_000,
      busy: null,
      onSend: noop,
      onCancel: noop,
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
          loan({ aprBps: 900 }),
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
    name: "home-invoice",
    element: createElement(LenderHome, {
      overview: {
        borrowing: [],
        open: [invoiceLoan({ funded: 20_000_000 })],
        lending: [{ ...invoiceActive, myShare: 5_600_000 }],
      },
      saldo: 20_000_000,
      busy: null,
      onFund: noop,
      onTopUp: noop,
    }),
    primary: 1,
  },
  {
    name: "fund-confirm",
    element: createElement(FundConfirm, {
      amount: 2_000_000,
      businessName: "Warung Bu Sari",
      busy: false,
      locked: false,
      onConfirm: noop,
      onBack: noop,
    }),
    primary: 1,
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
  {
    name: "usdc",
    element: createElement(UsdcTopupView, {
      wallets: ["0x52908400098527886E0F7030069857D2E4169EE7"],
      from: "0x52908400098527886E0F7030069857D2E4169EE7",
      onFrom: noop,
      info: {
        chainId: 84532,
        idrPerUsdc: 18_385.62,
        updatedAt: "2026-11-27T10:00:00.000Z",
        balance: "20000000",
      },
      raw: "10",
      onRaw: noop,
      busy: false,
      message: null,
      onQuote: noop,
      onSwap: noop,
      quote: null,
    }),
    primary: 0,
  },
  {
    name: "usdc-quoted",
    element: createElement(UsdcTopupView, {
      wallets: ["0x52908400098527886E0F7030069857D2E4169EE7"],
      from: "0x52908400098527886E0F7030069857D2E4169EE7",
      onFrom: noop,
      info: {
        chainId: 84532,
        idrPerUsdc: 18_385.62,
        updatedAt: "2026-11-27T10:00:00.000Z",
        balance: "20000000",
      },
      raw: "10",
      onRaw: noop,
      busy: false,
      message: null,
      onQuote: noop,
      onSwap: noop,
      quote: { idr: 183_856 },
    }),
    primary: 0,
  },
];
