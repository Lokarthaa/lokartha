/** What `GET /public/pools` answers, and the words for it. */

export type CheckStatus = "matched" | "mismatched" | "unavailable";

export type CheckReason =
  | "pool_empty_on_chain"
  | "book_differs"
  | "escrow_internal_differs"
  | "chain_unreachable";

export interface PublicCheck {
  key: "cash" | "outstanding" | "escrow_internal";
  actual: number;
  expected: number;
  difference: number;
  matched: boolean;
}

export interface PublicPool {
  name: string;
  slug: string;
  pool: {
    address: string;
    governanceAddress: string;
    explorerUrl: string | null;
    governanceExplorerUrl: string | null;
  } | null;
  onChainStatus: "ok" | "unavailable" | "no_pool";
  onChain: {
    blockNumber: string;
    tokenBalance: number;
    idleCash: number;
    outstandingPrincipal: number;
    pendingWithdrawals: number;
    poolValue: number;
    paused: boolean;
    params: {
      aprBps: number[];
      maxLoanBps: number;
      singleApprovalLimit: number;
      withdrawDelaySeconds: number;
      serviceFeeBps: number;
    };
  } | null;
  book: {
    cash: number;
    outstandingPrincipal: number;
    disbursedPrincipal: number;
    repaidAmount: number;
    loans: {
      awaitingFunding: number;
      active: number;
      repaid: number;
      defaulted: number;
    };
  };
  reconciliation: {
    checkedAt: string;
    status: CheckStatus;
    reason: CheckReason | null;
    blockNumber: string | null;
    checks: PublicCheck[];
  } | null;
  history: Array<{ checkedAt: string; status: CheckStatus }>;
}

export interface PublicPools {
  generatedAt: string;
  network: {
    chainId: number;
    explorerUrl: string | null;
    tokenAddress: string;
    tokenExplorerUrl: string | null;
  };
  pools: PublicPool[];
}

export const STATUS_LABEL: Record<CheckStatus, string> = {
  matched: "Cocok",
  mismatched: "Tidak cocok",
  unavailable: "Tidak bisa diperiksa",
};

export const CHECK_LABEL: Record<PublicCheck["key"], string> = {
  cash: "Saldo token pool terhadap kas di pembukuan",
  outstanding: "Pokok pinjaman berjalan: kontrak terhadap pembukuan",
  escrow_internal: "Saldo token pool terhadap hitungan kontraknya sendiri",
};

export const REASON_TEXT: Record<CheckReason, string> = {
  pool_empty_on_chain:
    "Pool di jaringan belum memegang dana maupun pinjaman, sedangkan pembukuan sudah mencatatnya. Selisih seperti ini diperkirakan selama pinjaman koperasi dibukukan di basis data.",
  book_differs:
    "Angka di jaringan berbeda dari pembukuan. Pencatatan yang baru ada di basis data bisa menjadi sebabnya, tetapi penyebab selisih ini belum dipastikan dan perlu ditelusuri. Selisih saja belum membuktikan penyimpangan.",
  escrow_internal_differs:
    "Saldo token di pool tidak sama dengan hitungan kontraknya sendiri. Pembukuan aplikasi tidak menjelaskan hal ini, jadi perlu diperiksa.",
  chain_unreachable:
    "Jaringan tidak bisa dibaca saat pemeriksaan, jadi tidak ada angka yang dibandingkan.",
};

const digits = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 });

/** Like `formatRupiah`, but keeping sen: a one-unit difference must not read as zero. */
export const rupiahExact = (rp: number): string =>
  `${rp < 0 ? "-" : ""}Rp${digits.format(Math.abs(rp))}`;

const time = new Intl.DateTimeFormat("id-ID", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Asia/Jakarta",
});

export const waktuWib = (iso: string): string =>
  `${time.format(new Date(iso))} WIB`;

/** Why the page has no data; `status` is 0 when the server was not reached. */
export function loadFailureMessage(status: number): string {
  if (status === 429) {
    return "Terlalu banyak permintaan. Tunggu sebentar, lalu coba lagi.";
  }
  if (status === 503) {
    return "Layanan belum dikonfigurasi, jadi data belum bisa ditampilkan.";
  }
  return "Data belum bisa dimuat. Coba lagi.";
}
