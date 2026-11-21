import { hashCanonical, type IcsResult, scoreIcs } from "@lokartha/shared";
import { type IcsStore, ScoreAlreadyStored } from "../db/ics-store";
import { ApiError } from "../errors";

export interface Scoring {
  result: IcsResult;
  /** True when this call computed and stored the score. */
  created: boolean;
}

export interface StoredScore {
  result: IcsResult;
  /** The features were extracted again after this score was computed. */
  stale: boolean;
}

/**
 * Alternative credit score from stored cash-flow aggregates. It holds a store
 * and nothing else: no connection, no transaction, no credit tables. The
 * import-guard test in `ics.test.ts` keeps it that way.
 */
export class IcsService {
  constructor(private readonly store: IcsStore) {}

  /**
   * Score once, then replay. A stored score is returned again as long as the
   * input it was computed from is unchanged, else 409 `FEATURES_CHANGED`.
   */
  async score(applicationId: string): Promise<Scoring> {
    const input = await this.store.readInput(applicationId);
    if (input === null) throw new ApiError(409, "FEATURES_REQUIRED");
    const inputHash = hashCanonical(input);

    const existing = await this.store.readScore(applicationId);
    if (existing) return this.replay(applicationId, existing, inputHash);

    const result = scoreIcs(input);
    try {
      await this.store.insertScore(
        applicationId,
        result,
        result.rulesVersion,
        result.versions.rulesHash,
        inputHash,
      );
    } catch (error) {
      if (!(error instanceof ScoreAlreadyStored)) throw error;
      // A concurrent call stored it first: answer as for a repeated call.
      const stored = await this.store.readScore(applicationId);
      if (stored === null) throw error;
      return this.replay(applicationId, stored, inputHash);
    }
    return { result, created: true };
  }

  /** The stored score and whether its input has changed since, or null when none was computed. */
  async get(applicationId: string): Promise<StoredScore | null> {
    const result = await this.store.readScore(applicationId);
    if (result === null) return null;
    const [scoredFrom, input] = await Promise.all([
      this.store.readScoredInputHash(applicationId),
      this.store.readInput(applicationId),
    ]);
    return {
      result,
      stale: input === null || scoredFrom !== hashCanonical(input),
    };
  }

  private async replay(
    applicationId: string,
    stored: IcsResult,
    inputHash: string,
  ): Promise<Scoring> {
    const scoredFrom = await this.store.readScoredInputHash(applicationId);
    if (scoredFrom !== inputHash) throw new ApiError(409, "FEATURES_CHANGED");
    return { result: stored, created: false };
  }
}
