import { createLocalJWKSet, exportJWK, importSPKI, SignJWT } from "jose";
import { describe, expect, it, vi } from "vitest";
import { fixedClock } from "../clock";
import { logger } from "../logger";
import {
  generateOtherKey,
  signRawToken,
  signTestToken,
  TEST_APP_ID,
  TEST_NOW_MS,
  TEST_NOW_S,
  testVerificationKeyPem,
} from "../test/auth";
import { PrivyAuthVerifier } from "./verifier";

const verifier = new PrivyAuthVerifier(
  TEST_APP_ID,
  testVerificationKeyPem,
  fixedClock(TEST_NOW_MS),
);
const DID = "did:privy:abc123";
const now = (): number => TEST_NOW_S;

describe("PrivyAuthVerifier", () => {
  it("returns the DID of a valid token", async () => {
    expect(await verifier.verify(await signTestToken(DID))).toEqual({
      privyDid: DID,
    });
  });

  it("rejects a wrong audience", async () => {
    const token = await signTestToken(DID, { aud: "another-app" });
    expect(await verifier.verify(token)).toBeNull();
  });

  it("rejects an expired token with no clock tolerance", async () => {
    const token = await signTestToken(DID, { exp: now() - 1 });
    expect(await verifier.verify(token)).toBeNull();
  });

  it("judges expiry by the injected clock, not the wall clock", async () => {
    const token = await signTestToken(DID, { exp: now() + 60 });
    const later = new PrivyAuthVerifier(
      TEST_APP_ID,
      testVerificationKeyPem,
      fixedClock(TEST_NOW_MS + 61_000),
    );
    expect(await verifier.verify(token)).not.toBeNull();
    expect(await later.verify(token)).toBeNull();
  });

  it("rejects a token signed by another key", async () => {
    const token = await signTestToken(DID, { key: await generateOtherKey() });
    expect(await verifier.verify(token)).toBeNull();
  });

  it("rejects a wrong issuer", async () => {
    const token = await signRawToken((jwt) =>
      jwt
        .setIssuer("evil.example")
        .setAudience(TEST_APP_ID)
        .setSubject(DID)
        .setExpirationTime(now() + 60),
    );
    expect(await verifier.verify(token)).toBeNull();
  });

  it("rejects a subject that is not a Privy DID", async () => {
    for (const sub of ["user-1", "did:other:abc", "did:privy:"]) {
      const token = await signTestToken(sub);
      expect(await verifier.verify(token)).toBeNull();
    }
  });

  it("rejects a token without a subject or an expiry", async () => {
    const noSubject = await signRawToken((jwt) =>
      jwt
        .setIssuer("privy.io")
        .setAudience(TEST_APP_ID)
        .setExpirationTime(now() + 60),
    );
    const noExpiry = await signRawToken((jwt) =>
      jwt.setIssuer("privy.io").setAudience(TEST_APP_ID).setSubject(DID),
    );
    expect(await verifier.verify(noSubject)).toBeNull();
    expect(await verifier.verify(noExpiry)).toBeNull();
  });

  it("rejects an HS256 token and garbage", async () => {
    const hmac = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer("privy.io")
      .setAudience(TEST_APP_ID)
      .setSubject(DID)
      .setExpirationTime(now() + 60)
      .sign(new TextEncoder().encode(testVerificationKeyPem));
    expect(await verifier.verify(hmac)).toBeNull();
    expect(await verifier.verify("not-a-jwt")).toBeNull();
    expect(await verifier.verify("")).toBeNull();
  });

  it("stays silent about routine token failures", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    try {
      const unsigned = [
        Buffer.from('{"alg":"none"}').toString("base64url"),
        Buffer.from(
          JSON.stringify({
            iss: "privy.io",
            aud: TEST_APP_ID,
            sub: DID,
            exp: now() + 60,
          }),
        ).toString("base64url"),
        "",
      ].join(".");
      const expired = await signTestToken(DID, { exp: now() - 1 });
      for (const token of [unsigned, expired, "garbage"]) {
        expect(await verifier.verify(token)).toBeNull();
      }
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });

  it("fails ready() and verifies nothing when the key is not a valid PEM", async () => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    try {
      const broken = new PrivyAuthVerifier(
        TEST_APP_ID,
        "not a key",
        fixedClock(TEST_NOW_MS),
      );
      await expect(broken.ready()).rejects.toThrow();
      expect(await broken.verify(await signTestToken(DID))).toBeNull();
      expect(info).toHaveBeenCalledWith("auth_verify_error", {
        name: expect.any(String),
      });
    } finally {
      info.mockRestore();
    }
  });
});

describe("PrivyAuthVerifier with a key set", () => {
  it("verifies against a JWKS, like Privy's published one", async () => {
    const jwk = await exportJWK(
      await importSPKI(testVerificationKeyPem, "ES256"),
    );
    const jwks = new PrivyAuthVerifier(
      TEST_APP_ID,
      createLocalJWKSet({ keys: [{ ...jwk, alg: "ES256" }] }),
      fixedClock(TEST_NOW_MS),
    );
    expect(await jwks.verify(await signTestToken(DID))).toEqual({
      privyDid: DID,
    });
    expect(
      await jwks.verify(await signTestToken(DID, { aud: "another-app" })),
    ).toBeNull();
  });
});
