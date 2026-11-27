import { describe, expect, it } from "vitest";
import * as shared from "../index";
import * as api from "./index";

describe("the shared API module", () => {
  it("exports every schema and constant of the M3d and M3e routes", () => {
    expect(Object.keys(api).sort()).toEqual(
      expect.arrayContaining([
        "API_ERROR_CODES",
        "ApiErrorBody",
        "ApprovalPrepareBody",
        "ApprovalSigned",
        "ChangeCreated",
        "ChangeDetail",
        "ChangeInput",
        "ChangeList",
        "ChangeSummary",
        "CollectionList",
        "JobQueued",
        "JobQueuedWhenSigned",
        "LoanReadSchema",
        "NotificationList",
        "NotificationView",
        "PauseTransaction",
        "PauseView",
        "PaymentBody",
        "PaymentQueued",
        "PaymentView",
        "PoolParamsInput",
        "PoolRead",
        "PreparedApproval",
        "PreparedTransaction",
        "RecoveryRead",
        "RecoverySignersBody",
        "RecoveryTransaction",
        "RecoveryView",
        "SignedBody",
        "SimAdvanceBody",
        "SimAdvanced",
        "SimClockRead",
        "SimDayResult",
        "TxHashBody",
        "WithdrawalCreated",
        "WithdrawalDetail",
        "WithdrawalDiscarded",
        "WithdrawalList",
        "WithdrawalRequestBody",
        "WithdrawalSummary",
      ]),
    );
  });

  it("re-exports all of it from the package entry", () => {
    for (const name of Object.keys(api)) {
      expect(shared, name).toHaveProperty(name);
    }
  });
});

describe("API_ERROR_CODES", () => {
  const codes = api.API_ERROR_CODES as Readonly<
    Record<string, readonly number[]>
  >;

  it("gives every code at least one valid error status", () => {
    for (const [code, statuses] of Object.entries(codes)) {
      expect(statuses.length, code).toBeGreaterThan(0);
      for (const status of statuses) {
        expect(Number.isInteger(status), code).toBe(true);
        expect(status, code).toBeGreaterThanOrEqual(400);
        expect(status, code).toBeLessThan(600);
      }
    }
  });

  it("holds the codes the pool governance routes answer with", () => {
    expect(codes.POOL_PAUSED).toEqual([409]);
    expect(codes.WITHDRAWAL_EXCEEDS_IDLE_CASH).toEqual([409]);
    expect(codes.RECOVERY_COOLDOWN).toEqual([409]);
    expect(codes.RECOVERY_PENDING).toEqual([409]);
    expect(codes.POOL_NOT_READY).toEqual([409]);
    expect(codes.SIM_CLOCK_DISABLED).toEqual([404]);
    expect(codes.SCENARIO_DISABLED).toEqual([404]);
  });

  it("parses an error body by code and refuses an unknown code", () => {
    expect(api.ApiErrorBody.parse({ error: "POOL_PAUSED" })).toEqual({
      error: "POOL_PAUSED",
    });
    expect(api.ApiErrorBody.safeParse({ error: "NOT_A_CODE" }).success).toBe(
      false,
    );
  });
});

describe("the request schemas", () => {
  it("keep the bounds the routes enforce", () => {
    expect(api.PaymentBody.safeParse({ amount: 0 }).success).toBe(false);
    expect(api.PaymentBody.safeParse({ amount: 1_500_000 }).success).toBe(true);
    expect(api.WithdrawalRequestBody.safeParse({ amount: -1 }).success).toBe(
      false,
    );
    expect(api.ApprovalPrepareBody.safeParse({ newWeeks: 13 }).success).toBe(
      false,
    );
    expect(
      api.ChangeInput.safeParse({ kind: "SetOffRamp", address: "0x0" }).success,
    ).toBe(false);
    expect(api.SimAdvanceBody.safeParse({ days: 121 }).success).toBe(false);
    expect(api.TxHashBody.safeParse({ txHash: "0x12" }).success).toBe(false);
  });
});

describe("the pool and clock reads", () => {
  const pool = {
    poolAddress: "0x0000000000000000000000000000000000000001",
    paused: false,
    globalPaused: false,
    params: {
      aprBps: [1200, 1800, 2400],
      maxLoanBps: 2000,
      singleApprovalLimit: 5_000_000,
      maxOverrideBps: 11_000,
      withdrawDelaySeconds: 86_400,
      serviceFeeBps: 500,
    },
    offRamp: "0x0000000000000000000000000000000000000002",
    idleCash: 100,
    idleCashUnits: "10050",
    pendingWithdrawals: 0,
    outstandingPrincipal: 0,
    outstandingPrincipalUnits: "0",
    recoveredAt: null,
    pendingRecovery: null,
  };

  it("parse a pool and refuse one with an inexact amount", () => {
    expect(api.PoolRead.parse(pool)).toEqual(pool);
    expect(api.PoolRead.safeParse({ ...pool, idleCash: 100.5 }).success).toBe(
      false,
    );
    expect(
      api.PoolRead.safeParse({ ...pool, idleCashUnits: "1e3" }).success,
    ).toBe(false);
  });

  it("parse a clock read", () => {
    const read = { nowMs: 1, offsetMs: 0, chainTimeMs: 1000 };
    expect(api.SimClockRead.parse(read)).toEqual(read);
    expect(api.SimClockRead.safeParse({ nowMs: 1 }).success).toBe(false);
  });
});
