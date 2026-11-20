import type { IdebFacility } from "../credit/ideb";

export const PERSONA_IDS = [
  "warung_qris_lancar",
  "warung_kol3_arus_kas_bagus",
  "warung_tanpa_qris",
  "warung_pinjol_tersembunyi",
  "pekerja_informal_bergaji",
  "warung_celah_10_hari",
  "warung_transfer_berputar",
  "rekening_dipakai_dua_pemohon",
] as const;

export type PersonaId = (typeof PERSONA_IDS)[number];

export type ExpectedGrade = "A" | "B" | "C" | "D";

/** Day-to-day sales of a stall or a side business. Weekdays: 0 = Sunday. */
export interface SalesSpec {
  /** Average gross sales per week, in Rupiah. */
  weeklySales: number;
  /** Week-on-week growth as a fraction (0.01 = 1% per week). */
  weeklyGrowth: number;
  /** Uniform noise applied to a whole week, as a fraction. */
  weeklyNoise: number;
  /** Pay-cycle swing: sales follow a 28-day sine of this amplitude (fraction). */
  cycleAmplitude: number;
  /** Phase of the pay-cycle swing, in radians. */
  cyclePhase: number;
  /** Uniform noise applied to a single day, as a fraction. */
  dailyNoise: number;
  openWeekdays: readonly number[];
  /** Share of daily sales settled through QRIS; 0 means no QRIS at all. */
  qrisShare: number;
  /** Distinct buyer names that pay by transfer. */
  customers: number;
  /** Customer transfers on an open day, before jitter. */
  transfersPerDay: number;
  /** Supplier purchases as a share of sales. */
  purchaseRatio: number;
  /** Supplier purchases per week: 1 or 2. */
  purchasesPerWeek: 1 | 2;
}

export interface BillSpec {
  party: string;
  description: string;
  amount: number;
  dayOfMonth: number;
}

/** Personal money flows around the account. */
export interface LivingSpec {
  /** Owner transfers to their own account, as a share of weekly sales. */
  ownerDrawShare: number;
  cashWithdrawalEveryDays: number;
  cashWithdrawalAmount: number;
  ewalletTopupEveryDays: number;
  ewalletTopupAmount: number;
  /** Own-account transfers into the business account, every N days; 0 = none. */
  ownerTopupEveryDays: number;
  bills: readonly BillSpec[];
}

export interface SalarySpec {
  employer: string;
  dayOfMonth: number;
  /** Net salary per `YYYY-MM`. */
  netByMonth: Readonly<Record<string, number>>;
}

export interface CircularSpec {
  party: string;
  pairs: number;
  /** Credit size before jitter; above Rp2 juta so it never looks like a sale. */
  amount: number;
  /** Window offset of the first round trip. */
  fromOffset: number;
  everyDays: number;
  returnAfterDays: number;
}

export interface LoanSpec {
  /** Must be one of MOCK_LENDERS. */
  lender: string;
  principal: number;
  installment: number;
  count: number;
  /** Window offset of the disbursement; installments follow weekly. */
  disbursedOffset: number;
}

export interface PersonaSpec {
  description: string;
  expectedGrade: ExpectedGrade;
  holderName: string;
  ekycName: string;
  merchantName: string;
  accountAgeMonths: number;
  sales: SalesSpec;
  living: LivingSpec;
  salary?: SalarySpec;
  /** Days of the window (offset from its start) with no transaction at all. */
  silence?: { fromOffset: number; days: number };
  circular?: CircularSpec;
  loan?: LoanSpec;
  accountReused: boolean;
  /** Fixed fingerprint shared with another applicant; otherwise derived. */
  sharedFingerprint?: string;
  ideb: readonly IdebFacility[];
}

const ALL_DAYS: readonly number[] = [0, 1, 2, 3, 4, 5, 6];

const STANDARD_BILLS: readonly BillSpec[] = [
  {
    party: "LISTRIK PRABAYAR TIRUAN",
    description: "PEMBELIAN TOKEN LISTRIK",
    amount: 450_000,
    dayOfMonth: 5,
  },
  {
    party: "INTERNET RUMAH TIRUAN",
    description: "TAGIHAN INTERNET",
    amount: 350_000,
    dayOfMonth: 15,
  },
];

const STANDARD_LIVING: LivingSpec = {
  ownerDrawShare: 0.1,
  cashWithdrawalEveryDays: 4,
  cashWithdrawalAmount: 300_000,
  ewalletTopupEveryDays: 12,
  ewalletTopupAmount: 200_000,
  ownerTopupEveryDays: 14,
  bills: STANDARD_BILLS,
};

/** A strong stall: steady, mostly QRIS, healthy margin. The A-grade baseline. */
const STRONG_SALES: SalesSpec = {
  weeklySales: 10_000_000,
  weeklyGrowth: 0.006,
  weeklyNoise: 0.1,
  cycleAmplitude: 0,
  cyclePhase: 0,
  dailyNoise: 0.12,
  openWeekdays: ALL_DAYS,
  qrisShare: 0.88,
  customers: 40,
  transfersPerDay: 2,
  purchaseRatio: 0.55,
  purchasesPerWeek: 2,
};

/** A stretched stall: shrinking, uneven weeks and thin margin. Lands in the B band. */
const WEAK_SALES: SalesSpec = {
  ...STRONG_SALES,
  weeklyGrowth: -0.02,
  weeklyNoise: 0.15,
  cycleAmplitude: 0.5,
  qrisShare: 0.92,
  purchaseRatio: 0.8,
};

/** A fading stall: weaker still, with deeper pay-cycle swings and faster decline. */
const FADING_SALES: SalesSpec = {
  ...WEAK_SALES,
  weeklyGrowth: -0.03,
  cycleAmplitude: 0.6,
};

