import { z } from "zod";
import { Uuid } from "./common";
import { COLLECTION_STAGES } from "./loans";

/** One loan past due: its id, stage and days past due, and the simulated day it entered the stage. No names. */
export const CollectionCase = z.strictObject({
  applicationId: Uuid,
  stage: z.enum(COLLECTION_STAGES),
  daysPastDue: z.number().int().nonnegative(),
  /** The simulated day (UTC date) the case entered its stage. */
  stageEnteredOn: z.iso.date(),
});
export type CollectionCase = z.infer<typeof CollectionCase>;

/** The most cases a list answers with: the ones the longest past due. */
export const MAX_COLLECTION_CASES = 200;

/** What `GET /koperasi/:id/collections` returns. */
export const CollectionList = z.strictObject({
  cases: z.array(CollectionCase).max(MAX_COLLECTION_CASES),
});
export type CollectionList = z.infer<typeof CollectionList>;
