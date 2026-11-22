import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, borrowers, koperasiMembers } from "../db/schema";
import { seedKoperasi, type TestApp, testApp } from "../test/app";

let t: TestApp;
beforeAll(async () => {
  t = await testApp();
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

const WARUNG = "did:privy:warung";
const PROFILE = {
  businessName: "Warung Contoh",
  businessType: "grocery",
  address: "Jl. Uji No. 1",
};

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function join(did: string, koperasiId: string): Promise<Response> {
  return t.call(did, "POST", "/memberships", {
    koperasiId,
    businessProfile: PROFILE,
  });
}

describe("POST /memberships", () => {
  it("creates a pending borrower membership, a borrower and one audit row", async () => {
    const { koperasiId } = await seedKoperasi(t, "alpha");
    const response = await join(WARUNG, koperasiId);
    expect(response.status).toBe(201);
    const created = await json(response);
    expect(created).toMatchObject({
      koperasiId,
      role: "borrower",
      status: "pending",
    });

    const userId = await t.userId(WARUNG);
    const [borrower] = await t.db
      .select()
      .from(borrowers)
      .where(eq(borrowers.userId, userId));
    expect(borrower?.applicantRef).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(borrower).toMatchObject({
      koperasiId,
      businessName: "Warung Contoh",
      businessType: "grocery",
      address: "Jl. Uji No. 1",
    });

    const log = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "membership.requested"));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      actorUserId: userId,
      objectType: "membership",
      objectId: created.id,
      meta: { koperasiId, role: "borrower", status: "pending" },
    });
    expect(JSON.stringify(log[0]?.meta)).not.toContain("Warung");
  });

  it("shows the pending membership in /me", async () => {
    const { koperasiId } = await seedKoperasi(t, "alpha");
    await join(WARUNG, koperasiId);
    const me = await json(await t.call(WARUNG, "GET", "/me"));
    expect(me.memberships).toEqual([
      expect.objectContaining({
        koperasiId,
        koperasiSlug: "alpha",
        role: "borrower",
        status: "pending",
      }),
    ]);
  });

  it("answers 409 ALREADY_MEMBER on a second request and writes nothing", async () => {
    const { koperasiId } = await seedKoperasi(t, "alpha");
    await join(WARUNG, koperasiId);
    const before = await t.db.select().from(auditLog);

    const again = await join(WARUNG, koperasiId);
    expect(again.status).toBe(409);
    expect(await json(again)).toEqual({ error: "ALREADY_MEMBER" });
    expect(await t.db.select().from(borrowers)).toHaveLength(1);
    expect(await t.db.select().from(auditLog)).toHaveLength(before.length);
  });

  it("lets the same user join two koperasi", async () => {
    const a = await seedKoperasi(t, "alpha");
    const b = await seedKoperasi(t, "beta");
    expect((await join(WARUNG, a.koperasiId)).status).toBe(201);
    expect((await join(WARUNG, b.koperasiId)).status).toBe(201);
  });

  it("answers 404 for an unknown koperasi and 400 for a bad body", async () => {
    const unknown = await join(WARUNG, "11111111-1111-4111-8111-111111111111");
    expect(unknown.status).toBe(404);

    const { koperasiId } = await seedKoperasi(t, "alpha");
    const bad: unknown[] = [
      { koperasiId, businessProfile: { ...PROFILE, address: "" } },
      { koperasiId, businessProfile: { businessName: "x" } },
      { koperasiId: "nope", businessProfile: PROFILE },
      {},
    ];
    for (const payload of bad) {
      const response = await t.call(WARUNG, "POST", "/memberships", payload);
      expect(response.status).toBe(400);
      expect(await json(response)).toEqual({ error: "INVALID_REQUEST" });
    }
    expect(await t.db.select().from(borrowers)).toHaveLength(0);
  });

  it("requires a token", async () => {
    const { koperasiId } = await seedKoperasi(t, "alpha");
    const response = await t.call(null, "POST", "/memberships", {
      koperasiId,
      businessProfile: PROFILE,
    });
    expect(response.status).toBe(401);
  });
});

