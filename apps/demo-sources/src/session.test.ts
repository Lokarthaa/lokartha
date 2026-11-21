import { describe, expect, it } from "vitest";
import { readSession, SESSION_TTL_MS, signSession } from "./session";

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
