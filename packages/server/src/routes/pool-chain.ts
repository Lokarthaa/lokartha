import { eq } from "drizzle-orm";
import type { PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { requireKoperasiRole } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { loans } from "../db/schema";
import { NotFound } from "../errors";
import { limitBody, parseBody } from "../http";
import { type Context, Router } from "../router";
import {
  type PoolChainDeps,
  poolChainOf,
  poolChainView,
  preparePoolRequest,
  retryPoolSteps,
  signPoolRequest,
  viewerOf,
} from "../services/pool-chain";

const STAFF = [
  "koperasi_officer",
  "koperasi_manager",
  "koperasi_supervisor",
] as const;
const Uuid = z.uuid();
const Signatures = z.strictObject({
  requestId: z.uuid(),
  signatures: z
    .array(
      z.strictObject({
        slot: z.string().min(1).max(40),
        signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
      }),
    )
    .min(1)
    .max(4),
});

async function staffLoan(c: Context<AppEnv>) {
  const id = c.req.param("id");
  if (!Uuid.safeParse(id).success) throw new NotFound();
  const [loan] = await c.var.db.select().from(loans).where(eq(loans.id, id));
  if (!loan) throw new NotFound();
  await requireKoperasiRole(c, loan.koperasiId, STAFF);
  return loan;
}

/**
 * The chain copy of a koperasi loan (POOL_ONCHAIN): its status, the messages
 * the koperasi signers sign, and a retry after the pool refused a call. With
 * the flag off the status says so and every write is a 404.
 */
export function poolChainRoutes(deps: {
  clock: Clock;
  config: ApiConfig;
  client: PublicClient;
}) {
  const { clock, config, client } = deps;
  const nowS = () => Math.floor(clock.nowMs() / 1000);
  const enabled = () => {
    const chain = poolChainOf(config);
    if (!chain) throw new NotFound();
    return chain;
  };
  const services = (c: Context<AppEnv>): PoolChainDeps => ({
    db: c.var.db,
    chain: enabled(),
    client,
    nowS: nowS(),
  });

  return new Router()
    .get("/loans/:id/pool-chain", limitBody(), async (c) => {
      const loan = await staffLoan(c);
      if (!poolChainOf(config)) return c.json({ enabled: false });
      const viewer = await viewerOf(c.var.db, loan, c.var.user.id);
      return c.json(await poolChainView(c.var.db, loan, viewer, nowS()));
    })
    .post("/loans/:id/pool-chain/prepare", limitBody(), async (c) => {
      const loan = await staffLoan(c);
      const d = services(c);
      await preparePoolRequest(d, loan.id, c.var.user.id);
      const viewer = await viewerOf(c.var.db, loan, c.var.user.id);
      return c.json(await poolChainView(c.var.db, loan, viewer, d.nowS), 201);
    })
    .post("/loans/:id/pool-chain/signatures", limitBody(), async (c) => {
      const loan = await staffLoan(c);
      const d = services(c);
      const body = await parseBody(c, Signatures);
      await signPoolRequest(d, {
        loanId: loan.id,
        requestId: body.requestId,
        userId: c.var.user.id,
        signatures: body.signatures.map((row) => ({
          slot: row.slot,
          signature: row.signature as `0x${string}`,
        })),
      });
      const viewer = await viewerOf(c.var.db, loan, c.var.user.id);
      return c.json(await poolChainView(c.var.db, loan, viewer, d.nowS));
    })
    .post("/loans/:id/pool-chain/retry", limitBody(), async (c) => {
      const loan = await staffLoan(c);
      const d = services(c);
      await retryPoolSteps(c.var.db, loan.id, c.var.user.id, d.nowS);
      const viewer = await viewerOf(c.var.db, loan, c.var.user.id);
      return c.json(await poolChainView(c.var.db, loan, viewer, d.nowS));
    });
}
