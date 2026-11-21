import { and, eq, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { requireActiveBorrower } from "../auth/guards";
import { borrowers, consents } from "../db/schema";
import { ApiError, NotFound } from "../errors";
import { limitBody, parseBody } from "../http";
import { audit } from "../services/audit";
import { ConsentKindSchema } from "../services/consents";

const Source = z.enum(["bank", "qris", "payroll", "ideb"]);

const Scope = z.strictObject({
  sources: z
    .array(Source)
    .min(1)
    .refine((sources) => new Set(sources).size === sources.length),
  periodDays: z.literal(90),
  purpose: z.string().trim().min(1).max(300),
  retentionDays: z.number().int().min(1).max(3650),
});

const GrantConsent = z
  .strictObject({
    koperasiId: z.uuid().optional(),
    kind: ConsentKindSchema,
    textVersion: z.string().trim().min(1).max(40),
    scope: Scope,
  })
  .superRefine((value, ctx) => {
    const { sources } = value.scope;
    const ok =
      value.kind === "cashflow_scoring"
        ? !sources.includes("ideb")
        : sources.length === 1 && sources[0] === "ideb";
    if (!ok) ctx.addIssue({ code: "custom", path: ["scope", "sources"] });
  });

const consentColumns = {
  id: consents.id,
  kind: consents.kind,
  textVersion: consents.textVersion,
  scope: consents.scope,
  grantedAt: consents.grantedAt,
  revokedAt: consents.revokedAt,
};

export const consentRoutes = new Hono<AppEnv>()
  .post("/consents", limitBody(), async (c) => {
    const { user, db } = c.var;
    const body = await parseBody(c, GrantConsent);
    const borrower = await requireActiveBorrower(c, body.koperasiId);

    const granted = await db.transaction(async (tx) => {
      // Serialise grants of one kind per borrower: no unique index covers
      // "one active consent", so the check below must not race.
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`${borrower.id}:${body.kind}`}, 0))`,
      );
      const [active] = await tx
        .select({ id: consents.id })
        .from(consents)
        .where(
          and(
            eq(consents.borrowerId, borrower.id),
            eq(consents.kind, body.kind),
            isNull(consents.revokedAt),
          ),
        );
      if (active) throw new ApiError(409, "CONSENT_ACTIVE");
      const [row] = await tx
        .insert(consents)
        .values({
          borrowerId: borrower.id,
          kind: body.kind,
          textVersion: body.textVersion,
          scope: body.scope,
        })
        .returning(consentColumns);
      if (!row) throw new Error("consent insert returned no row");
      await audit(tx, {
        actorUserId: user.id,
        action: "consent.granted",
        objectType: "consent",
        objectId: row.id,
        meta: { borrowerId: borrower.id, kind: body.kind },
      });
      return row;
    });
    return c.json(granted, 201);
  })
  .get("/consents", limitBody(), async (c) => {
    const { user, db } = c.var;
    const rows = await db
      .select({ ...consentColumns, koperasiId: borrowers.koperasiId })
      .from(consents)
      .innerJoin(borrowers, eq(borrowers.id, consents.borrowerId))
      .where(eq(borrowers.userId, user.id))
      .orderBy(consents.grantedAt);
    return c.json(rows);
  })
  .delete("/consents/:id", limitBody(), async (c) => {
    const { user, db } = c.var;
    const id = z.uuid().safeParse(c.req.param("id"));
    if (!id.success) throw new NotFound();
    const [target] = await db
      .select({
        id: consents.id,
        kind: consents.kind,
        borrowerId: consents.borrowerId,
        revokedAt: consents.revokedAt,
      })
      .from(consents)
      .innerJoin(borrowers, eq(borrowers.id, consents.borrowerId))
      .where(and(eq(consents.id, id.data), eq(borrowers.userId, user.id)));
    // Someone else's consent looks the same as one that does not exist.
    if (!target) throw new NotFound();

    const revokedAt = await db.transaction(async (tx) => {
      const [revoked] = await tx
        .update(consents)
        .set({ revokedAt: sql`now()` })
        .where(and(eq(consents.id, target.id), isNull(consents.revokedAt)))
        .returning({ revokedAt: consents.revokedAt });
      // Already revoked: nothing changed, so nothing is audited.
      if (!revoked) return target.revokedAt;
      await audit(tx, {
        actorUserId: user.id,
        action: "consent.revoked",
        objectType: "consent",
        objectId: target.id,
        meta: { borrowerId: target.borrowerId, kind: target.kind },
      });
      return revoked.revokedAt;
    });
    return c.json({ id: target.id, revokedAt });
  });
