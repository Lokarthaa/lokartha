import { describe, expect, it } from "vitest";
import {
  readSession,
  readShareLink,
  SESSION_TTL_MS,
  SHARE_TTL_MS,
  signSession,
  signShareLink,
} from "./session";

const SECRET = "test-session-secret-with-at-least-32-chars";
const NOW = 1_800_000_000_000;

describe("session cookie", () => {
  it("round-trips the persona for the service it was issued for", () => {
    const token = signSession(SECRET, {
      persona: "warung_qris_lancar",
      svc: "bank",
      nowMs: NOW,
    });
    expect(readSession(SECRET, token, "bank", NOW + 1_000)).toBe(
      "warung_qris_lancar",
    );
  });

  it("rejects a token presented to another service", () => {
    const token = signSession(SECRET, {
      persona: "warung_qris_lancar",
      svc: "bank",
      nowMs: NOW,
    });
    expect(readSession(SECRET, token, "qris", NOW)).toBeUndefined();
  });

  it("rejects a token signed with another secret", () => {
    const token = signSession("another-secret-with-at-least-32-chars!", {
      persona: "warung_qris_lancar",
      svc: "bank",
      nowMs: NOW,
    });
    expect(readSession(SECRET, token, "bank", NOW)).toBeUndefined();
  });

  it("expires exactly at the 30 minute lifetime", () => {
    const token = signSession(SECRET, {
      persona: "warung_qris_lancar",
      svc: "bank",
      nowMs: NOW,
    });
    expect(
      readSession(SECRET, token, "bank", NOW + SESSION_TTL_MS - 1),
    ).toBeDefined();
    expect(
      readSession(SECRET, token, "bank", NOW + SESSION_TTL_MS),
    ).toBeUndefined();
  });

  it("rejects non-canonical encodings of a valid signature", () => {
    const token = signSession(SECRET, {
      persona: "warung_qris_lancar",
      svc: "bank",
      nowMs: NOW,
    });
    const [body, signature] = token.split(".") as [string, string];
    // A 32-byte MAC encodes to 43 base64url characters; the last one carries
    // 2 unused low bits, so flipping them decodes to the same bytes.
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = alphabet.indexOf(signature.slice(-1));
    const sibling = alphabet[last ^ 1] as string;
    const variants = [
      `${body}.${signature}=`,
      `${body}.${signature.slice(0, -1)}${sibling}`,
    ];
    expect(readSession(SECRET, token, "bank", NOW)).toBeDefined();
    for (const variant of variants) {
      expect(readSession(SECRET, variant, "bank", NOW)).toBeUndefined();
    }
  });

  it("rejects a payload swapped under an old signature", () => {
    const token = signSession(SECRET, {
      persona: "warung_qris_lancar",
      svc: "bank",
      nowMs: NOW,
    });
    const forged = signSession(SECRET, {
      persona: "warung_tanpa_qris",
      svc: "bank",
      nowMs: NOW,
    });
    const mixed = `${forged.split(".")[0]}.${token.split(".")[1]}`;
    expect(readSession(SECRET, mixed, "bank", NOW)).toBeUndefined();
  });

  it.each(["", "abc", "a.b.c", ".", "!!!.???", "e30.e30"])(
    "rejects malformed token %j",
    (token) => {
      expect(readSession(SECRET, token, "bank", NOW)).toBeUndefined();
    },
  );

  it("rejects a correctly signed token naming an unknown persona", () => {
    const token = signSession(SECRET, {
      persona: "bukan_persona" as never,
      svc: "bank",
      nowMs: NOW,
    });
    expect(readSession(SECRET, token, "bank", NOW)).toBeUndefined();
  });
});

describe("share link token", () => {
  const claims = {
    persona: "warung_qris_lancar",
    svc: "bank",
    nowMs: NOW,
  } as const;

  it("round-trips the persona for the service it was issued for", () => {
    const token = signShareLink(SECRET, claims);
    expect(readShareLink(SECRET, token, "bank", NOW + 1_000)).toBe(
      "warung_qris_lancar",
    );
  });

  it("rejects another service, another secret and a tampered body", () => {
    const token = signShareLink(SECRET, claims);
    expect(readShareLink(SECRET, token, "qris", NOW)).toBeUndefined();
    expect(
      readShareLink(
        "another-secret-with-at-least-32-chars!",
        token,
        "bank",
        NOW,
      ),
    ).toBeUndefined();
    const [, signature] = token.split(".") as [string, string];
    const forged = Buffer.from(
      JSON.stringify({
        persona: "warung_tanpa_qris",
        svc: "bank",
        exp: NOW + 1e9,
      }),
    ).toString("base64url");
    expect(
      readShareLink(SECRET, `${forged}.${signature}`, "bank", NOW),
    ).toBeUndefined();
  });

  it("expires exactly after 15 minutes", () => {
    const token = signShareLink(SECRET, claims);
    expect(
      readShareLink(SECRET, token, "bank", NOW + SHARE_TTL_MS - 1),
    ).toBeDefined();
    expect(
      readShareLink(SECRET, token, "bank", NOW + SHARE_TTL_MS),
    ).toBeUndefined();
  });

  it("is never accepted as a session cookie, and a cookie is never accepted as a link", () => {
    const link = signShareLink(SECRET, claims);
    expect(readSession(SECRET, link, "bank", NOW)).toBeUndefined();
    const cookie = signSession(SECRET, claims);
    expect(readShareLink(SECRET, cookie, "bank", NOW)).toBeUndefined();
  });
});
