import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, koperasi, koperasiMembers } from "../db/schema";
import { ADMIN_DID, seedKoperasi, type TestApp, testApp } from "../test/app";
import { signTestToken } from "../test/auth";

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

async function body(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function validBody(slug = "koperasi-satu"): Promise<{
  name: string;
  slug: string;
  signers: Record<string, string[]>;
}> {
  return {
    name: "Koperasi Satu",
    slug,
    signers: {
      officerUserIds: [await t.userId("did:privy:o")],
      managerUserIds: [await t.userId("did:privy:m")],
      supervisorUserIds: [await t.userId("did:privy:s")],
    },
  };
}

describe("POST /koperasi", () => {
  it("is 404 for a non-admin and creates nothing", async () => {
    const payload = await validBody();
    const response = await t.call(WARUNG, "POST", "/koperasi", payload);
    expect(response.status).toBe(404);
    expect(await body(response)).toEqual({ error: "NOT_FOUND" });
    expect(await t.db.select().from(koperasi)).toHaveLength(0);
  });

  it("creates the koperasi with three active signers and one audit row", async () => {
    const payload = await validBody();
    const response = await t.call(ADMIN_DID, "POST", "/koperasi", payload);
    expect(response.status).toBe(201);
    const created = await body(response);
    expect(created).toMatchObject({
      name: "Koperasi Satu",
      slug: "koperasi-satu",
    });

    const members = await t.db.select().from(koperasiMembers);
    expect(members.map((m) => [m.role, m.status]).sort()).toEqual([
      ["koperasi_manager", "active"],
      ["koperasi_officer", "active"],
      ["koperasi_supervisor", "active"],
    ]);
    expect(members.every((m) => m.koperasiId === created.id)).toBe(true);

    const log = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "koperasi.created"));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      action: "koperasi.created",
      objectType: "koperasi",
      objectId: created.id,
    });
    expect(log[0]?.actorUserId).toBe(await t.userId(ADMIN_DID));
    expect(JSON.stringify(log[0]?.meta)).not.toContain("Koperasi Satu");
  });

  it("answers 409 SLUG_TAKEN for a taken slug, without partial rows", async () => {
    await t.call(ADMIN_DID, "POST", "/koperasi", await validBody());
    const response = await t.call(
      ADMIN_DID,
      "POST",
      "/koperasi",
      await validBody(),
    );
    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: "SLUG_TAKEN" });
    expect(await t.db.select().from(koperasi)).toHaveLength(1);
    expect(await t.db.select().from(koperasiMembers)).toHaveLength(3);
    expect(
      await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "koperasi.created")),
    ).toHaveLength(1);
  });

  it("answers 400 INVALID_REQUEST for bad bodies", async () => {
    const good = await validBody();
    const unknownUser = "11111111-1111-4111-8111-111111111111";
    const cases: unknown[] = [
      { ...good, name: "" },
      { ...good, slug: "Has Spaces" },
      { ...good, slug: "-leading" },
      { ...good, signers: { ...good.signers, officerUserIds: [] } },
      { ...good, signers: { ...good.signers, managerUserIds: undefined } },
      { ...good, signers: { ...good.signers, supervisorUserIds: ["nope"] } },
      { ...good, signers: { ...good.signers, officerUserIds: [unknownUser] } },
      "not an object",
    ];
    for (const payload of cases) {
      const response = await t.call(ADMIN_DID, "POST", "/koperasi", payload);
      expect(response.status).toBe(400);
      expect(await body(response)).toEqual({ error: "INVALID_REQUEST" });
    }
    expect(await t.db.select().from(koperasi)).toHaveLength(0);
  });

  it("answers 400 for malformed JSON and 413 past 64 KB", async () => {
    const token = await signTestToken(ADMIN_DID);
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
    const malformed = await t.app.request("/koperasi", {
      method: "POST",
      headers,
      body: "{not json",
    });
    expect(malformed.status).toBe(400);
    const huge = await t.app.request("/koperasi", {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "x".repeat(100 * 1024) }),
    });
    expect(huge.status).toBe(413);
    expect(await body(huge)).toEqual({ error: "PAYLOAD_TOO_LARGE" });
  });

  it("answers 401, not 413, to an unauthenticated oversize request", async () => {
    const response = await t.app.request("/koperasi", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "x".repeat(100 * 1024) }),
    });
    expect(response.status).toBe(401);
    expect(await body(response)).toEqual({ error: "UNAUTHENTICATED" });
  });

  it.each([
    ["officer and manager", "officerUserIds", "managerUserIds"],
    ["manager and supervisor", "managerUserIds", "supervisorUserIds"],
    ["officer and supervisor", "officerUserIds", "supervisorUserIds"],
  ])("answers 400 when one user is both %s", async (_name, first, second) => {
    const both = await t.userId("did:privy:both");
    const payload = await validBody();
    payload.signers[first] = [both];
    payload.signers[second] = [both];
    const response = await t.call(ADMIN_DID, "POST", "/koperasi", payload);
    expect(response.status).toBe(400);
    expect(await body(response)).toEqual({ error: "INVALID_REQUEST" });
    expect(await t.db.select().from(koperasi)).toHaveLength(0);
    expect(await t.db.select().from(koperasiMembers)).toHaveLength(0);
  });

  it("counts a user listed twice in one role once", async () => {
    const payload = await validBody();
    const [officer] = payload.signers.officerUserIds ?? [];
    payload.signers.officerUserIds = [officer ?? "", officer ?? ""];
    const response = await t.call(ADMIN_DID, "POST", "/koperasi", payload);
    expect(response.status).toBe(201);
    expect(await t.db.select().from(koperasiMembers)).toHaveLength(3);
  });

  it("takes at most 10 signers per role", async () => {
    const payload = await validBody();
    const officers: string[] = [];
    for (let i = 0; i < 11; i++) {
      officers.push(await t.userId(`did:privy:extra-${i}`));
    }
    payload.signers.officerUserIds = officers.slice(0, 11);
    const tooMany = await t.call(ADMIN_DID, "POST", "/koperasi", payload);
    expect(tooMany.status).toBe(400);
    expect(await t.db.select().from(koperasi)).toHaveLength(0);

    payload.signers.officerUserIds = officers.slice(0, 10);
    const ok = await t.call(ADMIN_DID, "POST", "/koperasi", payload);
    expect(ok.status).toBe(201);
  });
});

