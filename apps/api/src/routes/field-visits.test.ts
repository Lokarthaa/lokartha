import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { decryptJson } from "../crypto";
import {
  applications,
  auditLog,
  borrowers,
  fieldVisits,
  koperasiMembers,
} from "../db/schema";
import { haversineMeters } from "../services/geo";
import {
  type SeededKoperasi,
  seedBorrowerMember,
  seedKoperasi,
  type TestApp,
  testApp,
  testConfig,
} from "../test/app";
import { TEST_NOW_MS } from "../test/auth";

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

/** Monas, where the business is in these tests. */
const BUSINESS = { lat: -6.175392, lng: 106.827153 };
const METRES_PER_DEGREE = 111_195;
const SHA = "ab".repeat(32);
/** Fresh photo hashes, so that only the tests about reuse reuse one. */
let photoCounter = 0;
const freshSha = (): string => (++photoCounter).toString(16).padStart(64, "0");
const MINUTE_MS = 60_000;

/** A point `metres` due north of `from`. */
const northOf = (
  from: { lat: number; lng: number },
  metres: number,
): { lat: number; lng: number } => ({
  lat: from.lat + metres / METRES_PER_DEGREE,
  lng: from.lng,
});

const five = (rating: number) => ({ rating, note: `Catatan ${rating}` });
const FORM = {
  character: five(4),
  capacity: five(3),
  capital: five(3),
  collateral: five(2),
  condition: five(4),
};

interface Overrides {
  photo?: Record<string, unknown>;
  [key: string]: unknown;
}

/** A valid visit taken at the business, a minute ago. */
function visit(overrides: Overrides = {}): Record<string, unknown> {
  const { photo, ...rest } = overrides;
  return {
    form: FORM,
    photo: {
      source: "camera",
      capturedAt: new Date(TEST_NOW_MS - MINUTE_MS).toISOString(),
      sha256: freshSha(),
      ...photo,
    },
    ...BUSINESS,
    accuracyM: 10,
    ...rest,
  };
}

interface Enrolled {
  koperasi: SeededKoperasi;
  borrowerDid: string;
  applicationId: string;
}

/** An application under review of a koperasi, whose borrower has a business location unless `located` is false. */
async function enroll(slug: string, located = true): Promise<Enrolled> {
  const koperasi = await seedKoperasi(t, slug);
  const borrowerDid = `did:privy:${slug}-borrower`;
  await seedBorrowerMember(
    t,
    koperasi.koperasiId,
    koperasi.managerDid,
    borrowerDid,
  );
  if (located) {
    const [membership] = await t.db
      .select({ id: koperasiMembers.id })
      .from(koperasiMembers)
      .where(eq(koperasiMembers.userId, await t.userId(borrowerDid)));
    const set = await t.call(
      borrowerDid,
      "PATCH",
      `/memberships/${membership?.id}/business-location`,
      BUSINESS,
    );
    expect(set.status).toBe(200);
  }
  const [borrower] = await t.db
    .select({ id: borrowers.id })
    .from(borrowers)
    .where(eq(borrowers.koperasiId, koperasi.koperasiId));
  if (!borrower) throw new Error("no borrower");
  const [application] = await t.admin
    .insert(applications)
    .values({
      borrowerId: borrower.id,
      koperasiId: koperasi.koperasiId,
      applicationRef: `ref-${slug}-0001`,
      amount: 2_000_000,
      tenorWeeks: 8,
      purpose: "stok barang",
      applicationDate: "2026-11-01",
      status: "under_review",
    })
    .returning({ id: applications.id });
  if (!application) throw new Error("no application");
  return { koperasi, borrowerDid, applicationId: application.id };
}

const record = (
  did: string | null,
  applicationId: string,
  body: unknown,
): Promise<Response> =>
  t.call(did, "POST", `/applications/${applicationId}/field-visits`, body);

async function body<T>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

