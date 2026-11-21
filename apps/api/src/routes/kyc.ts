import { sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { Ekyc } from "../adapters/ekyc";
import type { AppEnv } from "../auth/context";
import { requireActiveBorrower } from "../auth/guards";
import type { ApiConfig } from "../config";
import { encryptJson } from "../crypto";
import { kycDocuments } from "../db/schema";
import { ApiError, InvalidRequest } from "../errors";
import { limitBody, parseForm } from "../http";
import { audit } from "../services/audit";
import { kycStatus } from "../services/kyc";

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
      const form = await parseForm(c);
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
        // The unique key on borrower_id keeps one row; the lock also makes
        // the "never downgrade a verified result" check below race-free.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${`${borrower.id}:kyc`}, 0))`,
        );
        const current = await kycStatus(tx, borrower.id);
        // A failed retry never downgrades a verified result.
        if (identity || current !== "verified") {
          const values = {
            ekycNameEnc: encryptJson(config.columnKey, identity?.name ?? ""),
            nikEnc: encryptJson(config.columnKey, identity?.nik ?? ""),
            status,
            // Only a fixture the adapter recognised is worth keeping.
            fixtureId: identity ? fixtureId.data : null,
          };
          await tx
            .insert(kycDocuments)
            .values({ borrowerId: borrower.id, ...values })
            .onConflictDoUpdate({
              target: kycDocuments.borrowerId,
              set: { ...values, createdAt: sql`now()` },
            });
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
      const raw = c.req.query("koperasiId");
      const koperasiId =
        raw === undefined ? undefined : KoperasiId.safeParse(raw);
      if (koperasiId && !koperasiId.success) throw new InvalidRequest();
      const borrower = await requireActiveBorrower(c, koperasiId?.data);
      const status = await kycStatus(c.var.db, borrower.id);
      return c.json({ status: status ?? "pending" });
    });
}
