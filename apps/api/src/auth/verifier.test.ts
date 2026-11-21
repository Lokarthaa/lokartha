import { SignJWT } from "jose";
import { describe, expect, it } from "vitest";
import {
  generateOtherKey,
  signRawToken,
  signTestToken,
  TEST_APP_ID,
  testVerificationKeyPem,
} from "../test/auth";
import { PrivyAuthVerifier } from "./verifier";

const verifier = new PrivyAuthVerifier(TEST_APP_ID, testVerificationKeyPem);
const DID = "did:privy:abc123";
const now = (): number => Math.floor(Date.now() / 1000);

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
    for (const sub of ["user-1", "did:other:abc"]) {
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

  it("fails ready() and verifies nothing when the key is not a valid PEM", async () => {
    const broken = new PrivyAuthVerifier(TEST_APP_ID, "not a key");
    await expect(broken.ready()).rejects.toThrow();
    expect(await broken.verify(await signTestToken(DID))).toBeNull();
  });
});
