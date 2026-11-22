import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { requireReviewerOf, requireStaffOf } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import { limitBody, parseBody, rateLimit } from "../http";
import { listFieldVisits, recordFieldVisit } from "../services/field-visits";
import { GeoPointSchema } from "../services/geo";

const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;
const MAX_NOTE = 500;
const MAX_ACCURACY_M = 100_000;

const FiveC = z.strictObject({
  rating: z.number().int().min(1).max(5),
  note: z.string().trim().min(1).max(MAX_NOTE),
});

const RecordVisit = z.strictObject({
  form: z.strictObject({
    character: FiveC,
    capacity: FiveC,
    capital: FiveC,
    collateral: FiveC,
    condition: FiveC,
  }),
  photo: z.strictObject({
    source: z.enum(["camera", "gallery"]),
    capturedAt: z.iso.datetime({ offset: true }),
    sha256: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/)
      .transform((hash) => hash.toLowerCase()),
  }),
  ...GeoPointSchema.shape,
  accuracyM: z.number().min(0).max(MAX_ACCURACY_M).optional(),
});

/** Field visits (F-11): recorded by an officer of the koperasi, read by its staff. */
export function fieldVisitRoutes(deps: {
  config: ApiConfig;
  clock: Clock;
}): Hono<AppEnv> {
  const { config, clock } = deps;
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });

  return new Hono<AppEnv>()
    .post("/applications/:id/field-visits", limitBody(), limiter, async (c) => {
      const application = await requireReviewerOf(c, c.req.param("id"));
      const { lat, lng, accuracyM, form, photo } = await parseBody(
        c,
        RecordVisit,
      );
      const visit = await recordFieldVisit(
        c.var.db,
        config.columnKey,
        new Date(clock.nowMs()),
        application,
        c.var.user.id,
        { form, photo, location: { lat, lng }, accuracyM },
      );
      return c.json(visit, 201);
    })
    .get("/applications/:id/field-visits", limitBody(), limiter, async (c) => {
      const application = await requireStaffOf(c, c.req.param("id"), [
        "koperasi_officer",
        "koperasi_manager",
        "koperasi_supervisor",
      ]);
      return c.json(await listFieldVisits(c.var.db, application.id));
    });
}
