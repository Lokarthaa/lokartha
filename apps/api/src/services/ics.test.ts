import { readFileSync } from "node:fs";
import {
  generatePersona,
  hashCanonical,
  type IcsResult,
  RuleBasedExtractor,
  scoreIcs,
  toIcsInput,
} from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import { type IcsStore, ScoreAlreadyStored } from "../db/ics-store";
import { ApiError } from "../errors";
import { IcsService } from "./ics";

const persona = generatePersona("warung_qris_lancar");
const input = toIcsInput(
  new RuleBasedExtractor().extract({
    statement: persona.statement,
    ...(persona.qris ? { qris: persona.qris } : {}),
    applicant: persona.applicant,
  }),
);
const result = scoreIcs(input);

/** A store whose `insertScore` loses the race: another call stored a score first. */
function racedStore(scoredFrom: string): IcsStore {
  let stored: IcsResult | null = null;
  return {
    readInput: async () => input,
    readScore: async () => stored,
    readScoredInputHash: async () => scoredFrom,
    insertScore: async () => {
      stored = result;
      throw new ScoreAlreadyStored();
    },
  };
}

describe("IcsService, a concurrent call stored the score first", () => {
  it("replays the stored score when the input is unchanged", async () => {
    const service = new IcsService(racedStore(hashCanonical(input)));
    expect(await service.score("app")).toEqual({ result, created: false });
  });

  it("answers FEATURES_CHANGED when the stored score came from another input", async () => {
    const service = new IcsService(racedStore("0xother"));
    await expect(service.score("app")).rejects.toMatchObject({
      status: 409,
      code: "FEATURES_CHANGED",
    });
    await expect(service.score("app")).rejects.toBeInstanceOf(ApiError);
  });
});

describe("services/ics.ts", () => {
  const source = readFileSync(new URL("./ics.ts", import.meta.url), "utf8");
  const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);

  it("reaches the database only through the ics store", () => {
    expect(imports).toContain("../db/ics-store");
    for (const forbidden of [
      "../db/client",
      "../db/schema",
      "../db/with-ics-role",
    ]) {
      expect(imports).not.toContain(forbidden);
    }
    expect(imports.filter((i) => i?.startsWith("drizzle-orm"))).toEqual([]);
  });
});
