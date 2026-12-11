/** Every level 1 screen with sample data, for the render test and for previews. */
import { createElement, type ReactElement } from "react";
import type { DirectLoan, MandateLimits } from "../../lib/direct";

const MANDATE_LIMITS: MandateLimits = {
  minAprBps: { min: 750, max: 1_200 },
  borrowerMaxAprBps: { min: 750, max: 1_200, default: 1_200 },
  tenorDays: { min: 90, max: 1_080 },
  minShare: 100_000,
  approvalHours: 24,
};

import { BayarQris } from "./bayar-qris";
import {
  ApplyForm,
  BankPicker,
  BuyerWaitCard,
  ChooseProduct,
  DefaultedCard,
  ExpiredCard,
  HubungkanSumber,
  IdentityCard,
  InvoiceApplyForm,
  OfferCard,
  RejectedCard,
  RepaidCard,
  RepayingCard,
  RingkasProses,
  ScoringCard,
  VerifyCard,
  WaitingCard,
} from "./borrower-screens";
import { InvoiceConfirmView } from "./confirm-screens";
import { JourneyBar } from "./journey";
import { FundConfirm, LenderHome, RequestDetail } from "./lender-screens";
import { MandatForm, MandatPanel } from "./mandat";
import { MetricsView } from "./metrics-view";
import { SaldoRingkas } from "./saldo-ringkas";
import { SendForm } from "./send-form";
import { SignIn } from "./sign-in";
import { UsdcTopupView } from "./usdc-topup";
import { WalletPanel } from "./wallet-panel";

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
    tenorDays: 90,
    everyDays: 30,
    totalDue: 5_072_000,
    lenderDue: 5_060_000,
    lateFee: 0,
    fundingEndsAt: null,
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

/** The day `n` days from today, as the API writes dates, so the samples never go stale. */
const hari = (n: number): string =>
  new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

