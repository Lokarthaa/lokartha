import { DevProofVerifier, IdebReport } from "@lokartha/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { type ApplicationRow, requireBorrowerOf } from "../auth/guards";
import type { Clock } from "../clock";
import type { ApiConfig } from "../config";
import type { Db } from "../db/client";
import { borrowers } from "../db/schema";
import { ApiError, InvalidRequest, NotFound } from "../errors";
import { limitBody, parseBody, parseForm, rateLimit } from "../http";
import { reclaimCallbackToken, startReclaim } from "../integrations/reclaim";
import { Router } from "../router";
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

/** Proof intake and iDeb file upload, for the borrower who owns the application. */
export function proofRoutes(deps: { config: ApiConfig; clock: Clock }): Router {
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

  return (
    new Router()
      /**
       * Starts a Reclaim zkTLS verification of one source (PRD §3.2). The proof
       * comes back to /webhooks/reclaim and goes through the same intake.
       */
      .post("/applications/:id/reclaim", limitBody(), limiter, async (c) => {
        const { reclaim, publicAppUrl } = config.integrations;
        const application = await requireBorrowerOf(c, c.req.param("id"));
        const { kind } = await parseBody(
          c,
          z.strictObject({ kind: z.enum(["bank", "qris", "payroll", "ideb"]) }),
        );
        if (!reclaim || !publicAppUrl || !reclaim.providers[kind]) {
          throw new ApiError(409, "PROOF_PROVIDER_DISABLED");
        }
        const borrower = await borrowerOf(c.var.db, application);
        const query = new URLSearchParams({
          application: application.id,
          kind,
          token: reclaimCallbackToken(
            config.nullifierKey,
            application.id,
            kind,
          ),
        });
        const session = await startReclaim(reclaim, {
          kind,
          applicationRef: application.applicationRef,
          applicantRef: borrower.applicantRef,
          callbackUrl: `${publicAppUrl}/api/webhooks/reclaim?${query}`,
          redirectUrl: `${publicAppUrl}/apply?proof=${kind}`,
        });
        return c.json(session, 201);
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
      )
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
