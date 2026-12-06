import { type Bahasa, bahasaAktif, LOKAL, pilih, type Teks } from "./bahasa";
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

export const STATUS_LABEL: Record<CheckStatus, Teks> = {
  matched: { id: "Cocok", en: "Matched" },
  mismatched: { id: "Tidak cocok", en: "Mismatched" },
  unavailable: { id: "Tidak bisa diperiksa", en: "Couldn't be checked" },
};

export const CHECK_LABEL: Record<PublicCheck["key"], Teks> = {
  cash: {
    id: "Saldo token pool terhadap kas di pembukuan",
    en: "Pool token balance against cash in the books",
  },
  outstanding: {
    id: "Pokok pinjaman berjalan: kontrak terhadap pembukuan",
    en: "Outstanding principal: contract against the books",
  },
  escrow_internal: {
    id: "Saldo token pool terhadap hitungan kontraknya sendiri",
    en: "Pool token balance against the contract's own count",
  },
};

export const REASON_TEXT: Record<CheckReason, Teks> = {
  pool_empty_on_chain: {
    id: "Pool di jaringan belum memegang dana maupun pinjaman, sedangkan pembukuan sudah mencatatnya. Selisih seperti ini diperkirakan selama pinjaman koperasi dibukukan di basis data.",
    en: "The pool on the network holds no funds or loans yet, while the books already record them. A difference like this is expected while cooperative loans are booked in the database.",
  },
  book_differs: {
    id: "Angka di jaringan berbeda dari pembukuan. Pencatatan yang baru ada di basis data bisa menjadi sebabnya, tetapi penyebab selisih ini belum dipastikan dan perlu ditelusuri. Selisih saja belum membuktikan penyimpangan.",
    en: "The network figures differ from the books. Records that only exist in the database may be the cause, but the reason hasn't been confirmed and needs tracing. A difference alone doesn't prove wrongdoing.",
  },
  escrow_internal_differs: {
    id: "Saldo token di pool tidak sama dengan hitungan kontraknya sendiri. Pembukuan aplikasi tidak menjelaskan hal ini, jadi perlu diperiksa.",
    en: "The pool's token balance doesn't match the contract's own count. The app's books don't explain this, so it needs checking.",
  },
  chain_unreachable: {
    id: "Jaringan tidak bisa dibaca saat pemeriksaan, jadi tidak ada angka yang dibandingkan.",
    en: "The network couldn't be read during the check, so no figures were compared.",
  },
};

const digits = new Intl.NumberFormat("id-ID", { maximumFractionDigits: 2 });

/** Like `formatRupiah`, but keeping sen: a one-unit difference must not read as zero. */
export const rupiahExact = (rp: number): string =>
  `${rp < 0 ? "-" : ""}Rp${digits.format(Math.abs(rp))}`;

export const waktuWib = (iso: string, b: Bahasa = "id"): string =>
  `${new Intl.DateTimeFormat(LOKAL[b], {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Asia/Jakarta",
  }).format(new Date(iso))} WIB`;

/** Why the page has no data; `status` is 0 when the server was not reached. */
export function loadFailureMessage(
  status: number,
  b: Bahasa = bahasaAktif(),
): string {
  if (status === 429) {
    return pilih(
      b,
      "Terlalu banyak permintaan. Tunggu sebentar, lalu coba lagi.",
      "Too many requests. Wait a moment, then try again.",
    );
  }
  if (status === 503) {
    return pilih(
      b,
      "Layanan belum dikonfigurasi, jadi data belum bisa ditampilkan.",
      "The service isn't configured, so the data can't be shown yet.",
    );
  }
  return pilih(
    b,
    "Data belum bisa dimuat. Coba lagi.",
    "Couldn't load the data. Try again.",
  );
}
