import {
  generatePersona,
  hashCanonical,
  type IcsInput,
  RuleBasedExtractor,
  scoreIcs,
  toIcsInput,
} from "@lokartha/shared";
import { sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { type TestDb, testDb } from "../test/db";
import { seedApplication } from "../test/seed";
import { createIcsStore, ScoreAlreadyStored } from "./ics-store";
import { rowsOf } from "./rows";
import { icsInputs } from "./schema";
import * as icsRole from "./with-ics-role";

let t: TestDb;
beforeAll(async () => {
  t = await testDb();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
  vi.restoreAllMocks();
});

const persona = generatePersona("warung_qris_lancar");
const input: IcsInput = toIcsInput(
  new RuleBasedExtractor().extract({
    statement: persona.statement,
    ...(persona.qris ? { qris: persona.qris } : {}),
    applicant: persona.applicant,
  }),
);
const result = scoreIcs(input);

async function seedInput(applicationId: string): Promise<void> {
  await t.db.insert(icsInputs).values({ applicationId, input });
}

describe("createIcsStore", () => {
  it("reads nothing before features exist", async () => {
    const { applicationId } = await seedApplication(t.db);
    const store = createIcsStore(t.db);
    expect(await store.readInput(applicationId)).toBeNull();
    expect(await store.readScore(applicationId)).toBeNull();
    expect(await store.readScoredInputHash(applicationId)).toBeNull();
  });

  it("round-trips the input and a score with the hash it was scored from", async () => {
    const { applicationId } = await seedApplication(t.db);
    await seedInput(applicationId);
    const store = createIcsStore(t.db);
    expect(await store.readInput(applicationId)).toEqual(input);

    await store.insertScore(
      applicationId,
      result,
      result.rulesVersion,
      result.versions.rulesHash,
      hashCanonical(input),
    );
    expect(await store.readScore(applicationId)).toEqual(result);
    expect(await store.readScoredInputHash(applicationId)).toBe(
      hashCanonical(input),
    );
  });

  it("rejects a second score for the same application", async () => {
    const { applicationId } = await seedApplication(t.db);
    const store = createIcsStore(t.db);
    const args = [
      applicationId,
      result,
      result.rulesVersion,
      result.versions.rulesHash,
      hashCanonical(input),
    ] as const;
    await store.insertScore(...args);
    await expect(store.insertScore(...args)).rejects.toBeInstanceOf(
      ScoreAlreadyStored,
    );
  });

  it("runs every method as the lokartha_ics role", async () => {
    const { applicationId } = await seedApplication(t.db);
    await seedInput(applicationId);
    const original = icsRole.withIcsRole;
    const roles: string[] = [];
    const spy = vi.spyOn(icsRole, "withIcsRole").mockImplementation((db, fn) =>
      original(db, async (tx) => {
        const row = await tx.execute(sql`select current_user as role`);
        roles.push(rowsOf<{ role: string }>(row)[0]?.role ?? "");
        return fn(tx);
      }),
    );
    const store = createIcsStore(t.db);
    await store.readInput(applicationId);
    await store.insertScore(
      applicationId,
      result,
      result.rulesVersion,
      result.versions.rulesHash,
      hashCanonical(input),
    );
    await store.readScore(applicationId);
    await store.readScoredInputHash(applicationId);
    expect(spy).toHaveBeenCalledTimes(4);
    expect(roles).toEqual(new Array(4).fill("lokartha_ics"));
  });
});