export const PERSONA_CATALOG: Readonly<Record<PersonaId, PersonaSpec>> = {
  warung_qris_lancar: {
    description: "Penjualan stabil, QRIS cocok dengan mutasi",
    expectedGrade: "A",
    holderName: "Ratna Contoh",
    ekycName: "RATNA CONTOH",
    merchantName: "WARUNG RATNA CONTOH",
    accountAgeMonths: 30,
    sales: STRONG_SALES,
    living: STANDARD_LIVING,
    accountReused: false,
    ideb: [],
  },
  warung_kol3_arus_kas_bagus: {
    description: "Arus kas sama bagusnya, tetapi iDeb kolektibilitas 3",
    expectedGrade: "A",
    holderName: "Hendra Sampel",
    ekycName: "Hendra Sampel",
    merchantName: "WARUNG HENDRA SAMPEL",
    accountAgeMonths: 30,
    sales: STRONG_SALES,
    living: STANDARD_LIVING,
    accountReused: false,
    ideb: [
      {
        lender: "KREDIT SIGAP TIRUAN",
        type: "kredit_modal_kerja",
        outstanding: 6_500_000,
        collectibility: 3,
        daysPastDue: 96,
      },
    ],
  },
  warung_tanpa_qris: {
    description: "Hanya mutasi, tanpa QRIS",
    expectedGrade: "B",
    holderName: "Wati Fiktif",
    ekycName: "Wati Fiktif",
    merchantName: "WARUNG WATI FIKTIF",
    accountAgeMonths: 30,
    sales: { ...WEAK_SALES, qrisShare: 0, transfersPerDay: 3 },
    living: { ...STANDARD_LIVING, ownerTopupEveryDays: 7 },
    accountReused: false,
    ideb: [],
  },
  warung_pinjol_tersembunyi: {
    description: "Cicilan pinjol mingguan yang tidak disebutkan",
    expectedGrade: "B",
    holderName: "Joko Uji",
    ekycName: "Joko Uji",
    merchantName: "WARUNG JOKO UJI",
    accountAgeMonths: 30,
    sales: FADING_SALES,
    living: STANDARD_LIVING,
    loan: {
      lender: "PINJAM KILAT TIRUAN",
      principal: 3_000_000,
      installment: 420_000,
      count: 8,
      disbursedOffset: 34,
    },
    accountReused: false,
    ideb: [],
  },
  pekerja_informal_bergaji: {
    description: "Gaji bulanan dan sedikit penjualan sampingan",
    expectedGrade: "B",
    holderName: "H. Bambang Sampel, S.E.",
    ekycName: "Bambang Sampel",
    merchantName: "BAMBANG SAMPEL",
    accountAgeMonths: 5,
    sales: {
      weeklySales: 700_000,
      weeklyGrowth: 0,
      weeklyNoise: 0.3,
      cycleAmplitude: 0,
      cyclePhase: 0,
      dailyNoise: 0.3,
      openWeekdays: [6, 0],
      qrisShare: 0,
      customers: 10,
      transfersPerDay: 2,
      purchaseRatio: 0.5,
      purchasesPerWeek: 1,
    },
    living: {
      ownerDrawShare: 0,
      cashWithdrawalEveryDays: 6,
      cashWithdrawalAmount: 400_000,
      ewalletTopupEveryDays: 11,
      ewalletTopupAmount: 150_000,
      ownerTopupEveryDays: 0,
      bills: [
        ...STANDARD_BILLS,
        {
          party: "PEMILIK KONTRAKAN CONTOH",
          description: "SEWA KONTRAKAN",
          amount: 1_200_000,
          dayOfMonth: 3,
        },
      ],
    },
    salary: {
      employer: "CV KARYA BANGUN TIRUAN",
      dayOfMonth: 25,
      netByMonth: {
        "2026-07": 9_000_000,
        "2026-08": 19_000_000,
        "2026-09": 8_000_000,
        "2026-10": 6_000_000,
      },
    },
    accountReused: false,
    ideb: [],
  },
  warung_celah_10_hari: {
    description: "Celah 10 hari di mutasi",
    expectedGrade: "C",
    holderName: "Sri Demo",
    ekycName: "Sri Demo",
    merchantName: "WARUNG SRI DEMO",
    accountAgeMonths: 30,
    sales: FADING_SALES,
    living: STANDARD_LIVING,
    silence: { fromOffset: 70, days: 10 },
    accountReused: false,
    ideb: [],
  },
  warung_transfer_berputar: {
    description: "Transfer berputar dan lonjakan menjelang pengajuan",
    expectedGrade: "C",
    holderName: "Agus Contoh",
    ekycName: "Agus Contoh",
    merchantName: "WARUNG AGUS CONTOH",
    accountAgeMonths: 30,
    sales: STRONG_SALES,
    living: STANDARD_LIVING,
    circular: {
      party: "CV ARUS MUTIARA TIRUAN",
      pairs: 8,
      amount: 3_000_000,
      fromOffset: 62,
      everyDays: 3.5,
      returnAfterDays: 2,
    },
    accountReused: false,
    ideb: [],
  },
  rekening_dipakai_dua_pemohon: {
    description: "Rekening yang sama dipakai pemohon lain",
    expectedGrade: "D",
    holderName: "Dewi Sampel",
    ekycName: "Dewi Sampel",
    merchantName: "WARUNG DEWI SAMPEL",
    accountAgeMonths: 30,
    sales: STRONG_SALES,
    living: STANDARD_LIVING,
    accountReused: true,
    sharedFingerprint: "fp-rekening-bersama-0001",
    ideb: [],
  },
};