const schedule = [
  {
    seq: 1,
    dueDate: hari(0),
    principal: 1_250_000,
    interest: 11_500,
    paid: 1_261_500,
    status: "paid" as const,
  },
  {
    seq: 2,
    dueDate: hari(30),
    principal: 1_250_000,
    interest: 8_600,
    paid: 0,
    status: "due" as const,
  },
  {
    seq: 3,
    dueDate: hari(60),
    principal: 1_250_000,
    interest: 5_800,
    paid: 0,
    status: "due" as const,
  },
  {
    seq: 4,
    dueDate: hari(90),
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
    primary: 0,
  },
  {
    name: "choose-again",
    element: createElement(ChooseProduct, {
      onLoan: noop,
      loans: [
        loan({
          status: "rejected",
          rejectReason: "DSCR_TOO_LOW",
          amount: 7_000_000,
        }),
      ],
    }),
    primary: 0,
  },
  {
    name: "bayar-qris",
    element: createElement(BayarQris, {
      saldo: 100_000,
      onBayar: async () => {},
      onBatal: noop,
    }),
    // Scanning needs no primary button; paying is a held button.
    primary: 0,
  },
  {
    name: "choose-no-invoice",
    element: createElement(ChooseProduct, { onLoan: noop }),
    primary: 0,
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
      busy: null,
      onSimulate: noop,
      onBack: noop,
    }),
    primary: 0,
  },
  {
    name: "bank-picker-connected",
    element: createElement(HubungkanSumber, {
      busy: null,
      onSend: noop,
      onPortal: noop,
      onBack: noop,
      portal: { bank: true },
      progress: {
        bank: "none",
        qris: "none",
        invoice: "none",
        ideb: "received",
      },
      sites: {
        bank: "https://sumber.example/bank",
        qris: "https://sumber.example/qris",
        payroll: "https://sumber.example/hr",
        ideb: "https://sumber.example/ideb",
        invoice: "https://sumber.example/efaktur",
      },
    }),
    primary: 1,
  },
  {
    name: "bank-picker-unavailable",
    element: createElement(BankPicker, {
      product: "cashflow",
      demo: false,
      busy: null,
      onSimulate: noop,
      onBack: noop,
    }),
    primary: 0,
  },
  {
    name: "bank-picker-invoice",
    element: createElement(BankPicker, {
      product: "invoice",
      demo: true,
      busy: null,
      onSimulate: noop,
      onBack: noop,
    }),
    primary: 0,
  },
  {
    // Builder pages: the bank is in, the invoice comes from e-Faktur next.
    name: "bank-picker-invoice-builder",
    element: createElement(BankPicker, {
      product: "invoice",
      demo: false,
      busy: null,
      onSimulate: noop,
      onBack: noop,
      progress: { bank: "received", qris: "none", invoice: "none" },
      portal: { onOpen: noop, onCheck: noop },
    }),
    primary: 1,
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
    name: "home-unfinished",
    element: createElement(RingkasProses, {
      loan: loan({ funded: 2_000_000 }),
      stage: "waiting",
      onLanjut: noop,
    }),
    primary: 1,
  },
  {
    name: "home-unfinished-offer",
    element: createElement(RingkasProses, {
      loan: loan({ status: "offered" }),
      stage: "offer",
      onLanjut: noop,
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
    name: "repaying-spent",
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
      balance: 3_000,
      onTopUp: noop,
    }),
    primary: 1,
  },
  {
    name: "journey",
    element: createElement(JourneyBar, {
      product: "invoice",
      stage: "waiting",
    }),
    primary: 0,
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
  {
    name: "waiting-dated",
    element: createElement(WaitingCard, {
      loan: loan({ fundingEndsAt: "2026-12-05" }),
      busy: null,
      onCancel: noop,
    }),
    primary: 0,
  },
  {
    name: "confirm-wait",
    element: createElement(BuyerWaitCard, {
      loan: invoiceLoan({ status: "confirming" }),
      link: "https://contoh.test/confirm?loan=inv&kode=abc",
      busy: null,
      onCopy: noop,
      onRefresh: noop,
      onCancel: noop,
    }),
    primary: 1,
  },
  {
    name: "expired",
    element: createElement(ExpiredCard, {
      loan: loan({ status: "cancelled", rejectReason: "UNFILLED" }),
      onNew: noop,
    }),
    primary: 1,
  },
  {
    name: "rejected-evidence",
    element: createElement(RejectedCard, {
      loan: loan({ status: "rejected", rejectReason: "QRIS_REQUIRED" }),
      onNew: noop,
    }),
    primary: 1,
  },
  {
    name: "rejected-buyer",
    element: createElement(RejectedCard, {
      loan: invoiceLoan({ status: "rejected", rejectReason: "BUYER_DENIED" }),
      onNew: noop,
    }),
    primary: 1,
  },
  {
    name: "saldo",
    element: createElement(WalletPanel, {
      awal: "isi",
      wallet: {
        balance: 1_000_000,
        topupAvailable: true,
        entries: [],
        transfers: [],
      },
      busy: null,
      run,
    }),
    // The sheet's action is a button held down, not a primary button.
    primary: 0,
  },
  {
    name: "saldo-pending",
    element: createElement(WalletPanel, {
      wallet: {
        balance: 0,
        topupAvailable: true,
        entries: [],
        transfers: [
          {
            id: "t1",
            kind: "topup",
            status: "pending",
            amount: 250_000,
            qrString: null,
            paymentUrl: "https://contoh.test/bayar/1",
            bank: null,
            accountHolder: null,
            accountLast4: null,
            failureCode: null,
            createdAt: "2026-11-27T00:00:00.000Z",
          },
        ],
      },
      busy: null,
      run,
    }),
    primary: 0,
  },
  {
    name: "saldo-qris",
    element: createElement(WalletPanel, {
      wallet: {
        balance: 0,
        topupAvailable: true,
        entries: [],
        transfers: [
          {
            id: "t2",
            kind: "topup",
            status: "pending",
            amount: 250_000,
            qrString: "00020101021226660014ID.CO.QRIS.WWW",
            bank: "QRIS",
            accountHolder: null,
            accountLast4: null,
            failureCode: null,
            createdAt: "2026-12-07T00:00:00.000Z",
          },
        ],
      },
      busy: null,
      run,
      demoTools: true,
    }),
    primary: 0,
  },
  {
    name: "saldo-transfer-bank",
    element: createElement(WalletPanel, {
      wallet: {
        balance: 0,
        topupAvailable: true,
        entries: [],
        transfers: [
          {
            id: "t2",
            kind: "topup",
            status: "pending",
            amount: 250_000,
            qrString: null,
            accountNumber: "8808123456789012",
            bank: "BCA",
            accountHolder: null,
            accountLast4: null,
            failureCode: null,
            createdAt: "2026-12-07T00:00:00.000Z",
          },
        ],
      },
      busy: null,
      run,
    }),
    primary: 0,
  },
  {
    name: "saldo-ringkas",
    element: createElement(SaldoRingkas, {
      wallet: {
        balance: 5_740_245,
        topupAvailable: true,
        entries: [],
        transfers: [
          {
            id: "t3",
            kind: "withdraw",
            status: "succeeded",
            amount: 500_000,
            qrString: null,
            bank: "GOPAY",
            accountHolder: "Sarah",
            accountLast4: "5727",
            failureCode: null,
            createdAt: "2026-12-07T00:00:00.000Z",
          },
        ],
      },
    }),
    primary: 0,
  },
  {
    name: "identity-lender",
    element: createElement(IdentityCard, {
      side: "lender",
      status: "pending",
      busy: null,
      onStart: noop,
      onRefresh: noop,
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
        filled: [
          loan({
            id: "terdanai-1",
            businessName: "Toko Kain Bu Wati",
            status: "active",
            amount: 8_000_000,
            funded: 8_000_000,
          }),
        ],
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
          {
            ...active,
            myShare: 3_000_000,
            received: 1_000_000,
            // Recorded on the public ledger (DIRECT_ONCHAIN): a quiet link.
            chain: {
              status: "active",
              loanId: `0x${"ab".repeat(32)}`,
              bookAddress: "0x82Db1D8a1d07d5c6fbB0a3A5B4d84a3b1e6A2C10",
            },
          },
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
    // The first request is open beside the list; its "Danai" asks again before it commits.
    primary: 1,
  },
  {
    // Stage 2: a lender with their own wallet. The open request is on the
    // public book, so it is funded straight from the wallet; funded loans hand
    // returns (and a cancelled request's share) back to the wallet.
    name: "home-wallet",
    element: createElement(LenderHome, {
      overview: {
        borrowing: [],
        filled: [],
        open: [
          loan({
            id: "l5",
            chain: {
              status: "open",
              loanId: `0x${"cd".repeat(32)}`,
              bookAddress: "0x82Db1D8a1d07d5c6fbB0a3A5B4d84a3b1e6A2C10",
            },
          }),
        ],
        lending: [
          {
            ...active,
            id: "l6",
            myShare: 2_000_000,
            myWalletShare: 2_000_000,
            received: 400_000,
            walletTaken: 0,
            chain: {
              ...{
                status: "open",
                loanId: `0x${"cd".repeat(32)}`,
                bookAddress: "0x82Db1D8a1d07d5c6fbB0a3A5B4d84a3b1e6A2C10",
              },
              status: "active",
            },
          },
          loan({
            id: "l7",
            status: "cancelled",
            myShare: 1_000_000,
            myWalletShare: 1_000_000,
            chain: {
              ...{
                status: "open",
                loanId: `0x${"cd".repeat(32)}`,
                bookAddress: "0x82Db1D8a1d07d5c6fbB0a3A5B4d84a3b1e6A2C10",
              },
              status: "cancelled",
            },
          }),
        ],
      },
      saldo: 0,
      dayaWallet: 3_000_000,
      klaim: {
        l6: {
          units: "40000000",
          rupiah: 400_000,
          refundable: { units: "0", rupiah: 0 },
        },
        l7: {
          units: "0",
          rupiah: 0,
          refundable: { units: "100000000", rupiah: 1_000_000 },
        },
      },
      langkah: "Mengirim dana",
      onAmbil: noop,
      busy: null,
      onFund: noop,
      onTopUp: noop,
    }),
    primary: 1,
  },
  {
    name: "home-invoice",
    element: createElement(LenderHome, {
      overview: {
        borrowing: [],
        filled: [],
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
    // Stage 3: an invoice funded from the lender's wallet. The right to its
    // payment is a proof the wallet holds; it is taken out per proof.
    name: "home-invoice-wallet",
    element: createElement(LenderHome, {
      overview: {
        borrowing: [],
        filled: [],
        open: [],
        lending: [
          {
            ...invoiceActive,
            id: "inv-w",
            myShare: 20_000_000,
            myWalletShare: 20_000_000,
            walletTaken: 0,
            status: "repaid",
            chain: {
              status: "repaid",
              loanId: `0x${"ef".repeat(32)}`,
              bookAddress: `0x${"5a".repeat(20)}`,
              tokenAddress: `0x${"9b".repeat(20)}`,
            },
          },
        ],
      },
      saldo: 0,
      dayaWallet: 0,
      klaim: {
        "inv-w": {
          units: "2025000000",
          rupiah: 20_250_000,
          refundable: { units: "0", rupiah: 0 },
          tokens: [
            {
              tokenId: "1000042",
              claimable: { units: "2025000000", rupiah: 20_250_000 },
              refundable: { units: "0", rupiah: 0 },
            },
          ],
        },
      },
      onAmbil: noop,
      busy: null,
      onFund: noop,
      onTopUp: noop,
    }),
    primary: 0,
  },
  {
    name: "request-first-lender",
    element: createElement(RequestDetail, {
      loan: loan({
        aprBps: null,
        maxAprBps: 1_000,
        rateBounds: { min: 750, max: 1_000 },
      }),
      saldo: 10_000_000,
      busy: null,
      onFund: noop,
      onTopUp: noop,
      verified: true,
    }),
    primary: 1,
  },
  {
    name: "request-rate-set",
    element: createElement(RequestDetail, {
      loan: loan({ aprBps: 950, rateBounds: null }),
      saldo: 10_000_000,
      busy: null,
      onFund: noop,
      onTopUp: noop,
      verified: true,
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
      overview: { borrowing: [], open: [loan()], filled: [], lending: [] },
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
      overview: { borrowing: [], open: [], filled: [], lending: [] },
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
  {
    name: "home-unverified",
    element: createElement(LenderHome, {
      overview: { borrowing: [], open: [loan()], filled: [], lending: [] },
      saldo: 5_000_000,
      busy: null,
      verified: false,
      onFund: noop,
      onTopUp: noop,
    }),
    primary: 1,
  },
  {
    name: "metrics",
    element: createElement(MetricsView, {
      metrics: {
        scored: 10,
        passed: 7,
        listed: 6,
        filledInTime: 3,
        disbursed: 3,
        defaulted: 0,
        due: 2,
        repaidOnTime: 1,
        hoursToDisburse: 30,
      },
    }),
    primary: 0,
  },
  {
    name: "mandat-form",
    element: createElement(MandatForm, {
      awal: null,
      limits: MANDATE_LIMITS,
      saldoOnchain: true,
      busy: null,
      onSimpan: () => {},
      onLewati: () => {},
    }),
    primary: 1,
  },
  {
    name: "mandat-panel",
    element: createElement(MandatPanel, {
      mandat: {
        minAprBps: 900,
        minNetBps: 750,
        grades: ["A", "B"],
        maxPerLoan: 20_000_000,
        minTenorDays: 14,
        maxTenorDays: 3_650,
        allocation: 100_000_000,
        used: 15_000_000,
        mode: "manual",
        active: true,
        permit: "none",
        updatedAt: "2026-12-12T02:00:00.000Z",
      },
      matches: [
        {
          id: "m1",
          loanId: "l1",
          product: "cashflow",
          businessName: "Warung Bu Sari",
          grade: "A",
          tenorDays: 90,
          amount: 15_000_000,
          aprBps: 900,
          netBps: 750,
          minAprBps: 900,
          mode: "manual",
          status: "pending",
          expiresAt: "2099-01-01T00:00:00.000Z",
          createdAt: "2026-12-12T02:00:00.000Z",
        },
        {
          id: "m2",
          loanId: "l2",
          product: "cashflow",
          businessName: "Kios Pak Budi",
          grade: "B",
          tenorDays: 180,
          amount: 5_000_000,
          aprBps: 1_000,
          netBps: 850,
          minAprBps: 900,
          mode: "auto",
          status: "funded",
          expiresAt: null,
          createdAt: "2026-12-11T02:00:00.000Z",
        },
      ],
      busy: null,
      onUbah: () => {},
      onJeda: () => {},
      onDanai: () => {},
      onTolak: () => {},
      onAtur: () => {},
    }),
    primary: 1,
  },
];

const buyerView = {
  status: "waiting" as const,
  mine: false,
  sellerName: "Kafe Senja",
  buyerName: "PT Sinar Ritel Nusantara",
  invoiceAmount: 80_000_000,
  issueDate: "2026-11-12",
  dueDate: "2027-01-11",
  owed: 0,
  paying: false,
  paid: false,
  account: null,
  demo: false,
};

export const buyerFixtures: Fixture[] = [
  {
    name: "buyer-waiting",
    element: createElement(InvoiceConfirmView, {
      invoice: { ...buyerView },
      busy: null,
      onAnswer: noop,
      onPay: noop,
      onSimulate: noop,
    }),
    primary: 1,
  },
  {
    name: "buyer-confirmed",
    element: createElement(InvoiceConfirmView, {
      invoice: { ...buyerView, status: "confirmed", mine: true },
      busy: null,
      onAnswer: noop,
      onPay: noop,
      onSimulate: noop,
    }),
    primary: 0,
  },
  {
    name: "buyer-pay",
    element: createElement(InvoiceConfirmView, {
      invoice: {
        ...buyerView,
        status: "confirmed",
        mine: true,
        paying: true,
        owed: 56_000_000,
      },
      busy: null,
      onAnswer: noop,
      onPay: noop,
      onSimulate: noop,
    }),
    primary: 1,
  },
  {
    name: "buyer-account",
    element: createElement(InvoiceConfirmView, {
      invoice: {
        ...buyerView,
        status: "confirmed",
        mine: true,
        paying: true,
        demo: true,
        account: {
          id: "t",
          bank: "BNI",
          accountNumber: "8808999998766541",
          amount: 80_000_000,
        },
      },
      busy: null,
      onAnswer: noop,
      onPay: noop,
      onSimulate: noop,
    }),
    primary: 0,
  },
  {
    name: "buyer-paid",
    element: createElement(InvoiceConfirmView, {
      invoice: { ...buyerView, status: "confirmed", mine: true, paid: true },
      busy: null,
      onAnswer: noop,
      onPay: noop,
      onSimulate: noop,
    }),
    primary: 0,
  },
  {
    name: "buyer-closed",
    element: createElement(InvoiceConfirmView, {
      invoice: { ...buyerView, status: "closed" },
      busy: null,
      onAnswer: noop,
      onPay: noop,
      onSimulate: noop,
    }),
    primary: 0,
  },
];