describe("POST /applications/:id/field-visits", () => {
  it("records a visit at the business: 201, no flags, encrypted location, one audit row", async () => {
    const e = await enroll("fv-ok");
    const response = await record(
      e.koperasi.officerDid,
      e.applicationId,
      visit({ photo: { sha256: SHA }, accuracyM: 12 }),
    );
    expect(response.status).toBe(201);
    const created = await body<{
      id: string;
      distanceM: number;
      flags: string[];
    }>(response);
    expect(created).toEqual({
      id: expect.any(String),
      distanceM: 0,
      flags: [],
    });

    const [row] = await t.db.select().from(fieldVisits);
    expect(row).toMatchObject({
      id: created.id,
      applicationId: e.applicationId,
      officerUserId: await t.userId(e.koperasi.officerDid),
      form: FORM,
      photoMeta: {
        source: "camera",
        capturedAt: new Date(TEST_NOW_MS - MINUTE_MS).toISOString(),
        sha256: SHA,
      },
      distanceM: 0,
      flags: [],
    });
    expect(row?.capturedAt.getTime()).toBe(TEST_NOW_MS - MINUTE_MS);
    // At rest the coordinates are ciphertext that opens with the column key.
    expect(row?.locationEnc).not.toContain("106.8");
    expect(decryptJson(testConfig.columnKey, row?.locationEnc ?? "")).toEqual(
      BUSINESS,
    );

    const log = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "field_visit.recorded"));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      actorUserId: await t.userId(e.koperasi.officerDid),
      objectType: "field_visit",
      objectId: created.id,
      meta: { applicationId: e.applicationId, flags: [] },
    });
  });

  it("keeps coordinates out of the audit trail", async () => {
    const e = await enroll("fv-audit");
    const away = northOf(BUSINESS, 600);
    expect(
      (await record(e.koperasi.officerDid, e.applicationId, visit(away)))
        .status,
    ).toBe(201);
    const trail = JSON.stringify(await t.db.select().from(auditLog));
    for (const coordinate of [
      String(away.lat),
      String(away.lng),
      "-6.17",
      "106.82",
    ]) {
      expect(trail).not.toContain(coordinate);
    }
    const [recorded] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "field_visit.recorded"));
    expect(recorded?.meta).toEqual({
      applicationId: e.applicationId,
      flags: ["FAR_FROM_BUSINESS"],
    });
  });

  describe("distance", () => {
    it("flags a visit 600 m away and reports the distance", async () => {
      const e = await enroll("fv-far");
      const away = northOf(BUSINESS, 600);
      const response = await record(
        e.koperasi.officerDid,
        e.applicationId,
        visit(away),
      );
      expect(response.status).toBe(201);
      const created = await body<{ distanceM: number; flags: string[] }>(
        response,
      );
      expect(created.distanceM).toBe(haversineMeters(BUSINESS, away));
      expect(created.distanceM).toBeGreaterThan(595);
      expect(created.distanceM).toBeLessThan(605);
      expect(created.flags).toEqual(["FAR_FROM_BUSINESS"]);
    });

    it("does not flag a visit 100 m away", async () => {
      const e = await enroll("fv-near");
      const response = await record(
        e.koperasi.officerDid,
        e.applicationId,
        visit(northOf(BUSINESS, 100)),
      );
      expect(response.status).toBe(201);
      const created = await body<{ distanceM: number; flags: string[] }>(
        response,
      );
      expect(created.distanceM).toBeGreaterThan(95);
      expect(created.distanceM).toBeLessThan(105);
      expect(created.flags).toEqual([]);
    });

    it("flags NO_BUSINESS_LOCATION, with no distance, when the borrower set none", async () => {
      const e = await enroll("fv-unlocated", false);
      const response = await record(
        e.koperasi.officerDid,
        e.applicationId,
        visit(),
      );
      expect(response.status).toBe(201);
      expect(await body(response)).toEqual({
        id: expect.any(String),
        distanceM: null,
        flags: ["NO_BUSINESS_LOCATION"],
      });
      const [row] = await t.db.select().from(fieldVisits);
      expect(row?.distanceM).toBeNull();
    });

    it("flags a GPS fix worse than 100 m, next to the distance flag", async () => {
      const e = await enroll("fv-accuracy");
      const flagsOf = async (accuracyM: number): Promise<string[]> =>
        (
          await body<{ flags: string[] }>(
            await record(
              e.koperasi.officerDid,
              e.applicationId,
              visit({ accuracyM, ...northOf(BUSINESS, 600) }),
            ),
          )
        ).flags;
      expect(await flagsOf(100)).toEqual(["FAR_FROM_BUSINESS"]);
      expect(await flagsOf(101)).toEqual([
        "FAR_FROM_BUSINESS",
        "LOW_GPS_ACCURACY",
      ]);
    });
  });

  describe("photo", () => {
    it("answers 422 PHOTO_NOT_CAMERA for a gallery photo, and writes nothing", async () => {
      const e = await enroll("fv-gallery");
      const response = await record(
        e.koperasi.officerDid,
        e.applicationId,
        visit({ photo: { source: "gallery" } }),
      );
      expect(response.status).toBe(422);
      expect(await body(response)).toEqual({ error: "PHOTO_NOT_CAMERA" });
      expect(await t.db.select().from(fieldVisits)).toHaveLength(0);
    });

    it("answers 422 for a capture 11 minutes old, and accepts one of exactly 10", async () => {
      const e = await enroll("fv-stale");
      const taken = (ms: number): Overrides => ({
        photo: { capturedAt: new Date(TEST_NOW_MS - ms).toISOString() },
      });
      const stale = await record(
        e.koperasi.officerDid,
        e.applicationId,
        visit(taken(11 * MINUTE_MS)),
      );
      expect(stale.status).toBe(422);
      expect(await body(stale)).toEqual({ error: "PHOTO_NOT_CAMERA" });
      expect(
        (
          await record(
            e.koperasi.officerDid,
            e.applicationId,
            visit(taken(10 * MINUTE_MS + 1000)),
          )
        ).status,
      ).toBe(422);
      expect(
        (
          await record(
            e.koperasi.officerDid,
            e.applicationId,
            visit(taken(10 * MINUTE_MS)),
          )
        ).status,
      ).toBe(201);
    });

    it("answers 422 for a capture more than a minute ahead of the server", async () => {
      const e = await enroll("fv-future");
      const ahead = (ms: number): Overrides => ({
        photo: { capturedAt: new Date(TEST_NOW_MS + ms).toISOString() },
      });
      for (const [offset, status] of [
        [61_000, 422],
        [60_000, 201],
      ] as const) {
        const response = await record(
          e.koperasi.officerDid,
          e.applicationId,
          visit(ahead(offset)),
        );
        expect(response.status, String(offset)).toBe(status);
      }
    });

    it("reads a capture time written with an offset", async () => {
      const e = await enroll("fv-offset");
      // The wall clock of UTC+7 for the instant a minute ago.
      const wall = new Date(TEST_NOW_MS - MINUTE_MS + 7 * 3_600_000)
        .toISOString()
        .slice(0, 19);
      const response = await record(
        e.koperasi.officerDid,
        e.applicationId,
        visit({ photo: { capturedAt: `${wall}+07:00` } }),
      );
      expect(response.status).toBe(201);
      const [row] = await t.db.select().from(fieldVisits);
      expect(row?.capturedAt.getTime()).toBe(TEST_NOW_MS - MINUTE_MS);
    });
  });

  describe("reused photo", () => {
    const flagsOf = async (response: Response): Promise<string[]> =>
      (await body<{ flags: string[] }>(response)).flags;

    it("flags DUPLICATE_PHOTO when an earlier visit of the same application used the photo", async () => {
      const e = await enroll("fv-dup");
      const first = await record(
        e.koperasi.officerDid,
        e.applicationId,
        visit({ photo: { sha256: SHA } }),
      );
      expect(await flagsOf(first)).toEqual([]);
      const second = await record(
        e.koperasi.officerDid,
        e.applicationId,
        visit({ photo: { sha256: SHA.toUpperCase() } }),
      );
      expect(second.status).toBe(201);
      expect(await flagsOf(second)).toEqual(["DUPLICATE_PHOTO"]);
    });

    it("flags it across applications, next to the other flags", async () => {
      const a = await enroll("fv-dup-a");
      const b = await enroll("fv-dup-b", false);
      const photo = { sha256: SHA };
      await record(a.koperasi.officerDid, a.applicationId, visit({ photo }));
      const reused = await record(
        b.koperasi.officerDid,
        b.applicationId,
        visit({ photo, accuracyM: 500 }),
      );
      expect(await flagsOf(reused)).toEqual([
        "NO_BUSINESS_LOCATION",
        "LOW_GPS_ACCURACY",
        "DUPLICATE_PHOTO",
      ]);
      const distinct = await record(
        b.koperasi.officerDid,
        b.applicationId,
        visit(),
      );
      expect(await flagsOf(distinct)).toEqual(["NO_BUSINESS_LOCATION"]);
    });
  });

  describe("status and access", () => {
    it("answers 409 INVALID_STATUS outside under_review, and writes nothing", async () => {
      const e = await enroll("fv-status");
      for (const status of ["submitted", "approved", "rejected"]) {
        await t.admin
          .update(applications)
          .set({ status })
          .where(eq(applications.id, e.applicationId));
        const response = await record(
          e.koperasi.officerDid,
          e.applicationId,
          visit(),
        );
        expect(response.status, status).toBe(409);
        expect(await body(response)).toEqual({ error: "INVALID_STATUS" });
      }
      expect(await t.db.select().from(fieldVisits)).toHaveLength(0);
    });

    it("answers 404 for the borrower, the manager, supervisor, another koperasi's officer and a stranger", async () => {
      const e = await enroll("fv-roles");
      const other = await seedKoperasi(t, "fv-roles-other");
      for (const did of [
        e.borrowerDid,
        e.koperasi.managerDid,
        e.koperasi.supervisorDid,
        other.officerDid,
        "did:privy:stranger",
      ]) {
        const response = await record(did, e.applicationId, visit());
        expect(response.status, did).toBe(404);
        expect(await body(response)).toEqual({ error: "NOT_FOUND" });
      }
      expect(await t.db.select().from(fieldVisits)).toHaveLength(0);
    });

    it("answers 404 for an officer who is the applicant", async () => {
      const e = await enroll("fv-self");
      // The borrower also holds the officer role: still not their own review.
      await t.admin.insert(koperasiMembers).values({
        userId: await t.userId(e.borrowerDid),
        koperasiId: e.koperasi.koperasiId,
        role: "koperasi_officer",
        status: "active",
      });
      const response = await record(e.borrowerDid, e.applicationId, visit());
      expect(response.status).toBe(404);
    });

    it("answers 404 for an unknown or malformed application", async () => {
      const e = await enroll("fv-unknown");
      for (const id of ["not-a-uuid", crypto.randomUUID()]) {
        expect(
          (await record(e.koperasi.officerDid, id, visit())).status,
          id,
        ).toBe(404);
      }
    });

    it("requires a token", async () => {
      const e = await enroll("fv-anon");
      expect((await record(null, e.applicationId, visit())).status).toBe(401);
    });
  });

  describe("body", () => {
    it("answers 400 for a malformed body", async () => {
      const e = await enroll("fv-bad");
      const without = (key: string): Record<string, unknown> => {
        const { [key]: _omitted, ...rest } = visit();
        return rest;
      };
      const bad: [string, unknown][] = [
        ["no form", without("form")],
        ["no photo", without("photo")],
        ["no lat", without("lat")],
        ["no lng", without("lng")],
        ["no accuracy", without("accuracyM")],
        ["lat out of range", visit({ lat: 90.5 })],
        ["lng out of range", visit({ lng: -180.5 })],
        ["lat as string", visit({ lat: "-6.17" })],
        ["negative accuracy", visit({ accuracyM: -1 })],
        ["extra field", visit({ extra: true })],
        ["rating 0", visit({ form: { ...FORM, capital: five(0) } })],
        ["rating 6", visit({ form: { ...FORM, capital: five(6) } })],
        ["rating 2.5", visit({ form: { ...FORM, capital: five(2.5) } })],
        [
          "empty note",
          visit({ form: { ...FORM, capital: { rating: 3, note: " " } } }),
        ],
        [
          "long note",
          visit({
            form: { ...FORM, capital: { rating: 3, note: "x".repeat(501) } },
          }),
        ],
        ["missing C", visit({ form: { ...FORM, condition: undefined } })],
        ["extra C", visit({ form: { ...FORM, capacity2: five(3) } })],
        [
          "extra rating key",
          visit({ form: { ...FORM, capital: { ...five(3), x: 1 } } }),
        ],
        ["bad hash", visit({ photo: { sha256: "abc" } })],
        ["unknown source", visit({ photo: { source: "scan" } })],
        ["bad date", visit({ photo: { capturedAt: "yesterday" } })],
        ["photo extra", visit({ photo: { uri: "file://x" } })],
      ];
      for (const [name, payload] of bad) {
        const response = await record(
          e.koperasi.officerDid,
          e.applicationId,
          payload,
        );
        expect(response.status, name).toBe(400);
      }
      expect(await t.db.select().from(fieldVisits)).toHaveLength(0);
    });

    it("answers 413 for a body over the limit", async () => {
      const e = await enroll("fv-big");
      const response = await record(
        e.koperasi.officerDid,
        e.applicationId,
        visit({
          form: { ...FORM, capital: { rating: 3, note: "x".repeat(70_000) } },
        }),
      );
      expect(response.status).toBe(413);
    });
  });
});

