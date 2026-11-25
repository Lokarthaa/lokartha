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
import { type Context, Router } from "../router";
import { requireAllConsents } from "../services/consents";
import { extractFeatures } from "../services/features";
import { IcsService } from "../services/ics";
import { ensureLoan, fundLoan } from "../services/lending";
import { auditScoreComputed } from "../services/score-audit";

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
}): Router {
  const { config, clock } = deps;
  const ics = new IcsService(createIcsStore(deps.icsDb ?? deps.db));
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });

  return new Router()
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
      // PRD §4.2: the score decides grade A and D at once; B and C wait for the koperasi.
      const loan = await ensureLoan(db, application, result, user.id);
      if (loan?.status === "awaiting_funding") {
        await fundLoan(db, loan.id, clock.nowMs(), null, {
          xendit: config.integrations.xendit
            ? {
                secretKey: config.integrations.xendit.secretKey,
                columnKey: config.columnKey,
              }
            : undefined,
        });
      }
      return c.json(result, created ? 201 : 200);
    })
    .get("/applications/:id/scores", limitBody(), async (c) => {
      const application = await requireOwnerOrOfficer(c, c.req.param("id"));
      await requireConsents(c.var.db, application.borrowerId);
      const stored = await ics.get(application.id);
      if (stored === null) throw new NotFound();
      return c.json({ ...stored.result, stale: stored.stale });
    });
}
