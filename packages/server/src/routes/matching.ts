import { BORROWER_MAX_APR_BPS } from "@lokartha/shared";
import { z } from "zod";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import type { IdrxGateway } from "../integrations/idrx";
import { Router } from "../router";
import { requireRole } from "../services/account-role";
import { directChainOf } from "../services/direct-chain";
import { requireIdrx } from "../services/idrx";
import {
  approveMatchFromSaldo,
  declineMatch,
  getMandate,
  lenderMatches,
  MANDATE_LIMITS,
  type MatchDeps,
  mandatePermit,
  matchPreview,
  saveMandate,
  setMandateActive,
  sweepMatches,
} from "../services/matching";

const Uuid = z.uuid();
const id = (raw: string): string => {
  const parsed = Uuid.safeParse(raw);
  if (!parsed.success) throw new NotFound();
  return parsed.data;
};

const Rupiah = z.number().int().positive().max(10_000_000_000);

const Mandate = z.strictObject({
  minAprBps: z.number().int().positive().max(BORROWER_MAX_APR_BPS.max),
  grades: z
    .array(z.enum(["A", "B", "C"]))
    .min(1)
    .max(3),
  maxPerLoan: Rupiah,
  minTenorDays: z.number().int().positive(),
  maxTenorDays: z.number().int().positive(),
  allocation: Rupiah,
  mode: z.enum(["auto", "manual"]),
  active: z.boolean().default(true),
  accepted: z.literal(true),
  permit: z
    .strictObject({
      deadline: z.number().int().positive(),
      signature: z
        .string()
        .regex(/^0x[0-9a-fA-F]{130}$/) as unknown as z.ZodType<`0x${string}`>,
    })
    .optional(),
});
const PermitAsk = z.strictObject({ allocation: Rupiah });
const Active = z.strictObject({ active: z.boolean() });

/**
 * Lender mandates and matches (services/matching.ts): a lender states once
 * what they fund, and requests that fit come to them.
 */
export const matchingRoutes = ({
  clock,
  config,
  idrx = null,
}: {
  clock: Clock;
  config: ApiConfig;
  idrx?: IdrxGateway | null;
}): Router => {
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: 60,
    windowMs: 60_000,
    clock,
  });
  const saldoOnchain = config.saldoOnchain === true;
  const chain = directChainOf(config);
  const deps = (): MatchDeps => ({
    saldoOnchain,
    idrx,
    chain,
    nowMs: clock.nowMs(),
  });

  return new Router()
    .get("/lender-mandate", async (c) =>
      c.json({
        mandate: await getMandate(c.var.db, c.var.user.id),
        limits: MANDATE_LIMITS,
        // Auto mode then needs one signature: the permit for the allocation.
        saldoOnchain,
      }),
    )
    .post("/lender-mandate/permit", limitBody(), limiter, async (c) => {
      const { allocation } = await parseBody(c, PermitAsk);
      return c.json(
        await mandatePermit(c.var.db, requireIdrx(idrx), {
          userId: c.var.user.id,
          allocation,
          nowMs: clock.nowMs(),
        }),
      );
    })
    .put("/lender-mandate", limitBody(), limiter, async (c) => {
      const body = await parseBody(c, Mandate);
      await requireRole(c.var.db, {
        userId: c.var.user.id,
        role: "lender",
        nowMs: clock.nowMs(),
      });
      return c.json(
        await saveMandate(
          c.var.db,
          {
            ...deps(),
            ...(idrx ? { token: idrx.token, custody: idrx.custody } : {}),
          },
          { ...body, userId: c.var.user.id },
        ),
      );
    })
    .post("/lender-mandate/active", limitBody(), limiter, async (c) => {
      const { active } = await parseBody(c, Active);
      return c.json(
        await setMandateActive(c.var.db, deps(), {
          userId: c.var.user.id,
          active,
        }),
      );
    })
    .get("/matches", limiter, async (c) => {
      // Answers that ran out of time free their room before the list is read.
      await sweepMatches(c.var.db, deps());
      return c.json(await lenderMatches(c.var.db, c.var.user.id));
    })
    .post("/matches/:id/approve", limitBody(), limiter, async (c) => {
      const match = await approveMatchFromSaldo(c.var.db, deps(), {
        matchId: id(c.req.param("id")),
        userId: c.var.user.id,
      });
      return c.json({ id: match.id, loanId: match.loanId });
    })
    .post("/matches/:id/decline", limitBody(), limiter, async (c) => {
      await declineMatch(c.var.db, deps(), {
        matchId: id(c.req.param("id")),
        userId: c.var.user.id,
      });
      return c.json({ ok: true });
    })
    .get("/direct-loans/:id/match-preview", limiter, async (c) =>
      c.json(
        await matchPreview(
          c.var.db,
          { saldoOnchain, idrx },
          { loanId: id(c.req.param("id")), userId: c.var.user.id },
        ),
      ),
    );
};
