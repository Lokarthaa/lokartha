import { DevProofVerifier, IdebReport, ProofBinding } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../auth/context";
import { type ApplicationRow, requireBorrowerOf } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { borrowers } from "../db/schema";
import { InvalidRequest, NotFound } from "../errors";
import { limitBody, parseBody, parseForm, rateLimit } from "../http";
import { intakeProof, storeIdebUpload } from "../services/proof-intake";

const PROOF_BODY_LIMIT_BYTES = 2 * 1024 * 1024;
const UPLOAD_BODY_LIMIT_BYTES = 5 * 1024 * 1024;
const MAX_PER_MINUTE = 30;
const ONE_MINUTE_MS = 60_000;

const ProofBody = z.strictObject({
  proof: z.record(z.string(), z.unknown()),
  // Any text: a month outside the allowed four is a 422, not a 400.
  month: z.string().max(32).optional(),
});

/** Proof intake, iDeb file upload and the references a proof must carry, for the borrower who owns the application. */
export function proofRoutes(deps: {
  config: ApiConfig;
  clock: Clock;
}): Hono<AppEnv> {
  const { config, clock } = deps;
  const verifier = new DevProofVerifier();
  // One limiter for both routes: proofs and uploads count against the same 30.
  const limiter = rateLimit({
    key: (c) => c.var.user.id,
    max: MAX_PER_MINUTE,
    windowMs: ONE_MINUTE_MS,
    clock,
  });

  async function borrowerOf(db: Db, application: ApplicationRow) {
    const [borrower] = await db
      .select({
        id: borrowers.id,
        userId: borrowers.userId,
        applicantRef: borrowers.applicantRef,
      })
      .from(borrowers)
      .where(eq(borrowers.id, application.borrowerId));
    if (!borrower) throw new NotFound();
    return borrower;
  }

  return new Hono<AppEnv>()
    .get("/applications/:id/proof-binding", limitBody(), limiter, async (c) => {
      const application = await requireBorrowerOf(c, c.req.param("id"));
      const borrower = await borrowerOf(c.var.db, application);
      return c.json(
        ProofBinding.parse({
          applicationRef: application.applicationRef,
          applicantRef: borrower.applicantRef,
        }),
      );
    })
    .post(
      "/applications/:id/proofs",
      limitBody(PROOF_BODY_LIMIT_BYTES),
      limiter,
      async (c) => {
        const { db } = c.var;
        const application = await requireBorrowerOf(c, c.req.param("id"));
        const body = await parseBody(c, ProofBody);
        const borrower = await borrowerOf(db, application);
        const result = await intakeProof(
          { db, config, clock, verifier },
          application,
          borrower,
          body,
        );
        return c.json(result, 201);
      },
    )
    .post(
      "/applications/:id/ideb-upload",
      limitBody(UPLOAD_BODY_LIMIT_BYTES),
      limiter,
      async (c) => {
        const { db } = c.var;
        const application = await requireBorrowerOf(c, c.req.param("id"));
        const form = await parseForm(c);
        const report = await readIdebFile(form.file);
        const borrower = await borrowerOf(db, application);
        const stored = await storeIdebUpload(
          { db, config },
          application,
          borrower,
          report,
        );
        return c.json(stored, 201);
      },
    );
}

/** The uploaded file as an `IdebReport`; anything else is a generic 400. */
async function readIdebFile(value: unknown): Promise<IdebReport> {
  if (!(value instanceof File) || value.size === 0) throw new InvalidRequest();
  let json: unknown;
  try {
    json = JSON.parse(await value.text());
  } catch {
    throw new InvalidRequest();
  }
  const parsed = IdebReport.safeParse(json);
  if (!parsed.success) throw new InvalidRequest();
  return parsed.data;
}
