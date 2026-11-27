import {
  HeldDepositBody,
  HeldDepositResult,
  RogueOperatorBody,
  RogueOperatorResult,
} from "@lokartha/shared";
import { type Context, Hono } from "hono";
import type { PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { AppEnv } from "../auth/context";
import { LOCAL_CHAIN_ID } from "../chain/dev-keys";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { ApiError } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { logger } from "../logger";
import { audit } from "../services/audit";
import {
  holdDeposit,
  scenarioPool,
  simulateRogueOperator,
} from "../services/scenarios";
import { requireAdmin } from "./admin";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const HELD_NOTE =
  "Setoran dicatat dan dibiarkan menunggu. Peringatan deposit_held muncul setelah hari simulasi berganti dua kali.";

/**
 * What `/admin/scenarios/*` answers when the API runs without a simulated
 * clock: an admin is told the scenarios are off (404 `SCENARIO_DISABLED`),
 * anyone else gets the usual answer for an unknown route.
 */
export function scenarioDisabledRoutes(): Hono<AppEnv> {
  return new Hono<AppEnv>().all("/admin/scenarios/*", (c) => {
    requireAdmin(c);
    throw new ApiError(404, "SCENARIO_DISABLED");
  });
}

/**
 * Demo scenarios, for the Lokartha admin only and only with
 * `ALLOW_SIM_CLOCK=true` on the local chain (otherwise 404
 * `SCENARIO_DISABLED`). The held deposit records a deposit and leaves it
 * pending, so the reconciliation of a later simulated day raises
 * `deposit_held`. The rogue operator tries to move a pool's cash with the
 * relayer key and shows the contract refusing each call; it only simulates
 * them (`eth_call`), so nothing is sent, queued or changed. Both are audited.
 */
export function scenarioRoutes(deps: {
  config: Pick<ApiConfig, "chain" | "allowSimClock">;
  clock: Clock;
  client: PublicClient;
}): Hono<AppEnv> {
  const { config, clock, client } = deps;
  const relayer = privateKeyToAccount(config.chain.keys.relayer).address;
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });

  function requireScenarios(c: Context<AppEnv>): void {
    requireAdmin(c);
    if (
      config.allowSimClock !== true ||
      config.chain.chainId !== LOCAL_CHAIN_ID
    ) {
      throw new ApiError(404, "SCENARIO_DISABLED");
    }
  }

  return new Hono<AppEnv>()
    .post("/admin/scenarios/held-deposit", limitBody(), limiter, async (c) => {
      requireScenarios(c);
      const body = await parseBody(c, HeldDepositBody);
      const { depositId } = await holdDeposit(
        { db: c.var.db, clock },
        {
          koperasiId: body.koperasiId,
          adminUserId: c.var.user.id,
          amount: body.amount,
        },
      );
      return c.json(
        HeldDepositResult.parse({ depositId, note: HELD_NOTE }),
        201,
      );
    })
    .post(
      "/admin/scenarios/rogue-operator",
      limitBody(),
      limiter,
      async (c) => {
        requireScenarios(c);
        const body = await parseBody(c, RogueOperatorBody);
        const pool = await scenarioPool(c.var.db, body.koperasiId);
        const attempts = await simulateRogueOperator({
          db: c.var.db,
          client,
          chainId: config.chain.chainId,
          relayer,
          koperasiId: body.koperasiId,
          pool,
        });
        // A call that went through, or an answer that is no contract's refusal, is never one to show.
        const unusable = attempts.filter(
          (attempt) =>
            !attempt.reverted ||
            attempt.error === "UnknownRevert" ||
            attempt.error === "NoContractCode",
        );
        await audit(c.var.db, {
          actorUserId: c.var.user.id,
          action: "scenario.rogue_operator",
          objectType: "koperasi",
          objectId: body.koperasiId,
          meta: {
            attempts: attempts.length,
            demonstrated: attempts.filter((attempt) => attempt.expected).length,
            unusable: unusable.length,
          },
        });
        if (unusable.length > 0) {
          logger.error("rogue_operator_unusable_result", {
            koperasiId: body.koperasiId,
            attempts: unusable.map((attempt) => attempt.attempt).join(","),
          });
          throw new ApiError(500, "INTERNAL");
        }
        return c.json(RogueOperatorResult.parse({ attempts }));
      },
    );
}