describe("GET /applications/:id/field-visits", () => {
  it("lists the visits for the staff of the koperasi, without coordinates", async () => {
    const e = await enroll("fv-list");
    const away = northOf(BUSINESS, 600);
    await record(e.koperasi.officerDid, e.applicationId, visit());
    await record(
      e.koperasi.officerDid,
      e.applicationId,
      visit({ ...away, accuracyM: 250 }),
    );
    for (const did of [
      e.koperasi.officerDid,
      e.koperasi.managerDid,
      e.koperasi.supervisorDid,
    ]) {
      const response = await t.call(
        did,
        "GET",
        `/applications/${e.applicationId}/field-visits`,
      );
      expect(response.status, did).toBe(200);
      const text = await response.clone().text();
      for (const coordinate of [
        "-6.17",
        "106.82",
        '"lat"',
        '"lng"',
        "locationEnc",
      ]) {
        expect(text, coordinate).not.toContain(coordinate);
      }
      const list = await body<Record<string, unknown>[]>(response);
      expect(list).toHaveLength(2);
      // Newest first.
      expect(list[0]).toEqual({
        id: expect.any(String),
        form: FORM,
        flags: ["FAR_FROM_BUSINESS", "LOW_GPS_ACCURACY"],
        distanceM: haversineMeters(BUSINESS, away),
        capturedAt: new Date(TEST_NOW_MS - MINUTE_MS).toISOString(),
        createdAt: expect.any(String),
      });
      expect(list[1]).toMatchObject({ distanceM: 0, flags: [] });
    }
  });

  it("answers an empty list when nothing was recorded", async () => {
    const e = await enroll("fv-empty");
    const response = await t.call(
      e.koperasi.officerDid,
      "GET",
      `/applications/${e.applicationId}/field-visits`,
    );
    expect(await body(response)).toEqual([]);
  });

  it("answers 404 for the borrower, another koperasi's staff and a stranger", async () => {
    const e = await enroll("fv-list-roles");
    const other = await seedKoperasi(t, "fv-list-other");
    await record(e.koperasi.officerDid, e.applicationId, visit());
    for (const did of [
      e.borrowerDid,
      other.officerDid,
      other.managerDid,
      "did:privy:stranger",
    ]) {
      const response = await t.call(
        did,
        "GET",
        `/applications/${e.applicationId}/field-visits`,
      );
      expect(response.status, did).toBe(404);
    }
  });

  it("does not list a visit of another application", async () => {
    const e = await enroll("fv-list-scope");
    await record(e.koperasi.officerDid, e.applicationId, visit());
    const [borrower] = await t.db
      .select({ id: borrowers.id })
      .from(borrowers)
      .where(and(eq(borrowers.koperasiId, e.koperasi.koperasiId)));
    const [second] = await t.admin
      .insert(applications)
      .values({
        borrowerId: borrower?.id ?? "",
        koperasiId: e.koperasi.koperasiId,
        applicationRef: "ref-fv-list-scope-2",
        amount: 2_000_000,
        tenorWeeks: 8,
        purpose: "stok barang",
        applicationDate: "2026-11-01",
        status: "under_review",
      })
      .returning({ id: applications.id });
    const response = await t.call(
      e.koperasi.officerDid,
      "GET",
      `/applications/${second?.id}/field-visits`,
    );
    expect(await body(response)).toEqual([]);
  });
});
