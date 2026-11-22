import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLog, users } from "../db/schema";
import {
  ADMIN_DID,
  seedBorrowerMember,
  seedKoperasi,
  type TestApp,
  testApp,
} from "../test/app";
import { generateOtherKey, signTestToken, TEST_NOW_S } from "../test/auth";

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

const DID = "did:privy:warung-1";

async function getMe(headers: Record<string, string>): Promise<Response> {
  return t.app.request("/me", { headers });
}

describe("authentication", () => {
  it("answers 401 UNAUTHENTICATED without a token", async () => {
    const response = await t.call(null, "GET", "/me");
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "UNAUTHENTICATED" });
  });

  it("answers 401 for a wrong audience, an expired token or another key", async () => {
    const bad = [
      await signTestToken(DID, { aud: "someone-else" }),
      await signTestToken(DID, { exp: TEST_NOW_S - 5 }),
      await signTestToken(DID, { key: await generateOtherKey() }),
    ];
    for (const token of bad) {
      const response = await getMe({ Authorization: `Bearer ${token}` });
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: "UNAUTHENTICATED" });
    }
    expect(await t.db.select().from(users)).toHaveLength(0);
  });

  it("rejects a malformed Authorization header", async () => {
    const token = await signTestToken(DID);
    for (const header of [token, `Basic ${token}`, "Bearer", "Bearer a b"]) {
      expect((await getMe({ Authorization: header })).status).toBe(401);
    }
  });

  it("protects every route but /health, including unknown ones", async () => {
    expect((await t.app.request("/health")).status).toBe(200);
    expect((await t.app.request("/nope")).status).toBe(401);
    expect((await t.call(DID, "GET", "/nope")).status).toBe(404);
  });
});

describe("GET /me", () => {
  it("creates the user once and returns the same id on every call", async () => {
    const first = await t.call(DID, "GET", "/me");
    expect(first.status).toBe(200);
    const a = (await first.json()) as { id: string; isAdmin: boolean };
    const b = (await (await t.call(DID, "GET", "/me")).json()) as {
      id: string;
    };

    expect(b.id).toBe(a.id);
    expect(a.isAdmin).toBe(false);
    const rows = await t.db.select().from(users);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.privyDid).toBe(DID);
  });

  it("creates one user when the first requests arrive together", async () => {
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => t.call(DID, "GET", "/me")),
    );
    expect(responses.map((r) => r.status)).toEqual(Array(8).fill(200));
    const ids = await Promise.all(
      responses.map(async (r) => ((await r.json()) as { id: string }).id),
    );
    expect(new Set(ids).size).toBe(1);
    expect(await t.db.select().from(users)).toHaveLength(1);
  });

  it("creates distinct users for distinct DIDs", async () => {
    const a = await t.userId("did:privy:a");
    const b = await t.userId("did:privy:b");
    expect(a).not.toBe(b);
  });

  it("marks admins from the configured DIDs and mirrors the flag", async () => {
    const response = await t.call(ADMIN_DID, "GET", "/me");
    expect(((await response.json()) as { isAdmin: boolean }).isAdmin).toBe(
      true,
    );
    const [row] = await t.db.select().from(users);
    expect(row?.isAdmin).toBe(true);
  });

  it("derives admin from the config, not from the stored column", async () => {
    await t.userId(DID);
    await t.db.update(users).set({ isAdmin: true });
    const response = await t.call(DID, "GET", "/me");
    expect(((await response.json()) as { isAdmin: boolean }).isAdmin).toBe(
      false,
    );
  });

  describe("user.admin_changed audit", () => {
    const changes = () =>
      t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.action, "user.admin_changed"));

    it("is written once for a new admin and not on later logins", async () => {
      const id = await t.userId(ADMIN_DID);
      await t.call(ADMIN_DID, "GET", "/me");
      const rows = await changes();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        actorUserId: null,
        objectType: "user",
        objectId: id,
        meta: { userId: id, isAdmin: true },
      });
    });

    it("is written once when the first requests of an admin arrive together", async () => {
      await Promise.all(
        Array.from({ length: 6 }, () => t.call(ADMIN_DID, "GET", "/me")),
      );
      expect(await changes()).toHaveLength(1);
    });

    it("is written when the mirror is corrected, and not for a plain user", async () => {
      const id = await t.userId(DID);
      expect(await changes()).toHaveLength(0);
      await t.db.update(users).set({ isAdmin: true });
      await t.call(DID, "GET", "/me");
      const rows = await changes();
      expect(rows).toHaveLength(1);
      expect(rows[0]?.meta).toEqual({ userId: id, isAdmin: false });
      await t.call(DID, "GET", "/me");
      expect(await changes()).toHaveLength(1);
    });

    it("holds no privy DID", async () => {
      await t.call(ADMIN_DID, "GET", "/me");
      expect(JSON.stringify(await changes())).not.toContain(ADMIN_DID);
    });
  });

  it("exposes the borrower applicantRef to its owner only", async () => {
    const { koperasiId, managerDid } = await seedKoperasi(t, "ref");
    await seedBorrowerMember(t, koperasiId, managerDid, DID);
    const response = await t.call(DID, "GET", "/me");
    const body = (await response.json()) as {
      memberships: Array<{ koperasiId: string; applicantRef: string | null }>;
    };
    const membership = body.memberships.find(
      (row) => row.koperasiId === koperasiId,
    );
    expect(membership?.applicantRef).toMatch(/^[A-Za-z0-9_-]{8,64}$/);

    const manager = (await (await t.call(managerDid, "GET", "/me")).json()) as {
      memberships: Array<{ koperasiId: string; applicantRef: string | null }>;
    };
    expect(
      manager.memberships.find((row) => row.koperasiId === koperasiId)
        ?.applicantRef,
    ).toBeNull();
  });

  it("returns the bound wallet address, or null before one is bound", async () => {
    const first = (await (await t.call(DID, "GET", "/me")).json()) as {
      id: string;
      walletAddress: string | null;
    };
    expect(first.walletAddress).toBeNull();
    const address = "0x00000000000000000000000000000000000000aA";
    await t.db
      .update(users)
      .set({ walletAddress: address, walletBoundAt: new Date() })
      .where(eq(users.id, first.id));
    const second = (await (await t.call(DID, "GET", "/me")).json()) as {
      walletAddress: string | null;
    };
    expect(second.walletAddress).toBe(address);
  });

  it("sets security headers on authenticated responses", async () => {
    const response = await t.call(DID, "GET", "/me");
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});
