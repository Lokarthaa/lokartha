import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { Ekyc } from "../adapters/ekyc";
import type { AppEnv } from "../auth/context";
import { requireActiveBorrower } from "../auth/guards";
import type { ApiConfig } from "../config";
import { encryptJson } from "../crypto";
import { kycDocuments } from "../db/schema";
import { ApiError, InvalidRequest } from "../errors";
import { limitBody } from "../http";
import { audit } from "../services/audit";

const KYC_BODY_LIMIT_BYTES = 5 * 1024 * 1024;
const MAGIC_BYTES_READ = 8;

const FixtureId = z.string().trim().min(1).max(100);
const KoperasiId = z.uuid();

type ImageType = "image/png" | "image/jpeg";

/** The image type the leading bytes say, or null. */
function sniffImageType(head: Uint8Array): ImageType | null {
  const startsWith = (magic: number[]): boolean =>
    magic.every((byte, i) => head[i] === byte);
  if (startsWith([0x89, 0x50, 0x4e, 0x47])) return "image/png";
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  return null;
}

/** Accept the file only when its bytes and its declared type are the same image type. */
async function assertImage(value: unknown): Promise<void> {
  if (!(value instanceof File)) throw new InvalidRequest();
  const head = new Uint8Array(
    await value.slice(0, MAGIC_BYTES_READ).arrayBuffer(),
  );
  const sniffed = sniffImageType(head);
  if (sniffed === null || sniffed !== value.type) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE");
  }
}

/**
 * eKYC. The uploaded images are checked and dropped, never stored: only the
 * adapter's result is kept, encrypted.
 */
export function kycRoutes(deps: {
  config: ApiConfig;
  ekyc: Ekyc;
}): Hono<AppEnv> {
  const { config, ekyc } = deps;
  return new Hono<AppEnv>()
    .post("/kyc", limitBody(KYC_BODY_LIMIT_BYTES), async (c) => {
      const { user, db } = c.var;
      const form = await c.req.parseBody();
      const fixtureId = FixtureId.safeParse(form.fixtureId);
      const koperasiId =
        form.koperasiId === undefined
          ? undefined
          : KoperasiId.safeParse(form.koperasiId);
      if (!fixtureId.success || (koperasiId && !koperasiId.success)) {
        throw new InvalidRequest();
      }
      await assertImage(form.ktp);
      await assertImage(form.selfie);

      const borrower = await requireActiveBorrower(c, koperasiId?.data);
      const identity = await ekyc.verify({ fixtureId: fixtureId.data });
      const status = identity ? "verified" : "failed";

      await db.transaction(async (tx) => {
        const [existing] = await tx
          .select({ id: kycDocuments.id, status: kycDocuments.status })
          .from(kycDocuments)
          .where(eq(kycDocuments.borrowerId, borrower.id))
          .orderBy(desc(kycDocuments.createdAt))
          .limit(1);
        // A failed retry never downgrades a verified result.
        const keepVerified = !identity && existing?.status === "verified";
        if (!keepVerified) {
          const values = {
            ekycNameEnc: encryptJson(config.columnKey, identity?.name ?? ""),
            nikEnc: encryptJson(config.columnKey, identity?.nik ?? ""),
            status,
            fixtureId: fixtureId.data,
            createdAt: new Date(),
          };
          if (existing) {
            await tx
              .update(kycDocuments)
              .set(values)
              .where(eq(kycDocuments.id, existing.id));
          } else {
            await tx
              .insert(kycDocuments)
              .values({ borrowerId: borrower.id, ...values });
          }
        }
        await audit(tx, {
          actorUserId: user.id,
          action: "kyc.submitted",
          objectType: "borrower",
          objectId: borrower.id,
          meta: { borrowerId: borrower.id, status },
        });
      });

      if (!identity) throw new ApiError(422, "EKYC_FAILED");
      return c.json({ status }, 201);
    })
    .get("/kyc", limitBody(), async (c) => {
      const { db } = c.var;
      const koperasiId = KoperasiId.safeParse(c.req.query("koperasiId"));
      const borrower = await requireActiveBorrower(
        c,
        koperasiId.success ? koperasiId.data : undefined,
      );
      const [row] = await db
        .select({ status: kycDocuments.status })
        .from(kycDocuments)
        .where(eq(kycDocuments.borrowerId, borrower.id))
        .orderBy(desc(kycDocuments.createdAt))
        .limit(1);
      return c.json({ status: row?.status ?? "pending" });
    });
}
