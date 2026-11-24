import {
  ReconciliationAlarmView,
  ReconciliationList,
  ReconciliationQuery,
  ReconciliationRunBody,
  ReconciliationRunResult,
  ReconciliationRunView,
  ResolveAlarmBody,
} from "@lokartha/shared";
import { and, desc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import type { PublicClient } from "viem";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { reconciliationAlarms, reconciliationRuns } from "../db/schema";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import { limitBody, parseBody, rateLimit } from "../http";
import { audit } from "../services/audit";
import {
  type AlarmRow,
  type RunRow,
  reconcileAll,
  reconcileKoperasi,
} from "../services/reconciliation";
import { DAY_MS } from "../util/time";
import { requireAdmin } from "./admin";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;
const DEFAULT_LIMIT = 50;

const Uuid = z.uuid();

const runView = (row: RunRow): ReconciliationRunView =>
  ReconciliationRunView.parse({
    id: row.id,
    koperasiId: row.koperasiId,
    simDay: row.simDay,
    status: row.status,
    poolUnits: row.poolUnits,
    inFlightUnits: row.inFlightUnits,
    escrowUnits: row.escrowUnits,
    differenceUnits: row.differenceUnits,
    heldDeposits: row.heldDeposits,
    qrisGapUnits: row.qrisGapUnits,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });

const alarmView = (row: AlarmRow): ReconciliationAlarmView =>
  ReconciliationAlarmView.parse({
    id: row.id,
    koperasiId: row.koperasiId,
    runId: row.runId,
    kind: row.kind,
    amount: row.amount,
    details: row.details,
    openedAt: row.openedAt.toISOString(),
    resolvedAt: row.resolvedAt?.toISOString() ?? null,
    resolvedBy: row.resolvedBy,
    note: row.note,
  });

/**
 * The daily reconciliation, for the Lokartha admin only (everyone else sees
 * what an unknown route shows): run it for one koperasi or every koperasi
 * with a pool, on the simulated day the clock is on; read the runs and the
 * alarms still open; and close an alarm by hand with a note. A run only
 * reads, and closing an alarm only records the note and the admin: neither
 * moves a balance. Closing an alarm is audited.
 */
export function reconciliationRoutes(deps: {
  config: Pick<ApiConfig, "chain">;
  clock: Clock;
  client: PublicClient;
}): Hono<AppEnv> {
  const { config, clock, client } = deps;
  const token = config.chain.deployments.mockIdrx;
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });

  return new Hono<AppEnv>()
    .post("/admin/reconciliation/run", limitBody(), limiter, async (c) => {
      requireAdmin(c);
      // The body is optional: none means every koperasi.
      const raw = await c.req.text();
      let payload: unknown = {};
      if (raw.trim() !== "") {
        try {
          payload = JSON.parse(raw);
        } catch {
          throw new InvalidRequest();
        }
      }
      const parsed = ReconciliationRunBody.safeParse(payload);
      if (!parsed.success) throw new InvalidRequest();
      const db = c.var.db;
      const simDay = new Date(Math.floor(clock.nowMs() / DAY_MS) * DAY_MS)
        .toISOString()
        .slice(0, 10);
      const runDeps = { db, client, token, clock };

      let runs: RunRow[];
      let opened: AlarmRow[];
      let failed: string[] = [];
      if (parsed.data.koperasiId) {
        const done = await reconcileKoperasi(
          runDeps,
          parsed.data.koperasiId,
          simDay,
        );
        runs = [done.run];
        opened = done.opened;
      } else {
        ({ runs, opened, failed } = await reconcileAll(runDeps, simDay));
      }
      await audit(db, {
        actorUserId: c.var.user.id,
        action: "reconciliation.run",
        objectType: "reconciliation_run",
        objectId: runs[0]?.id ?? simDay,
        meta: {
          simDay,
          runs: runs.length,
          alarmsOpened: opened.length,
          failed,
        },
      });
      return c.json(
        ReconciliationRunResult.parse({
          runs: runs.map(runView),
          alarmsOpened: opened.length,
          failed,
        }),
      );
    })
    .get("/admin/reconciliation", limitBody(), limiter, async (c) => {
      requireAdmin(c);
      const query = ReconciliationQuery.safeParse(c.req.query());
      if (!query.success) throw new InvalidRequest();
      const { koperasiId, status, alarms: scope, limit } = query.data;
      const db = c.var.db;
      const runs = await db
        .select()
        .from(reconciliationRuns)
        .where(
          and(
            koperasiId
              ? eq(reconciliationRuns.koperasiId, koperasiId)
              : undefined,
            status ? eq(reconciliationRuns.status, status) : undefined,
          ),
        )
        .orderBy(desc(reconciliationRuns.simDay), desc(reconciliationRuns.id))
        .limit(limit ?? DEFAULT_LIMIT);
      const alarms = await db
        .select()
        .from(reconciliationAlarms)
        .where(
          and(
            scope === "all"
              ? undefined
              : isNull(reconciliationAlarms.resolvedAt),
            koperasiId
              ? eq(reconciliationAlarms.koperasiId, koperasiId)
              : undefined,
          ),
        )
        .orderBy(
          desc(reconciliationAlarms.openedAt),
          desc(reconciliationAlarms.id),
        )
        .limit(limit ?? DEFAULT_LIMIT);
      return c.json(
        ReconciliationList.parse({
          runs: runs.map(runView),
          alarms: alarms.map(alarmView),
        }),
      );
    })
    .post(
      "/admin/reconciliation/alarms/:id/resolve",
      limitBody(),
      limiter,
      async (c) => {
        requireAdmin(c);
        const id = c.req.param("id");
        if (!Uuid.safeParse(id).success) throw new NotFound();
        const body = await parseBody(c, ResolveAlarmBody);
        const resolved = await c.var.db.transaction(async (tx) => {
          const [row] = await tx
            .update(reconciliationAlarms)
            .set({
              resolvedAt: new Date(clock.nowMs()),
              resolvedBy: c.var.user.id,
              note: body.note,
            })
            .where(
              and(
                eq(reconciliationAlarms.id, id),
                isNull(reconciliationAlarms.resolvedAt),
              ),
            )
            .returning();
          if (!row) return undefined;
          await audit(tx, {
            actorUserId: c.var.user.id,
            action: "reconciliation.alarm_resolved",
            objectType: "reconciliation_alarm",
            objectId: row.id,
            meta: { koperasiId: row.koperasiId, kind: row.kind },
          });
          return row;
        });
        if (!resolved) {
          const [exists] = await c.var.db
            .select({ id: reconciliationAlarms.id })
            .from(reconciliationAlarms)
            .where(eq(reconciliationAlarms.id, id));
          throw exists
            ? new ApiError(409, "RECONCILIATION_ALARM_RESOLVED")
            : new NotFound();
        }
        return c.json(alarmView(resolved));
      },
    );
}
