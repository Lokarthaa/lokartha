import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { errorChain, rowsOf, type TestDb, testDb } from "../test/db";
import { seedApplication, seedProof } from "../test/seed";
import { creditScores, icsInputs } from "./schema";
import { withIcsRole } from "./with-ics-role";

let t: TestDb;

beforeAll(async () => {
  t = await testDb();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

const FORBIDDEN_TABLES = [
  "credit_reviews",
  "credit_observations",
  "ideb_reports",
  "source_data",
  "extracted_features",
  "users",
  "applications",
  "audit_log",
];

async function denied(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return errorChain(error);
  }
  throw new Error("expected the query to be rejected");
}

describe("lokartha_ics role", () => {
  for (const table of FORBIDDEN_TABLES) {
    it(`cannot read ${table}`, async () => {
      const message = await denied(
        withIcsRole(t.db, (tx) =>
          tx.execute(sql.raw(`select * from ${table}`)),
        ),
      );
      expect(message).toMatch(/permission denied/);
    });
  }

  it("cannot insert into ics_inputs", async () => {
    const { applicationId } = await seedApplication(t.db);
    const message = await denied(
      withIcsRole(t.db, (tx) =>
        tx.insert(icsInputs).values({ applicationId, input: {} }),
      ),
    );
    expect(message).toMatch(/permission denied/);
  });

  it("reads ics_inputs and writes then reads credit_scores", async () => {
    const { applicationId } = await seedApplication(t.db);
    await t.db.insert(icsInputs).values({ applicationId, input: { a: 1 } });

    const result = await withIcsRole(t.db, async (tx) => {
      const inputs = await tx.select().from(icsInputs);
      await tx.insert(creditScores).values({
        applicationId,
        result: { grade: "B" },
        rulesVersion: "v1",
        rulesHash: "abc",
      });
      const scores = await tx.select().from(creditScores);
      return { inputs, scores };
    });

    expect(result.inputs).toHaveLength(1);
    expect(result.scores).toHaveLength(1);
    expect(result.scores[0]?.result).toEqual({ grade: "B" });
  });

  it("returns to the session role after the transaction", async () => {
    await withIcsRole(t.db, async () => undefined);
    const result = await t.db.execute(sql`select current_user`);
    expect(rowsOf<{ current_user: string }>(result)[0]?.current_user).not.toBe(
      "lokartha_ics",
    );
    await expect(t.db.execute(sql`select * from users`)).resolves.toBeDefined();
  });
});

describe("lokartha_app role", () => {
  it("can read and write ordinary tables but not mutate audit_log", async () => {
    const { userId } = await seedApplication(t.db);
    await t.db.execute(
      sql`insert into audit_log (actor_user_id, action, object_type, object_id)
          values (${userId}, 'x', 'y', 'z')`,
    );

    await t.db.transaction(async (tx) => {
      await tx.execute(sql`set local role lokartha_app`);
      await tx.execute(sql`select * from users`);
      await tx.execute(sql`select * from audit_log`);
      await tx.execute(
        sql`insert into audit_log (action, object_type, object_id)
            values ('a', 'b', 'c')`,
      );
    });

    for (const statement of [
      "update audit_log set action = 'tampered'",
      "delete from audit_log",
      "truncate audit_log",
    ]) {
      const message = await denied(
        t.db.transaction(async (tx) => {
          await tx.execute(sql`set local role lokartha_app`);
          await tx.execute(sql.raw(statement));
        }),
      );
      expect(message).toMatch(/permission denied/);
    }
  });
});

describe("source_proofs uniqueness", () => {
  it("rejects a duplicate claim_identifier", async () => {
    const { applicationId } = await seedApplication(t.db);
    await seedProof(t.db, applicationId, "claim-1", "null-1");
    const message = await denied(
      seedProof(t.db, applicationId, "claim-1", "null-2"),
    );
    expect(message).toMatch(/unique|duplicate/i);
  });

  it("rejects a duplicate nullifier", async () => {
    const { applicationId } = await seedApplication(t.db);
    await seedProof(t.db, applicationId, "claim-1", "null-1");
    const message = await denied(
      seedProof(t.db, applicationId, "claim-2", "null-1"),
    );
    expect(message).toMatch(/unique|duplicate/i);
  });
});
