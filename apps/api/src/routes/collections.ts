import { CollectionList, MAX_COLLECTION_CASES } from "@lokartha/shared";
import { and, desc, eq, notInArray } from "drizzle-orm";
import { Hono } from "hono";
import type { AppEnv } from "../auth/context";
import { requireKoperasiRole, STAFF_ROLES } from "../auth/guards";
import type { Clock } from "../clock";
import { applications, collectionCases } from "../db/schema";
import { limitBody, rateLimit } from "../http";

const MAX_PER_MINUTE = 60;
const ONE_MINUTE_MS = 60_000;

/**
 * The collection cases of a koperasi that are past due (not current, and not
 * written off, which are closed out), the 200 longest past due first, for its
 * staff (anyone else gets a 404). Each case is the loan's id, its stage and days past due,
 * and the simulated day it entered the stage: no names.
 */
export function collectionRoutes(deps: { clock: Clock }): Hono<AppEnv> {
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock: deps.clock,
  });

  return new Hono<AppEnv>().get(
    "/koperasi/:id/collections",
    limitBody(),
    limiter,
    async (c) => {
      const membership = await requireKoperasiRole(
        c,
        c.req.param("id"),
        STAFF_ROLES,
      );
      const cases = await c.var.db
        .select({
          applicationId: collectionCases.applicationId,
          stage: collectionCases.stage,
          daysPastDue: collectionCases.daysPastDue,
          stageEnteredOn: collectionCases.stageEnteredOn,
        })
        .from(collectionCases)
        .innerJoin(
          applications,
          eq(applications.id, collectionCases.applicationId),
        )
        .where(
          and(
            eq(applications.koperasiId, membership.koperasiId),
            notInArray(collectionCases.stage, ["current", "written_off"]),
          ),
        )
        .orderBy(
          desc(collectionCases.daysPastDue),
          collectionCases.applicationId,
        )
        .limit(MAX_COLLECTION_CASES);
      return c.json(CollectionList.parse({ cases }));
    },
  );
}
