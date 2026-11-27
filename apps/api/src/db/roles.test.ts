import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { errorChain, type TestDb, testDb } from "../test/db";
import { seedApplication, seedProof } from "../test/seed";
import { rowsOf } from "./rows";
import { creditScores, icsInputs, koperasi } from "./schema";
import { IcsRoleEscapeError, withIcsRole } from "./with-ics-role";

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

const ICS_TABLES = ["ics_inputs", "credit_scores"];

/** Every public table except the two the ICS role may use. */
async function forbiddenTables(): Promise<string[]> {
  const result = await t.admin.execute(
    sql`select tablename from pg_tables where schemaname = 'public'`,
  );
  return rowsOf<{ tablename: string }>(result)
    .map((r) => r.tablename)
    .filter((name) => !ICS_TABLES.includes(name));
}

async function denied(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return errorChain(error);
  }
  throw new Error("expected the query to be rejected");
}

describe("lokartha_ics role", () => {
  it("cannot read any table other than ics_inputs and credit_scores", async () => {
    const tables = await forbiddenTables();
    expect(tables.length).toBeGreaterThanOrEqual(15);
    for (const table of tables) {
      const message = await denied(
        withIcsRole(t.admin, (tx) =>
          tx.execute(sql.raw(`select * from "${table}"`)),
        ),
      );
      expect(message, table).toMatch(/permission denied/);
    }
  });

  it("cannot update or delete credit_scores", async () => {
    const { applicationId } = await seedApplication(t.admin);
    await t.admin.insert(creditScores).values({
      applicationId,
      result: {},
      rulesVersion: "v1",
      rulesHash: "abc",
      inputHash: "0xabc",
    });
    for (const statement of [
      "update credit_scores set rules_version = 'v2'",
      "delete from credit_scores",
    ]) {
      const message = await denied(
        withIcsRole(t.admin, (tx) => tx.execute(sql.raw(statement))),
      );
      expect(message).toMatch(/permission denied/);
    }
    expect(await t.admin.select().from(creditScores)).toHaveLength(1);
  });

  it("cannot set the superseded mark of a score", async () => {
    for (const table of ["credit_scores", "signed_scores"]) {
      const result = await t.admin.execute(
        sql`select has_column_privilege('lokartha_ics', ${table}, 'superseded_at', 'UPDATE') as allowed`,
      );
      expect(rowsOf<{ allowed: boolean }>(result)[0]?.allowed, table).toBe(
        false,
      );
    }
  });

  it("cannot insert into ics_inputs", async () => {
    const { applicationId } = await seedApplication(t.admin);
    const message = await denied(
      withIcsRole(t.admin, (tx) =>
        tx.insert(icsInputs).values({ applicationId, input: {} }),
      ),
    );
    expect(message).toMatch(/permission denied/);
  });

  it("reads ics_inputs and writes then reads credit_scores", async () => {
    const { applicationId } = await seedApplication(t.admin);
    await t.admin.insert(icsInputs).values({ applicationId, input: { a: 1 } });

    const result = await withIcsRole(t.admin, async (tx) => {
      const inputs = await tx.select().from(icsInputs);
      await tx.insert(creditScores).values({
        applicationId,
        result: { grade: "B" },
        rulesVersion: "v1",
        rulesHash: "abc",
        inputHash: "0xabc",
      });
      const scores = await tx.select().from(creditScores);
      return { inputs, scores };
    });

    expect(result.inputs).toHaveLength(1);
    expect(result.scores).toHaveLength(1);
    expect(result.scores[0]?.result).toEqual({ grade: "B" });
  });

  it("returns to the session role after the transaction", async () => {
    await withIcsRole(t.admin, async () => undefined);
    const result = await t.admin.execute(sql`select current_user`);
    expect(rowsOf<{ current_user: string }>(result)[0]?.current_user).not.toBe(
      "lokartha_ics",
    );
    await expect(
      t.admin.execute(sql`select * from users`),
    ).resolves.toBeDefined();
  });
});

describe("withIcsRole escape detection", () => {
  const escapes: Record<string, string> = {
    "RESET ROLE": "reset role",
    "SET ROLE lokartha_app": "set role lokartha_app",
    "set_config('role', 'none', true)":
      "select set_config('role', 'none', true)",
  };

  for (const [name, statement] of Object.entries(escapes)) {
    it(`rejects and rolls back a callback that runs ${name}`, async () => {
      await expect(
        withIcsRole(t.admin, async (tx) => {
          await tx.execute(sql.raw(statement));
          await tx.insert(koperasi).values({ name: "Bocor", slug: "bocor" });
          return "ok";
        }),
      ).rejects.toBeInstanceOf(IcsRoleEscapeError);
      expect(await t.admin.select().from(koperasi)).toHaveLength(0);
    });
  }
});

