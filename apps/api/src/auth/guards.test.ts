import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { fixedClock } from "../clock";
import { applications, borrowers, koperasiMembers } from "../db/schema";
import { handleError } from "../http";
import { newRef } from "../refs";
import { seedKoperasi, type TestApp, testApp, testConfig } from "../test/app";
import {
  signTestToken,
  TEST_APP_ID,
  TEST_NOW_MS,
  testVerificationKeyPem,
} from "../test/auth";
import type { AppEnv } from "./context";
import {
  requireBorrowerOf,
  requireKoperasiRole,
  requireOfficerOf,
  requireStaffOf,
} from "./guards";
import { requireAuth } from "./middleware";
import { PrivyAuthVerifier } from "./verifier";

let t: TestApp;
let probe: Hono<AppEnv>;
beforeAll(async () => {
  t = await testApp();
  probe = new Hono<AppEnv>();
  probe.use(async (c, next) => {
    c.set("db", t.db);
    await next();
  });
  probe.use(
    requireAuth({
      config: testConfig,
      auth: new PrivyAuthVerifier(
        TEST_APP_ID,
        testVerificationKeyPem,
        fixedClock(TEST_NOW_MS),
      ),
    }),
  );
  probe.get("/role/:koperasiId", async (c) => {
    const row = await requireKoperasiRole(c, c.req.param("koperasiId"), [
      "koperasi_manager",
      "koperasi_supervisor",
    ]);
    return c.json({ role: row.role });
  });
  probe.get("/borrower/:id", async (c) =>
    c.json({ id: (await requireBorrowerOf(c, c.req.param("id"))).id }),
  );
  probe.get("/officer/:id", async (c) =>
    c.json({ id: (await requireOfficerOf(c, c.req.param("id"))).id }),
  );
  probe.get("/staff/:id", async (c) =>
    c.json({
      id: (
        await requireStaffOf(c, c.req.param("id"), [
          "koperasi_officer",
          "koperasi_manager",
        ])
      ).id,
    }),
  );
  probe.onError(handleError);
});
afterAll(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.reset();
});

async function get(did: string, path: string): Promise<Response> {
  return probe.request(path, {
    headers: { Authorization: `Bearer ${await signTestToken(did)}` },
  });
}

const UNKNOWN = "11111111-1111-4111-8111-111111111111";

async function seedApplication(
  koperasiId: string,
  ownerDid: string,
): Promise<string> {
  const userId = await t.userId(ownerDid);
  const [borrower] = await t.db
    .insert(borrowers)
    .values({ userId, koperasiId, applicantRef: newRef() })
    .returning({ id: borrowers.id });
  const [application] = await t.db
    .insert(applications)
    .values({
      borrowerId: borrower?.id ?? "",
      koperasiId,
      applicationRef: newRef(),
      amount: 1_000_000,
      tenorWeeks: 4,
      purpose: "stok",
      applicationDate: "2026-11-01",
      status: "submitted",
    })
    .returning({ id: applications.id });
  if (!application) throw new Error("seed failed");
  return application.id;
}

describe("requireKoperasiRole", () => {
  it("returns the membership for an active holder of an allowed role", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    for (const [did, role] of [
      [alpha.managerDid, "koperasi_manager"],
      [alpha.supervisorDid, "koperasi_supervisor"],
    ] as const) {
      const response = await get(did, `/role/${alpha.koperasiId}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ role });
    }
  });

  it("is 404 for another role, another koperasi, a stranger or a bad id", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    const beta = await seedKoperasi(t, "beta");
    const cases: [string, string][] = [
      [alpha.officerDid, alpha.koperasiId],
      [beta.managerDid, alpha.koperasiId],
      ["did:privy:stranger", alpha.koperasiId],
      [alpha.managerDid, UNKNOWN],
      [alpha.managerDid, "not-a-uuid"],
    ];
    for (const [did, koperasiId] of cases) {
      const response = await get(did, `/role/${koperasiId}`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "NOT_FOUND" });
    }
  });

  it("ignores a pending membership", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    await t.db.update(koperasiMembers).set({ status: "pending" });
    expect(
      (await get(alpha.managerDid, `/role/${alpha.koperasiId}`)).status,
    ).toBe(404);
  });
});

describe("requireBorrowerOf", () => {
  it("returns the application to its owner only", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    const id = await seedApplication(alpha.koperasiId, "did:privy:owner");
    await t.userId("did:privy:other");

    expect(
      await (await get("did:privy:owner", `/borrower/${id}`)).json(),
    ).toEqual({ id });
    for (const did of ["did:privy:other", alpha.officerDid, alpha.managerDid]) {
      expect((await get(did, `/borrower/${id}`)).status).toBe(404);
    }
  });

  it("is 404 for an unknown or malformed id", async () => {
    await t.userId("did:privy:owner");
    expect((await get("did:privy:owner", `/borrower/${UNKNOWN}`)).status).toBe(
      404,
    );
    expect((await get("did:privy:owner", "/borrower/x")).status).toBe(404);
  });
});

describe("requireOfficerOf", () => {
  it("returns the application to an active officer of its koperasi only", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    const beta = await seedKoperasi(t, "beta");
    const id = await seedApplication(alpha.koperasiId, "did:privy:owner");

    expect(
      await (await get(alpha.officerDid, `/officer/${id}`)).json(),
    ).toEqual({ id });
    for (const did of [
      beta.officerDid,
      alpha.managerDid,
      alpha.supervisorDid,
      "did:privy:owner",
    ]) {
      const response = await get(did, `/officer/${id}`);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: "NOT_FOUND" });
    }
  });

  it("ignores an officer whose membership is still pending", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    const id = await seedApplication(alpha.koperasiId, "did:privy:owner");
    await t.db
      .update(koperasiMembers)
      .set({ status: "pending" })
      .where(eq(koperasiMembers.role, "koperasi_officer"));
    expect((await get(alpha.officerDid, `/officer/${id}`)).status).toBe(404);
  });

  it("is 404 for an unknown or malformed id", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    expect((await get(alpha.officerDid, `/officer/${UNKNOWN}`)).status).toBe(
      404,
    );
    expect((await get(alpha.officerDid, "/officer/x")).status).toBe(404);
  });
});

describe("requireStaffOf", () => {
  it("returns the application to the allowed roles of its koperasi only", async () => {
    const alpha = await seedKoperasi(t, "alpha");
    const beta = await seedKoperasi(t, "beta");
    const id = await seedApplication(alpha.koperasiId, "did:privy:owner");

    for (const did of [alpha.officerDid, alpha.managerDid]) {
      expect(await (await get(did, `/staff/${id}`)).json()).toEqual({ id });
    }
    for (const did of [
      alpha.supervisorDid,
      beta.officerDid,
      beta.managerDid,
      "did:privy:owner",
    ]) {
      expect((await get(did, `/staff/${id}`)).status, did).toBe(404);
    }
  });
});
