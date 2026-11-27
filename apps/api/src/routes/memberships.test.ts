import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decryptJson } from "../crypto";
import { auditLog, borrowers, koperasiMembers } from "../db/schema";
import {
  seedBorrowerMember,
  seedKoperasi,
  type TestApp,
  testApp,
  testConfig,
} from "../test/app";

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

describe("business location", () => {
  const LOCATION = { lat: -6.175392, lng: 106.827153 };

  async function locationOf(
    userId: string,
  ): Promise<{ lat: number; lng: number } | null> {
    const [row] = await t.db
      .select({ enc: borrowers.businessLocationEnc })
      .from(borrowers)
      .where(eq(borrowers.userId, userId));
    return row?.enc ? decryptJson(testConfig.columnKey, row.enc) : null;
  }

  it("stores the coordinates of a membership request encrypted", async () => {
    const { koperasiId } = await seedKoperasi(t, "alpha");
    const response = await t.call(WARUNG, "POST", "/memberships", {
      koperasiId,
      businessProfile: { ...PROFILE, ...LOCATION },
    });
    expect(response.status).toBe(201);
    const userId = await t.userId(WARUNG);
    expect(await locationOf(userId)).toEqual(LOCATION);
    const [row] = await t.db
      .select({ enc: borrowers.businessLocationEnc })
      .from(borrowers);
    expect(row?.enc).not.toContain("106.8");
    expect(JSON.stringify(await t.db.select().from(auditLog))).not.toContain(
      "106.8",
    );
  });

  it("answers 400 for half a location or one out of range", async () => {
    const { koperasiId } = await seedKoperasi(t, "alpha");
    for (const extra of [
      { lat: -6.1 },
      { lng: 106.8 },
      { lat: 91, lng: 106.8 },
      { lat: -6.1, lng: -181 },
      { lat: "x", lng: 106.8 },
    ]) {
      const response = await t.call(WARUNG, "POST", "/memberships", {
        koperasiId,
        businessProfile: { ...PROFILE, ...extra },
      });
      expect(response.status, JSON.stringify(extra)).toBe(400);
    }
    expect(await t.db.select().from(borrowers)).toHaveLength(0);
  });

  describe("PATCH /memberships/:id/business-location", () => {
    async function member(koperasiId: string): Promise<string> {
      return (await json(await join(WARUNG, koperasiId))).id as string;
    }
    const patch = (
      did: string | null,
      id: string,
      body: unknown,
    ): Promise<Response> =>
      t.call(did, "PATCH", `/memberships/${id}/business-location`, body);

    it("lets the owner set it later and change it, with an audit row free of coordinates", async () => {
      const { koperasiId } = await seedKoperasi(t, "alpha");
      const id = await member(koperasiId);
      const userId = await t.userId(WARUNG);
      expect(await locationOf(userId)).toBeNull();

      const response = await patch(WARUNG, id, LOCATION);
      expect(response.status).toBe(200);
      expect(await json(response)).toEqual({ id });
      expect(await locationOf(userId)).toEqual(LOCATION);

      expect((await patch(WARUNG, id, { lat: -6.2, lng: 106.9 })).status).toBe(
        200,
      );
      expect(await locationOf(userId)).toEqual({ lat: -6.2, lng: 106.9 });

      const log = await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "borrower.business_location_set"));
      expect(log).toHaveLength(2);
      expect(log[0]).toMatchObject({
        actorUserId: userId,
        objectType: "membership",
        objectId: id,
        meta: { koperasiId },
      });
      const trail = JSON.stringify(log);
      for (const coordinate of ["-6.17", "106.8", "-6.2", "106.9"]) {
        expect(trail).not.toContain(coordinate);
      }
    });

    it("answers 404 for anyone but the owner, and for a malformed id", async () => {
      const { koperasiId, managerDid, officerDid } = await seedKoperasi(
        t,
        "alpha",
      );
      const id = await member(koperasiId);
      for (const did of [managerDid, officerDid, "did:privy:stranger"]) {
        expect((await patch(did, id, LOCATION)).status, did).toBe(404);
      }
      expect((await patch(WARUNG, "not-a-uuid", LOCATION)).status).toBe(404);
      // A staff membership is not a borrower's.
      const [staff] = await t.db
        .select({ id: koperasiMembers.id })
        .from(koperasiMembers)
        .where(eq(koperasiMembers.userId, await t.userId(managerDid)));
      expect((await patch(managerDid, staff?.id ?? "", LOCATION)).status).toBe(
        404,
      );
      expect(await locationOf(await t.userId(WARUNG))).toBeNull();
    });

    it("answers 404 for another borrower of the same koperasi", async () => {
      const { koperasiId, managerDid } = await seedKoperasi(t, "alpha");
      const id = await member(koperasiId);
      const other = "did:privy:warung-two";
      await seedBorrowerMember(t, koperasiId, managerDid, other);
      expect((await patch(other, id, LOCATION)).status).toBe(404);
      expect(await locationOf(await t.userId(WARUNG))).toBeNull();
      expect(await locationOf(await t.userId(other))).toBeNull();
    });

    it("answers 429 once the owner changes it too often", async () => {
      const { koperasiId } = await seedKoperasi(t, "alpha");
      const id = await member(koperasiId);
      for (let i = 0; i < 30; i++) {
        expect((await patch(WARUNG, id, LOCATION)).status).toBe(200);
      }
      expect((await patch(WARUNG, id, LOCATION)).status).toBe(429);
    });

    it("answers 400 for a bad location and requires a token", async () => {
      const { koperasiId } = await seedKoperasi(t, "alpha");
      const id = await member(koperasiId);
      for (const body of [
        {},
        { lat: -6.1 },
        { lat: 90.1, lng: 0 },
        { lat: 0, lng: 180.1 },
        { lat: 0, lng: 0, extra: 1 },
        { lat: "0", lng: 0 },
      ]) {
        expect(
          (await patch(WARUNG, id, body)).status,
          JSON.stringify(body),
        ).toBe(400);
      }
      expect((await patch(null, id, LOCATION)).status).toBe(401);
      expect(await locationOf(await t.userId(WARUNG))).toBeNull();
    });
  });
});