describe("POST /memberships/:id/approve", () => {
  async function pendingMembership(koperasiId: string): Promise<string> {
    const created = await json(await join(WARUNG, koperasiId));
    return created.id as string;
  }

  async function statusOf(id: string): Promise<string | undefined> {
    const [row] = await t.db
      .select({ status: koperasiMembers.status })
      .from(koperasiMembers)
      .where(eq(koperasiMembers.id, id));
    return row?.status;
  }

  it("lets the manager of that koperasi approve, with one audit row", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    const id = await pendingMembership(alpha.koperasiId);

    const response = await t.call(
      alpha.managerDid,
      "POST",
      `/memberships/${id}/approve`,
    );
    expect(response.status).toBe(200);
    expect(await json(response)).toEqual({ id, status: "active" });
    expect(await statusOf(id)).toBe("active");

    const log = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "membership.approved"));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      actorUserId: await t.userId(alpha.managerDid),
      objectType: "membership",
      objectId: id,
      meta: {
        koperasiId: alpha.koperasiId,
        role: "borrower",
        status: "active",
      },
    });
  });

  it("answers 404 for the officer, supervisor, borrower and another koperasi's manager", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    const beta = await seedKoperasi(t, "beta");
    const id = await pendingMembership(alpha.koperasiId);

    for (const did of [
      alpha.officerDid,
      alpha.supervisorDid,
      WARUNG,
      beta.managerDid,
      "did:privy:stranger",
    ]) {
      const response = await t.call(did, "POST", `/memberships/${id}/approve`);
      expect(response.status).toBe(404);
      expect(await json(response)).toEqual({ error: "NOT_FOUND" });
    }
    expect(await statusOf(id)).toBe("pending");
    expect(
      await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "membership.approved")),
    ).toHaveLength(0);
  });

  it("answers 404 when a manager approves their own membership", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    const own = await json(await join(alpha.managerDid, alpha.koperasiId));
    const id = own.id as string;

    const response = await t.call(
      alpha.managerDid,
      "POST",
      `/memberships/${id}/approve`,
    );
    expect(response.status).toBe(404);
    expect(await json(response)).toEqual({ error: "NOT_FOUND" });
    expect(await statusOf(id)).toBe("pending");
    expect(
      await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "membership.approved")),
    ).toHaveLength(0);
  });

  it("answers 404 for an unknown or malformed id", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    for (const id of ["11111111-1111-4111-8111-111111111111", "not-a-uuid"]) {
      const response = await t.call(
        alpha.managerDid,
        "POST",
        `/memberships/${id}/approve`,
      );
      expect(response.status).toBe(404);
    }
  });

  it("is idempotent and audits only the change", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    const id = await pendingMembership(alpha.koperasiId);
    await t.call(alpha.managerDid, "POST", `/memberships/${id}/approve`);
    const again = await t.call(
      alpha.managerDid,
      "POST",
      `/memberships/${id}/approve`,
    );
    expect(again.status).toBe(200);
    expect(await json(again)).toEqual({ id, status: "active" });
    expect(
      await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "membership.approved")),
    ).toHaveLength(1);
  });
});

describe("GET /koperasi/:id/memberships", () => {
  it("lists borrower memberships with their business profile for officer and manager", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    const created = await json(await join(WARUNG, alpha.koperasiId));

    for (const did of [alpha.officerDid, alpha.managerDid]) {
      const response = await t.call(
        did,
        "GET",
        `/koperasi/${alpha.koperasiId}/memberships`,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([
        {
          id: created.id,
          userId: await t.userId(WARUNG),
          status: "pending",
          createdAt: expect.any(String),
          ...PROFILE,
        },
      ]);
    }
  });

  it("answers 404 for the supervisor, a borrower and another koperasi's manager", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    const beta = await seedKoperasi(t, "beta");
    await join(WARUNG, alpha.koperasiId);
    for (const did of [alpha.supervisorDid, WARUNG, beta.managerDid]) {
      const response = await t.call(
        did,
        "GET",
        `/koperasi/${alpha.koperasiId}/memberships`,
      );
      expect(response.status).toBe(404);
    }
    const malformed = await t.call(
      alpha.managerDid,
      "GET",
      "/koperasi/not-a-uuid/memberships",
    );
    expect(malformed.status).toBe(404);
  });
});
