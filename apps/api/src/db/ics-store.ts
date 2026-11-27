import {
  type IcsInput,
  IcsInputSchema,
  type IcsResult,
  IcsResultSchema,
} from "@lokartha/shared";
import { and, desc, eq, isNotNull, isNull, type SQL } from "drizzle-orm";
import type { Db } from "./client";
import { isUniqueViolation } from "./errors";
import { creditScores, icsInputs } from "./schema";
import { withIcsRole } from "./with-ics-role";

/** The index that allows one live (not superseded) score per application. */
const LIVE_SCORE_UNIQUE_INDEX = "credit_scores_live_application_key";

/** The application already has a live (not superseded) score. */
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
 *
 * A score a reverification request superseded is absent here, and so is the
 * input it was computed from, until features are stored again: the
 * application is then scored afresh from the new evidence, never from the old.
 */
export interface IcsStore {
  /**
   * The aggregates features extraction stored, or null before it ran or while
   * they predate the latest superseded score.
   */
  readInput(applicationId: string): Promise<IcsInput | null>;
  /**
   * Store the live score of an application together with the canonical hash of
   * the input it was computed from. Throws `ScoreAlreadyStored` when there is
   * a live one already.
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

const liveScoreOf = (applicationId: string): SQL | undefined =>
  and(
    eq(creditScores.applicationId, applicationId),
    isNull(creditScores.supersededAt),
  );

export function createIcsStore(db: Db): IcsStore {
  return {
    readInput: (applicationId) =>
      withIcsRole(db, async (tx) => {
        const [row] = await tx
          .select({ input: icsInputs.input, storedAt: icsInputs.createdAt })
          .from(icsInputs)
          .where(eq(icsInputs.applicationId, applicationId));
        if (!row) return null;
        const [superseded] = await tx
          .select({ at: creditScores.supersededAt })
          .from(creditScores)
          .where(
            and(
              eq(creditScores.applicationId, applicationId),
              isNotNull(creditScores.supersededAt),
            ),
          )
          .orderBy(desc(creditScores.supersededAt))
          .limit(1);
        if (superseded?.at && row.storedAt <= superseded.at) return null;
        return IcsInputSchema.parse(row.input);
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
        if (isUniqueViolation(error, [LIVE_SCORE_UNIQUE_INDEX])) {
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
          .where(liveScoreOf(applicationId));
        return row ? IcsResultSchema.parse(row.result) : null;
      }),

    readScoredInputHash: (applicationId) =>
      withIcsRole(db, async (tx) => {
        const [row] = await tx
          .select({ inputHash: creditScores.inputHash })
          .from(creditScores)
          .where(liveScoreOf(applicationId));
        return row?.inputHash ?? null;
      }),
  };
}