describe("lokartha_app role", () => {
  const privilege = async (table: string, kind: string): Promise<boolean> => {
    const result = await t.admin.execute(
      sql`select has_table_privilege('lokartha_app', ${table}, ${kind}) as allowed`,
    );
    return rowsOf<{ allowed: boolean }>(result)[0]?.allowed ?? false;
  };

  it.each(["credit_scores", "credit_reviews", "source_proofs"])(
    "can read and insert %s but not update or delete it",
    async (table) => {
      expect(await privilege(table, "SELECT")).toBe(true);
      expect(await privilege(table, "INSERT")).toBe(true);
      expect(await privilege(table, "UPDATE")).toBe(false);
      expect(await privilege(table, "DELETE")).toBe(false);
    },
  );

  it("sets only the superseded mark of a score, and can read and insert the approvals", async () => {
    const columnPrivilege = async (
      table: string,
      column: string,
    ): Promise<boolean> => {
      const result = await t.admin.execute(
        sql`select has_column_privilege('lokartha_app', ${table}, ${column}, 'UPDATE') as allowed`,
      );
      return rowsOf<{ allowed: boolean }>(result)[0]?.allowed ?? false;
    };
    for (const table of ["credit_scores", "signed_scores"]) {
      expect(await columnPrivilege(table, "superseded_at"), table).toBe(true);
      expect(await columnPrivilege(table, "created_at"), table).toBe(false);
    }
    expect(await privilege("signed_approvals", "SELECT")).toBe(true);
    expect(await privilege("signed_approvals", "INSERT")).toBe(true);
    expect(await privilege("signed_approvals", "UPDATE")).toBe(false);
    expect(await privilege("field_visits", "SELECT")).toBe(true);
    expect(await privilege("field_visits", "INSERT")).toBe(true);
    expect(await privilege("field_visits", "UPDATE")).toBe(false);
  });

  it("only marks a challenge or a prepared approval used, and never updates a commitment", async () => {
    const columnPrivilege = async (
      table: string,
      column: string,
    ): Promise<boolean> => {
      const result = await t.admin.execute(
        sql`select has_column_privilege('lokartha_app', ${table}, ${column}, 'UPDATE') as allowed`,
      );
      return rowsOf<{ allowed: boolean }>(result)[0]?.allowed ?? false;
    };
    for (const table of ["wallet_challenges", "prepared_approvals"]) {
      expect(await privilege(table, "SELECT"), table).toBe(true);
      expect(await privilege(table, "INSERT"), table).toBe(true);
      expect(await privilege(table, "UPDATE"), table).toBe(false);
      expect(await columnPrivilege(table, "used_at"), table).toBe(true);
      expect(await columnPrivilege(table, "nonce"), table).toBe(false);
    }
    expect(await privilege("koperasi_commitments", "SELECT")).toBe(true);
    expect(await privilege("koperasi_commitments", "INSERT")).toBe(true);
    expect(await privilege("koperasi_commitments", "UPDATE")).toBe(false);
    expect(await columnPrivilege("koperasi_commitments", "commitment")).toBe(
      false,
    );
    // A commitment is switched on by its change and never rewritten.
    expect(await columnPrivilege("koperasi_commitments", "active")).toBe(true);
    expect(await columnPrivilege("koperasi_commitments", "salt_enc")).toBe(
      false,
    );
    expect(await privilege("pool_changes", "SELECT")).toBe(true);
    expect(await privilege("pool_changes", "INSERT")).toBe(true);
    expect(await privilege("pool_changes", "UPDATE")).toBe(false);
    expect(await columnPrivilege("pool_changes", "status")).toBe(true);
    for (const column of ["kind", "params", "payload", "proposed_by"]) {
      expect(await columnPrivilege("pool_changes", column), column).toBe(false);
    }
    expect(await privilege("pool_recoveries", "SELECT")).toBe(true);
    expect(await privilege("pool_recoveries", "INSERT")).toBe(true);
    expect(await privilege("pool_recoveries", "UPDATE")).toBe(false);
    expect(await columnPrivilege("pool_recoveries", "status")).toBe(true);
    expect(await columnPrivilege("pool_recoveries", "old_signers")).toBe(true);
    expect(await columnPrivilege("pool_recoveries", "retry_after")).toBe(true);
    for (const column of [
      "koperasi_id",
      "new_signers",
      "calldata_hash",
      "proposed_by",
    ]) {
      expect(await columnPrivilege("pool_recoveries", column), column).toBe(
        false,
      );
    }
  });

  it("still updates the tables the app rewrites", async () => {
    for (const table of ["consents", "kyc_documents", "ics_inputs", "users"]) {
      expect(await privilege(table, "UPDATE"), table).toBe(true);
    }
  });

  it("can read and write ordinary tables but not mutate audit_log", async () => {
    const { userId } = await seedApplication(t.admin);
    await t.admin.execute(
      sql`insert into audit_log (actor_user_id, action, object_type, object_id)
          values (${userId}, 'x', 'y', 'z')`,
    );

    await t.admin.transaction(async (tx) => {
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
        t.admin.transaction(async (tx) => {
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
    const { applicationId } = await seedApplication(t.admin);
    await seedProof(t.admin, applicationId, "claim-1", "null-1");
    const message = await denied(
      seedProof(t.admin, applicationId, "claim-1", "null-2"),
    );
    expect(message).toMatch(/unique|duplicate/i);
  });

  it("rejects a duplicate nullifier", async () => {
    const { applicationId } = await seedApplication(t.admin);
    await seedProof(t.admin, applicationId, "claim-1", "null-1");
    const message = await denied(
      seedProof(t.admin, applicationId, "claim-2", "null-1"),
    );
    expect(message).toMatch(/unique|duplicate/i);
  });
});
