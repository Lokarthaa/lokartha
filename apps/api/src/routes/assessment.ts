import { type Context, Hono } from "hono";
import type { AppEnv } from "../auth/context";
import {
  type ApplicationRow,
  requireBorrowerOf,
  requireOfficerOf,
} from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { createIcsStore } from "../db/ics-store";
import { NotFound } from "../errors";
import { limitBody, rateLimit } from "../http";
import { audit } from "../services/audit";
import { extractFeatures } from "../services/features";
import { IcsService } from "../services/ics";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

/** The application, for the borrower who owns it or an officer of its koperasi. */
async function requireOwnerOrOfficer(
  c: Context<AppEnv>,
  applicationId: string,
): Promise<ApplicationRow> {
  try {
    return await requireBorrowerOf(c, applicationId);
  } catch (error) {
    if (!(error instanceof NotFound)) throw error;
    return requireOfficerOf(c, applicationId);
  }
}

/** Feature extraction and ICS scoring of an application. */
export function assessmentRoutes(deps: {
  config: ApiConfig;
  clock: Clock;
  db: Db;
}): Hono<AppEnv> {
  const { config, clock } = deps;
  const ics = new IcsService(createIcsStore(deps.db));
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });

  return new Hono<AppEnv>()
    .post("/applications/:id/features", limitBody(), limiter, async (c) => {
      const { db, user } = c.var;
      const application = await requireOwnerOrOfficer(c, c.req.param("id"));
      const result = await extractFeatures(
        { db, config },
        application,
        user.id,
      );
      return c.json(result, 201);
    })
    .post("/applications/:id/scores", limitBody(), limiter, async (c) => {
      const { db, user } = c.var;
      const application = await requireOwnerOrOfficer(c, c.req.param("id"));
      const { result, created } = await ics.score(application.id);
      if (created) {
        // Written by the application role, after the ICS transaction is done.
        await audit(db, {
          actorUserId: user.id,
          action: "score.computed",
          objectType: "credit_score",
          objectId: application.id,
          meta: {
            applicationId: application.id,
            rulesVersion: result.rulesVersion,
          },
        });
      }
      return c.json(result, created ? 201 : 200);
    })
    .get("/applications/:id/scores", limitBody(), async (c) => {
      const application = await requireOwnerOrOfficer(c, c.req.param("id"));
      const result = await ics.get(application.id);
      if (result === null) throw new NotFound();
      return c.json(result);
    });
}
