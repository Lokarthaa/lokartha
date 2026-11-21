import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FixtureEkyc } from "../adapters/ekyc";
import { decryptJson } from "../crypto";
import { auditLog, borrowers, kycDocuments } from "../db/schema";
import { kycStatus } from "../services/kyc";
import {
  type SeededKoperasi,
  seedBorrowerMember,
  seedKoperasi,
  type TestApp,
  testApp,
  testConfig,
} from "../test/app";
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
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff, 0xe0];
const GIF = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];

function file(magic: number[], size: number, type: string, name: string): File {
  const bytes = new Uint8Array(size);
  bytes.set(magic);
  return new File([bytes], name, { type });
}
const png = (size = 1024): File => file(PNG, size, "image/png", "a.png");

function kycForm(
  fields: {
    ktp?: File;
    selfie?: File;
    fixtureId?: string;
    koperasiId?: string;
  } = {},
): FormData {
  const form = new FormData();
  form.set("ktp", fields.ktp ?? png());
  form.set("selfie", fields.selfie ?? png());
  form.set("fixtureId", fields.fixtureId ?? "warung_qris_lancar");
  if (fields.koperasiId) form.set("koperasiId", fields.koperasiId);
  return form;
}

async function member(slug = "alpha"): Promise<SeededKoperasi> {
  const seeded = await seedKoperasi(t, slug);
  await seedBorrowerMember(t, seeded.koperasiId, seeded.managerDid, WARUNG);
  return seeded;
}

describe("FixtureEkyc", () => {
  it("returns a 16-digit synthetic NIK per persona and rejects unknown ids", async () => {
    const ekyc = new FixtureEkyc();
    const first = await ekyc.verify({ fixtureId: "warung_qris_lancar" });
    const second = await ekyc.verify({ fixtureId: "warung_tanpa_qris" });
    expect(first?.nik).toBe("3171000101900000");
    expect(second?.nik).toMatch(/^3171020101900002$/);
    expect(await ekyc.verify({ fixtureId: "nobody" })).toBeNull();
  });
});

