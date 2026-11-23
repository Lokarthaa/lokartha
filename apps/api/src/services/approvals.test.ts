import { describe, expect, it } from "vitest";
import { testConfig } from "../test/app";
import {
  APPROVAL_TTL_S,
  type ApprovalAction,
  approvalTypedData,
  isApprovalAction,
  needsReason,
} from "./approvals";

const POOL = "0x1111111111111111111111111111111111111111";
const GOVERNANCE = "0x2222222222222222222222222222222222222222";
const params = {
  pool: POOL,
  governance: GOVERNANCE,
  loanId: `0x${"ab".repeat(32)}`,
  paramsHash: `0x${"cd".repeat(32)}`,
  nonce: 7n,
  deadline: 900n,
  application: { amount: 5_000_000, tenorWeeks: 8 },
  reason: "Bukti penghasilan perlu dilengkapi",
  decision: {
    principal: 5_000_000,
    termWeeks: 8,
    grade: "B",
    recommendedLimit: 6_000_000,
  },
} as const;

describe("approvalTypedData", () => {
  it("uses the governance domain and the contract's action values", () => {
    const codes: Record<ApprovalAction, number> = {
      StartReview: 0,
      Approve: 1,
      Reject: 2,
      Reverify: 3,
      Cancel: 4,
      Restructure: 5,
      MarkDefault: 6,
      WriteDown: 7,
    };
    for (const [action, code] of Object.entries(codes)) {
      const { typedData } = approvalTypedData(
        { config: testConfig },
        action as ApprovalAction,
        params,
      );
      expect(typedData.domain).toEqual({
        name: "Lokartha Pool Governance",
        version: "1",
        chainId: testConfig.chain.chainId,
        verifyingContract: GOVERNANCE,
      });
      expect(typedData.primaryType).toBe("Approval");
      expect(typedData.types.Approval.map((field) => field.name)).toEqual([
        "pool",
        "action",
        "subject",
        "paramsHash",
        "nonce",
        "deadline",
      ]);
      expect(typedData.message).toEqual({
        pool: POOL,
        action: code,
        subject: params.loanId,
        paramsHash: params.paramsHash,
        nonce: 7n,
        deadline: 900n,
      });
    }
  });

  it("says in plain Indonesian what is signed, without jargon", () => {
    const summary = (action: ApprovalAction): string =>
      approvalTypedData({ config: testConfig }, action, params).summary;
    expect(summary("StartReview")).toBe(
      "Mulai meninjau pengajuan Rp5.000.000 untuk 8 minggu",
    );
    expect(summary("Cancel")).toBe(
      "Batalkan pengajuan Rp5.000.000 untuk 8 minggu yang sudah disetujui",
    );
    expect(summary("Reject")).toContain("Tolak pengajuan Rp5.000.000");
    expect(summary("Reverify")).toContain("verifikasi ulang");
    for (const action of [
      "StartReview",
      "Reject",
      "Reverify",
      "Cancel",
    ] as const) {
      expect(summary(action)).not.toMatch(/wallet|token|gas|blockchain/i);
    }
  });

  it("formats large and small amounts with thousands separators", () => {
    const small = approvalTypedData({ config: testConfig }, "StartReview", {
      ...params,
      application: { amount: 950, tenorWeeks: 2 },
    }).summary;
    expect(small).toBe("Mulai meninjau pengajuan Rp950 untuk 2 minggu");
    const approve = approvalTypedData(
      { config: testConfig },
      "Approve",
      params,
    );
    expect(approve.summary).toBe(
      "Setujui pinjaman Rp5.000.000 untuk 8 minggu (grade B, rekomendasi Rp6.000.000)",
    );
    expect(approve.summary).not.toMatch(/wallet|token|gas|blockchain/i);
    const large = approvalTypedData({ config: testConfig }, "StartReview", {
      ...params,
      application: { amount: 25_000_000, tenorWeeks: 12 },
    }).summary;
    expect(large).toBe("Mulai meninjau pengajuan Rp25.000.000 untuk 12 minggu");
  });
});

describe("actions", () => {
  it("knows the five actions of this milestone, and no other", () => {
    for (const name of [
      "StartReview",
      "Approve",
      "Reject",
      "Reverify",
      "Cancel",
      "Restructure",
      "MarkDefault",
      "WriteDown",
    ]) {
      expect(isApprovalAction(name)).toBe(true);
    }
    for (const name of ["approve", "startreview", "", "writedown"]) {
      expect(isApprovalAction(name)).toBe(false);
    }
  });

  it("asks for a reason only on reject, reverify and restructure", () => {
    expect(needsReason("Reject")).toBe(true);
    expect(needsReason("Reverify")).toBe(true);
    expect(needsReason("Restructure")).toBe(true);
    expect(needsReason("MarkDefault")).toBe(false);
    expect(needsReason("WriteDown")).toBe(false);
    expect(needsReason("StartReview")).toBe(false);
    expect(needsReason("Cancel")).toBe(false);
  });

  it("gives the officer fifteen minutes", () => {
    expect(APPROVAL_TTL_S).toBe(900);
  });
});
