/** The public pool dashboard: what a visitor reads in each state. */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  loadFailureMessage,
  type PublicPool,
  type PublicPools,
} from "@/lib/transparency";
import { visibleText } from "../../test/plain-words";
import { PoolsView } from "./pool-view";

const ADDRESS = `0x${"1".repeat(40)}`;

const pool = (over: Partial<PublicPool> = {}): PublicPool => ({
  name: "Koperasi Contoh",
  slug: "contoh",
  pool: {
    address: ADDRESS,
    governanceAddress: `0x${"a".repeat(40)}`,
    explorerUrl: `https://sepolia.basescan.org/address/${ADDRESS}`,
    governanceExplorerUrl: null,
  },
  onChainStatus: "ok",
  onChain: {
    blockNumber: "100",
    tokenBalance: 0,
    idleCash: 0,
    outstandingPrincipal: 0,
    pendingWithdrawals: 0,
    poolValue: 0,
    paused: false,
    params: {
      aprBps: [1800, 2100, 2400],
      maxLoanBps: 2000,
      singleApprovalLimit: 10_000_000,
      withdrawDelaySeconds: 172_800,
      serviceFeeBps: 0,
    },
  },
  book: {
    cash: 9_150_000,
    outstandingPrincipal: 2_000_000,
    disbursedPrincipal: 4_000_000,
    repaidAmount: 2_018_000,
    loans: { awaitingFunding: 0, active: 1, repaid: 0, defaulted: 0 },
  },
  reconciliation: {
    checkedAt: "2026-12-06T03:00:00.000Z",
    status: "mismatched",
    reason: "pool_empty_on_chain",
    blockNumber: "100",
    checks: [
      {
        key: "cash",
        actual: 0,
        expected: 9_150_000,
        difference: -9_150_000,
        matched: false,
      },
    ],
  },
  history: [{ checkedAt: "2026-12-06T03:00:00.000Z", status: "mismatched" }],
  ...over,
});

const render = (...pools: PublicPool[]) => {
  const data: PublicPools = {
    generatedAt: "2026-12-06T03:05:00.000Z",
    network: {
      chainId: 84532,
      explorerUrl: "https://sepolia.basescan.org",
      tokenAddress: `0x${"2".repeat(40)}`,
      tokenExplorerUrl: null,
    },
    pools,
  };
  const html = renderToStaticMarkup(createElement(PoolsView, { data }));
  return { html, text: visibleText(html).replace(/\s+/g, " ") };
};

describe("pool dashboard", () => {
  it("shows a mismatch with its difference, time and honest explanation", () => {
    const { html, text } = render(pool());
    expect(text).toContain("Tidak cocok");
    expect(text).toContain("-Rp9.150.000");
    expect(text).toContain("10.00 WIB");
    expect(text).toMatch(/diperkirakan/);
    expect(text).toMatch(/dicatat di basis data/);
    expect(text).not.toMatch(/penipuan|fraud/i);
    expect(html).toContain(
      `href="https://sepolia.basescan.org/address/${ADDRESS}"`,
    );
  });

  it("does not call an unexplained difference expected", () => {
    const base = pool();
    const { text } = render(
      pool({
        reconciliation: {
          ...(base.reconciliation as NonNullable<typeof base.reconciliation>),
          reason: "book_differs",
        },
      }),
    );
    expect(text).toMatch(/belum dipastikan/);
    expect(text).not.toMatch(/diperkirakan/);
  });

  it("keeps the book when the network cannot be read", () => {
    const { text } = render(
      pool({
        onChainStatus: "unavailable",
        onChain: null,
        reconciliation: null,
        history: [],
      }),
    );
    expect(text).toMatch(/Angka jaringan belum bisa dibaca/);
    expect(text).toContain("Belum pernah diperiksa");
    expect(text).toContain("Rp9.150.000");
  });

  it("says when a koperasi has no pool, and when there is none at all", () => {
    const { text } = render(
      pool({
        pool: null,
        onChainStatus: "no_pool",
        onChain: null,
        reconciliation: null,
        history: [],
      }),
    );
    expect(text).toContain("Belum punya pool");
    expect(render().text).toContain("Belum ada koperasi");
  });
});

describe("a page that cannot load", () => {
  it("says why in plain words", () => {
    expect(loadFailureMessage(429)).toMatch(/Terlalu banyak/);
    expect(loadFailureMessage(503)).toMatch(/belum dikonfigurasi/);
    expect(loadFailureMessage(0)).toMatch(/Coba lagi/);
  });
});