describe("POST /kyc", () => {
  it("stores the encrypted persona identity and audits it without PII", async () => {
    const { koperasiId } = await member();
    const response = await t.callForm(WARUNG, "POST", "/kyc", kycForm());
    expect(response.status).toBe(201);
    expect(await response.json()).toEqual({ status: "verified" });

    const rows = await t.db.select().from(kycDocuments);
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row) throw new Error("no kyc row");
    expect(row.status).toBe("verified");
    expect(row.fixtureId).toBe("warung_qris_lancar");
    const name = new FixtureEkyc();
    const expected = await name.verify({ fixtureId: "warung_qris_lancar" });
    expect(decryptJson(testConfig.columnKey, row.ekycNameEnc)).toBe(
      expected?.name,
    );
    expect(decryptJson(testConfig.columnKey, row.nikEnc)).toBe(expected?.nik);
    // The raw name and NIK appear in no column.
    const stored = JSON.stringify(row);
    expect(stored).not.toContain(expected?.name ?? "?");
    expect(stored).not.toContain(expected?.nik ?? "?");

    const [entry] = await t.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.action, "kyc.submitted"));
    expect(entry?.meta).toEqual({
      borrowerId: row.borrowerId,
      status: "verified",
    });
    expect(JSON.stringify(entry)).not.toContain(expected?.name ?? "?");
    expect(koperasiId).toBeTruthy();
  });

  it("accepts a jpeg", async () => {
    await member();
    const jpeg = file(JPEG, 512, "image/jpeg", "a.jpg");
    const response = await t.callForm(
      WARUNG,
      "POST",
      "/kyc",
      kycForm({ ktp: jpeg, selfie: jpeg }),
    );
    expect(response.status).toBe(201);
  });

  it("rejects a gif with 415", async () => {
    await member();
    const gif = file(GIF, 512, "image/gif", "a.gif");
    const response = await t.callForm(
      WARUNG,
      "POST",
      "/kyc",
      kycForm({ ktp: gif }),
    );
    expect(response.status).toBe(415);
    expect(await t.db.select().from(kycDocuments)).toHaveLength(0);
  });

  it("rejects a declared type that does not match the bytes with 415", async () => {
    await member();
    const lying = file(GIF, 512, "image/png", "a.png");
    const response = await t.callForm(
      WARUNG,
      "POST",
      "/kyc",
      kycForm({ selfie: lying }),
    );
    expect(response.status).toBe(415);
    const wrongLabel = file(PNG, 512, "image/jpeg", "a.jpg");
    const second = await t.callForm(
      WARUNG,
      "POST",
      "/kyc",
      kycForm({ ktp: wrongLabel }),
    );
    expect(second.status).toBe(415);
  });

  it("rejects a missing file or fixtureId with 400", async () => {
    await member();
    const form = new FormData();
    form.set("fixtureId", "warung_qris_lancar");
    form.set("ktp", png());
    expect((await t.callForm(WARUNG, "POST", "/kyc", form)).status).toBe(400);
  });

  it("rejects a 6 MB upload with 413", async () => {
    await member();
    const big = png(6 * 1024 * 1024);
    const response = await t.callForm(
      WARUNG,
      "POST",
      "/kyc",
      kycForm({ ktp: big }),
    );
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: "PAYLOAD_TOO_LARGE" });
  });

  it("stores a failed row and returns 422 EKYC_FAILED for an unknown fixture", async () => {
    await member();
    const response = await t.callForm(
      WARUNG,
      "POST",
      "/kyc",
      kycForm({ fixtureId: "nobody" }),
    );
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: "EKYC_FAILED" });
    const [row] = await t.db.select().from(kycDocuments);
    expect(row?.status).toBe("failed");
    expect((await t.call(WARUNG, "GET", "/kyc")).status).toBe(200);
  });

  it("returns 404 before the caller is an active borrower member", async () => {
    const { koperasiId } = await seedKoperasi(t, "alpha");
    expect((await t.callForm(WARUNG, "POST", "/kyc", kycForm())).status).toBe(
      404,
    );
    // A pending membership is not enough.
    await t.call(WARUNG, "POST", "/memberships", {
      koperasiId,
      businessProfile: { businessName: "W", businessType: "t", address: "a" },
    });
    expect((await t.callForm(WARUNG, "POST", "/kyc", kycForm())).status).toBe(
      404,
    );
  });

  it("requires a token", async () => {
    expect((await t.callForm(null, "POST", "/kyc", kycForm())).status).toBe(
      401,
    );
  });

  it("replaces the earlier result on a second success", async () => {
    await member();
    await t.callForm(WARUNG, "POST", "/kyc", kycForm());
    const again = await t.callForm(
      WARUNG,
      "POST",
      "/kyc",
      kycForm({ fixtureId: "warung_tanpa_qris" }),
    );
    expect(again.status).toBe(201);
    const rows = await t.db
      .select()
      .from(kycDocuments)
      .orderBy(desc(kycDocuments.createdAt));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.fixtureId).toBe("warung_tanpa_qris");
  });

  it("does not let a failed retry downgrade a verified result", async () => {
    await member();
    await t.callForm(WARUNG, "POST", "/kyc", kycForm());
    const failed = await t.callForm(
      WARUNG,
      "POST",
      "/kyc",
      kycForm({ fixtureId: "nobody" }),
    );
    expect(failed.status).toBe(422);
    const status = await t.call(WARUNG, "GET", "/kyc");
    expect(await status.json()).toEqual({ status: "verified" });
  });

  it("needs koperasiId to choose between several memberships", async () => {
    const first = await member("alpha");
    const second = await seedKoperasi(t, "beta");
    await seedBorrowerMember(t, second.koperasiId, second.managerDid, WARUNG);
    const ambiguous = await t.callForm(WARUNG, "POST", "/kyc", kycForm());
    expect(ambiguous.status).toBe(400);
    const chosen = await t.callForm(
      WARUNG,
      "POST",
      "/kyc",
      kycForm({ koperasiId: first.koperasiId }),
    );
    expect(chosen.status).toBe(201);
    const other = await t.callForm(
      WARUNG,
      "POST",
      "/kyc",
      kycForm({ koperasiId: "00000000-0000-4000-8000-000000000000" }),
    );
    expect(other.status).toBe(404);
  });
});

