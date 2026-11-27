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
import { ApiError, NotFound } from "../errors";
import { limitBody, rateLimit } from "../http";
import { requireAllConsents } from "../services/consents";
import { extractFeatures } from "../services/features";
import { IcsService } from "../services/ics";
import { auditScoreComputed } from "../services/score-audit";
import { hasCurrentSignedScore, signScore } from "../services/signed-score";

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

/**
 * Both consents must be active before a score is computed, replayed or read.
 * The check is its own short application-role transaction, so the ICS role
 * stays out of the consent table. A revocation that commits in the
 * milliseconds between this check and the ICS insert is not caught: the score
 * is then stored for an application whose consent was just revoked, and the
 * next request answers 409.
 */
async function requireConsents(db: Db, borrowerId: string): Promise<void> {
  await db.transaction((tx) => requireAllConsents(tx, borrowerId));
}

/** Feature extraction and ICS scoring of an application. */
export function assessmentRoutes(deps: {
  config: ApiConfig;
  clock: Clock;
  db: Db;
  /** A connection that logs in as `lokartha_ics`; the main one when absent. */
  icsDb?: Db;
}): Hono<AppEnv> {
  const { config, clock } = deps;
  const ics = new IcsService(createIcsStore(deps.icsDb ?? deps.db));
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
        { db, config, clock },
        application,
        user.id,
      );
      return c.json(result, 201);
    })
    .post("/applications/:id/scores", limitBody(), limiter, async (c) => {
      const { db, user } = c.var;
      const application = await requireOwnerOrOfficer(c, c.req.param("id"));
      await requireConsents(db, application.borrowerId);
      const { result, created } = await ics.score(application.id);
      await auditScoreComputed(db, {
        actorUserId: user.id,
        applicationId: application.id,
        rulesVersion: result.rulesVersion,
        onlyIfMissing: !created,
      });
      // The score is signed as soon as the pool can verify it; until then
      // `signed` is false and the sign route can be asked again.
      const signed = await signScore(
        { db, config, clock, ics },
        application.id,
      );
      return c.json(
        { ...result, signed: typeof signed === "object" },
        created ? 201 : 200,
      );
    })
    .post("/applications/:id/scores/sign", limitBody(), limiter, async (c) => {
      const { db } = c.var;
      const application = await requireOwnerOrOfficer(c, c.req.param("id"));
      await requireConsents(db, application.borrowerId);
      const signed = await signScore(
        { db, config, clock, ics },
        application.id,
      );
      if (signed === "GRADE_D") throw new ApiError(422, "GRADE_D");
      if (signed === "NOT_SIGNABLE") {
        throw new ApiError(422, "SCORE_NOT_SIGNABLE");
      }
      if (signed === "PENDING") throw new ApiError(409, "ATTESTATIONS_PENDING");
      return c.json({
        signed: true,
        deadline: new Date(Number(signed.score.deadline) * 1000).toISOString(),
      });
    })
    .get("/applications/:id/scores", limitBody(), async (c) => {
      const application = await requireOwnerOrOfficer(c, c.req.param("id"));
      await requireConsents(c.var.db, application.borrowerId);
      const stored = await ics.get(application.id);
      if (stored === null) throw new NotFound();
      const signed = await hasCurrentSignedScore(
        c.var.db,
        clock,
        application.id,
      );
      return c.json({ ...stored.result, stale: stored.stale, signed });
    });
}