describe("GET /koperasi", () => {
  it("lists name and slug for any signed-in user", async () => {
    await seedKoperasi(t, "alpha");
    await seedKoperasi(t, "beta");
    const response = await t.call(WARUNG, "GET", "/koperasi");
    expect(response.status).toBe(200);
    const { koperasi: list } = (await response.json()) as {
      koperasi: Record<string, unknown>[];
    };
    expect(list.map((k) => k.slug)).toEqual(["alpha", "beta"]);
    expect(Object.keys(list[0] ?? {}).sort()).toEqual(["id", "name", "slug"]);
  });
});

describe("rate limit on POST /koperasi/:id/pool", () => {
  it("allows 30 a minute per user and answers the 31st with 429", async () => {
    const own = await testApp();
    try {
      const path = "/koperasi/6b0d2c57-1d68-4b8e-9f0f-0f0e1c0a9a11/pool";
      const txHash = `0x${"ab".repeat(32)}`;
      for (let i = 0; i < 30; i++) {
        expect(
          (await own.call(ADMIN_DID, "POST", path, { txHash })).status,
        ).toBe(404);
      }
      const limited = await own.call(ADMIN_DID, "POST", path, { txHash });
      expect(limited.status).toBe(429);
      expect(await body(limited)).toEqual({ error: "RATE_LIMITED" });
    } finally {
      await own.close();
    }
  });
});