describe("POST /kyc, malformed and persisted data", () => {
  async function raw(contentType: string, body: string): Promise<Response> {
    const token = await signTestToken(WARUNG);
    return t.app.request("/kyc", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": contentType,
      },
      body,
    });
  }

  it("rejects a multipart body with no boundary with 400", async () => {
    await member();
    const response = await raw("multipart/form-data", "garbage");
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "INVALID_REQUEST" });
  });

  it("rejects a truncated multipart body with 400", async () => {
    await member();
    const body =
      '--xyz\r\nContent-Disposition: form-data; name="ktp"; filename="a.png"\r\nContent-Type: image/png\r\n\r\n\x89PNG';
    const response = await raw("multipart/form-data; boundary=xyz", body);
    expect(response.status).toBe(400);
  });

  it("does not persist an unrecognised fixtureId", async () => {
    await member();
    const unknown = "unknown-fixture-string-9f3";
    await t.callForm(WARUNG, "POST", "/kyc", kycForm({ fixtureId: unknown }));
    const [row] = await t.db.select().from(kycDocuments);
    expect(row?.status).toBe("failed");
    expect(row?.fixtureId).toBeNull();
    expect(JSON.stringify(row)).not.toContain(unknown);
  });

  it("keeps a single row per borrower, in the schema and through the API", async () => {
    await member();
    await t.callForm(WARUNG, "POST", "/kyc", kycForm());
    await t.callForm(
      WARUNG,
      "POST",
      "/kyc",
      kycForm({ fixtureId: "warung_tanpa_qris" }),
    );
    const [row] = await t.db.select().from(kycDocuments);
    if (!row) throw new Error("no kyc row");
    expect(await t.db.select().from(kycDocuments)).toHaveLength(1);
    await expect(
      t.db.insert(kycDocuments).values({
        borrowerId: row.borrowerId,
        ekycNameEnc: "x",
        nikEnc: "y",
        status: "failed",
      }),
    ).rejects.toThrow();
    expect(await kycStatus(t.db, row.borrowerId)).toBe("verified");
  });

  it("serialises concurrent submissions into one row", async () => {
    await member();
    const responses = await Promise.all([
      t.callForm(WARUNG, "POST", "/kyc", kycForm()),
      t.callForm(
        WARUNG,
        "POST",
        "/kyc",
        kycForm({ fixtureId: "warung_tanpa_qris" }),
      ),
      t.callForm(WARUNG, "POST", "/kyc", kycForm({ fixtureId: "nobody" })),
    ]);
    expect(responses.every((r) => r.status === 201 || r.status === 422)).toBe(
      true,
    );
    expect(await t.db.select().from(kycDocuments)).toHaveLength(1);
  });
});

describe("kycStatus", () => {
  it("is null before any submission", async () => {
    await member();
    const userId = await t.userId(WARUNG);
    const [b] = await t.db
      .select()
      .from(borrowers)
      .where(eq(borrowers.userId, userId));
    expect(await kycStatus(t.db, b?.id ?? "")).toBeNull();
  });
});

describe("GET /kyc", () => {
  it("rejects a malformed koperasiId with 400", async () => {
    await member();
    const response = await t.call(WARUNG, "GET", "/kyc?koperasiId=nope");
    expect(response.status).toBe(400);
  });

  it("returns only the status, never the name or NIK", async () => {
    await member();
    await t.callForm(WARUNG, "POST", "/kyc", kycForm());
    const response = await t.call(WARUNG, "GET", "/kyc");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "verified" });
  });

  it("reports pending before any submission", async () => {
    await member();
    const response = await t.call(WARUNG, "GET", "/kyc");
    expect(await response.json()).toEqual({ status: "pending" });
  });

  it("returns 404 for a caller without a borrower membership", async () => {
    expect((await t.call(WARUNG, "GET", "/kyc")).status).toBe(404);
  });
});
