import { type Context, Hono } from "hono";
import { type Hex, isHex, type PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { limitBody, parseBody, rateLimit } from "../http";
import {
  confirmPause,
  type PauseAction,
  type PauseContext,
  type PauseRow,
  type PauseTarget,
  preparePause,
} from "../services/pool-pause";
import { requireAdmin } from "./admin";
import { adminTarget } from "./koperasi";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

/** The call the admin's wallet sends to pause or unpause. */
export const PauseTransaction = z.object({
  to: z.string(),
  data: z.string(),
  chainId: z.number().int(),
  /** Plain Indonesian. */
  summary: z.string(),
});
export type PauseTransaction = z.infer<typeof PauseTransaction>;

/** The body of a confirmation: the transaction the admin's wallet sent. */
export const ConfirmPauseBody = z.strictObject({
  txHash: z
    .string()
    .refine((value) => isHex(value, { strict: true }) && value.length === 66),
});

/** A pause or unpause that was recorded from its receipt. */
export const PauseView = z.object({
  id: z.uuid(),
  scope: z.enum(["pool", "global"]),
  koperasiId: z.uuid().nullable(),
  action: z.enum(["pause", "unpause"]),
  status: z.literal("confirmed"),
  txHash: z.string(),
  confirmedAt: z.iso.datetime(),
});
export type PauseView = z.infer<typeof PauseView>;

const ACTIONS: readonly PauseAction[] = ["pause", "unpause"];

/**
 * The emergency pause, for the Lokartha admin only (everyone else sees what an
 * unknown route shows). The admin's wallet holds the pauser and admin roles: the
 * API prepares the transaction for one koperasi's pool
 * (`/admin/koperasi/:id/pause`, `/unpause`) or for every pool
 * (`/admin/pause-all`, `/unpause-all`), and records the pause from the receipt
 * of what the wallet sent, with an audit row and a notice to the signers.
 */
export function pauseRoutes(deps: {
  config: ApiConfig;
  clock: Clock;
  client: PublicClient;
}): Hono<AppEnv> {
  const { config, clock, client } = deps;
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });
  const contextOf = (c: Context<AppEnv>): PauseContext => ({
    db: c.var.db,
    config,
    clock,
    client,
  });
  const viewOf = (row: PauseRow): PauseView =>
    PauseView.parse({
      id: row.id,
      scope: row.scope,
      koperasiId: row.koperasiId,
      action: row.action,
      status: row.status,
      txHash: row.txHash,
      confirmedAt: row.confirmedAt?.toISOString(),
    });

  /** The pool of the koperasi in the path. */
  const poolTarget = async (c: Context<AppEnv>): Promise<PauseTarget> => ({
    scope: "pool",
    koperasi: await adminTarget(c.var, c.req.param("id") ?? ""),
  });
  const globalTarget = async (c: Context<AppEnv>): Promise<PauseTarget> => {
    requireAdmin(c);
    return { scope: "global" };
  };

  const app = new Hono<AppEnv>();
  for (const action of ACTIONS) {
    const routes: [string, (c: Context<AppEnv>) => Promise<PauseTarget>][] = [
      [`/admin/koperasi/:id/${action}`, poolTarget],
      [`/admin/${action}-all`, globalTarget],
    ];
    for (const [path, targetOf] of routes) {
      app.post(`${path}/transaction`, limitBody(), limiter, async (c) => {
        const target = await targetOf(c);
        return c.json(
          PauseTransaction.parse(
            await preparePause(contextOf(c), target, action, c.var.user.id),
          ),
        );
      });
      app.post(path, limitBody(), limiter, async (c) => {
        const target = await targetOf(c);
        const { txHash } = await parseBody(c, ConfirmPauseBody);
        return c.json(
          viewOf(
            await confirmPause(
              contextOf(c),
              target,
              action,
              txHash as Hex,
              c.var.user.id,
            ),
          ),
        );
      });
    }
  }
  return app;
}
