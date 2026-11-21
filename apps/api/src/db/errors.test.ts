import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestDb, testDb } from "../test/db";
import { isUniqueViolation } from "./errors";
import { koperasi } from "./schema";

const violation = (fields: Record<string, unknown>): Error =>
  Object.assign(new Error("duplicate"), { code: "23505", ...fields });

describe("isUniqueViolation", () => {
  it("accepts any unique violation without a constraint filter", () => {
    expect(isUniqueViolation(violation({}))).toBe(true);
    expect(isUniqueViolation(new Error("other"))).toBe(false);
    expect(isUniqueViolation("23505")).toBe(false);
  });

  it("matches the constraint name from either driver, through causes", () => {
    const names = ["a_unique", "b_unique"];
    expect(
      isUniqueViolation(violation({ constraint: "a_unique" }), names),
    ).toBe(true);
    expect(
      isUniqueViolation(violation({ constraint_name: "b_unique" }), names),
    ).toBe(true);
    const wrapped = new Error("query failed", {
      cause: violation({ constraint: "b_unique" }),
    });
    expect(isUniqueViolation(wrapped, names)).toBe(true);
  });

  it("rejects another constraint, or one with no name", () => {
    const names = ["a_unique"];
    expect(
      isUniqueViolation(violation({ constraint: "c_unique" }), names),
    ).toBe(false);
    expect(isUniqueViolation(violation({}), names)).toBe(false);
    expect(
      isUniqueViolation(
        Object.assign(new Error("x"), {
          code: "23503",
          constraint: "a_unique",
        }),
        names,
      ),
    ).toBe(false);
  });
});

describe("isUniqueViolation on a real database error", () => {
  let t: TestDb;
  beforeAll(async () => {
    t = await testDb();
  });
  afterAll(async () => {
    await t.close();
  });

  it("sees the violated constraint name", async () => {
    await t.db.insert(koperasi).values({ name: "A", slug: "dup" });
    const error = await t.db
      .insert(koperasi)
      .values({ name: "B", slug: "dup" })
      .then(
        () => undefined,
        (e: unknown) => e,
      );
    expect(isUniqueViolation(error)).toBe(true);
    expect(isUniqueViolation(error, ["koperasi_slug_unique"])).toBe(true);
    expect(isUniqueViolation(error, ["source_proofs_nullifier_unique"])).toBe(
      false,
    );
    await t.admin.delete(koperasi).where(eq(koperasi.slug, "dup"));
  });
});
