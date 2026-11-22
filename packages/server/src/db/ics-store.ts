import {
  type IcsInput,
  IcsInputSchema,
  type IcsResult,
  IcsResultSchema,
} from "@lokartha/shared";
import { eq } from "drizzle-orm";
import type { Db } from "./client";
import { isUniqueViolation } from "./errors";
import { creditScores, icsInputs } from "./schema";
import { withIcsRole } from "./with-ics-role";

const SCORE_UNIQUE_CONSTRAINT = "credit_scores_application_id_unique";

/** The application already has a stored score. */
export class ScoreAlreadyStored extends Error {
  constructor() {
    super("score already stored");
    this.name = "ScoreAlreadyStored";
  }
}

/**
 * The only door between the scoring service and the database. Each method
 * runs its fixed query inside `withIcsRole`, so it touches nothing but
 * `ics_inputs` and `credit_scores`, which is all `lokartha_ics` may read.
 */
export interface IcsStore {
  /** The aggregates features extraction stored, or null before it ran. */
  readInput(applicationId: string): Promise<IcsInput | null>;
  /**
   * Store the one score of an application together with the canonical hash of
   * the input it was computed from. Throws `ScoreAlreadyStored` when there is
   * one already.
   */
  insertScore(
    applicationId: string,
    result: IcsResult,
    rulesVersion: string,
    rulesHash: string,
    inputHash: string,
  ): Promise<void>;
  readScore(applicationId: string): Promise<IcsResult | null>;
  /** The hash of the input the stored score was computed from. */
  readScoredInputHash(applicationId: string): Promise<string | null>;
}

export function createIcsStore(db: Db): IcsStore {
  return {
    readInput: (applicationId) =>
      withIcsRole(db, async (tx) => {
        const [row] = await tx
          .select({ input: icsInputs.input })
          .from(icsInputs)
          .where(eq(icsInputs.applicationId, applicationId));
        return row ? IcsInputSchema.parse(row.input) : null;
      }),

    async insertScore(
      applicationId,
      result,
      rulesVersion,
      rulesHash,
      inputHash,
    ) {
      try {
        await withIcsRole(db, async (tx) => {
          await tx.insert(creditScores).values({
            applicationId,
            result,
            rulesVersion,
            rulesHash,
            inputHash,
          });
        });
      } catch (error) {
        if (isUniqueViolation(error, [SCORE_UNIQUE_CONSTRAINT])) {
          throw new ScoreAlreadyStored();
        }
        throw error;
      }
    },

    readScore: (applicationId) =>
      withIcsRole(db, async (tx) => {
        const [row] = await tx
          .select({ result: creditScores.result })
          .from(creditScores)
          .where(eq(creditScores.applicationId, applicationId));
        return row ? IcsResultSchema.parse(row.result) : null;
      }),

    readScoredInputHash: (applicationId) =>
      withIcsRole(db, async (tx) => {
        const [row] = await tx
          .select({ inputHash: creditScores.inputHash })
          .from(creditScores)
          .where(eq(creditScores.applicationId, applicationId));
        return row?.inputHash ?? null;
      }),
  };
}
