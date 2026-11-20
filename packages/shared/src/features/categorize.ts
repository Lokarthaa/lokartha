import type { BankTransaction } from "../evidence";
import {
  BELANJA_KEYWORDS,
  EWALLET_TOPUP_KEYWORDS,
  GAJI_KEYWORDS,
  MOCK_LENDERS,
  MOCK_SUPPLIERS,
  PINJAMAN_CREDIT_KEYWORDS,
  PINJAMAN_DEBIT_KEYWORDS,
  QRIS_AGGREGATORS,
  QRIS_KEYWORDS,
  SETOR_TUNAI_KEYWORDS,
  TARIK_TUNAI_KEYWORDS,
} from "./lists";
import { namesMatch, normalizeName } from "./normalize";
import { EXTRACTOR_RULES_V1 as X } from "./rules";
import type { Category } from "./types";

export interface CategorizeContext {
  holderName: string;
  employerName?: string;
}

export interface CategoryResult {
  category: Category;
  confidence: number;
  reason: string;
}

export const SMALL_CREDIT_MAX = X.smallCreditMax;
const CONF = X.categoryConfidence;

function hasKeyword(text: string, keywords: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return keywords.some((kw) => {
    const k = kw.toLowerCase();
    // Short keywords (e.g. "atm") must stand alone to avoid matching inside words.
    return k.length <= 3
      ? new RegExp(`(?<![a-z0-9])${k}(?![a-z0-9])`).test(lower)
      : lower.includes(k);
  });
}

function matchesList(name: string, list: readonly string[]): boolean {
  const n = normalizeName(name);
  if (n === "") return false;
  const padded = ` ${n} `;
  return list.some((entry) => {
    const e = normalizeName(entry);
    return e !== "" && padded.includes(` ${e} `);
  });
}

/** True for an incoming QRIS settlement credit (keyword or aggregator counterparty). */
export function isQrisCredit(tx: BankTransaction): boolean {
  return (
    tx.direction === "in" &&
    (hasKeyword(`${tx.description} ${tx.counterpartyName}`, QRIS_KEYWORDS) ||
      matchesList(tx.counterpartyName, QRIS_AGGREGATORS))
  );
}

/** True for an incoming cash deposit (setor tunai). */
export function isCashDeposit(tx: BankTransaction): boolean {
  return (
    tx.direction === "in" &&
    hasKeyword(`${tx.description} ${tx.counterpartyName}`, SETOR_TUNAI_KEYWORDS)
  );
}

export function categorize(
  tx: BankTransaction,
  ctx: CategorizeContext,
): CategoryResult {
  const text = `${tx.description} ${tx.counterpartyName}`;
  const isIn = tx.direction === "in";

  const loanKeywords = isIn
    ? PINJAMAN_CREDIT_KEYWORDS
    : PINJAMAN_DEBIT_KEYWORDS;
  if (
    hasKeyword(text, loanKeywords) ||
    matchesList(tx.counterpartyName, MOCK_LENDERS) ||
    matchesList(tx.description, MOCK_LENDERS)
  ) {
    return {
      category: "pinjaman",
      confidence: CONF.pinjaman,
      reason: "Kata kunci atau pihak pemberi pinjaman",
    };
  }
  if (
    isIn &&
    (hasKeyword(text, GAJI_KEYWORDS) ||
      (ctx.employerName !== undefined &&
        namesMatch(tx.counterpartyName, ctx.employerName)))
  ) {
    return {
      category: "gaji",
      confidence: CONF.gaji,
      reason: "Kredit dari pemberi kerja atau kata kunci gaji",
    };
  }
  if (!isIn && hasKeyword(text, TARIK_TUNAI_KEYWORDS)) {
    return {
      category: "tarik_tunai",
      confidence: CONF.tarikTunai,
      reason: "Debit dengan kata kunci tarik tunai atau ATM",
    };
  }
  if (
    namesMatch(tx.counterpartyName, ctx.holderName) ||
    hasKeyword(text, EWALLET_TOPUP_KEYWORDS)
  ) {
    return {
      category: "transfer_pribadi",
      confidence: CONF.transferPribadi,
      reason: "Pihak lawan sama dengan pemilik rekening atau top-up e-wallet",
    };
  }
  if (isQrisCredit(tx)) {
    return {
      category: "penjualan",
      confidence: CONF.qris,
      reason: "Kredit settlement QRIS",
    };
  }
  if (isCashDeposit(tx)) {
    return {
      category: "penjualan",
      confidence: CONF.setorTunai,
      reason: "Setoran tunai (kredit)",
    };
  }
  if (isIn && tx.amount <= SMALL_CREDIT_MAX) {
    return {
      category: "penjualan",
      confidence: CONF.kreditKecil,
      reason: "Kredit kecil sampai sedang (maks Rp2 juta)",
    };
  }
  if (
    !isIn &&
    (hasKeyword(text, BELANJA_KEYWORDS) ||
      matchesList(tx.counterpartyName, MOCK_SUPPLIERS))
  ) {
    return {
      category: "belanja_usaha",
      confidence: CONF.belanjaUsaha,
      reason: "Debit ke pemasok atau kata kunci belanja usaha",
    };
  }
  return {
    category: "lainnya",
    confidence: CONF.lainnya,
    reason: "Tidak cocok dengan aturan mana pun",
  };
}
