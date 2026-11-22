import { describe, expect, it } from "vitest";
import { newRef } from "./refs";

describe("newRef", () => {
  it("is 22 characters matching the ref pattern", () => {
    const ref = newRef();
    expect(ref).toHaveLength(22);
    expect(ref).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
  });

  it("does not repeat", () => {
    const refs = new Set(Array.from({ length: 200 }, () => newRef()));
    expect(refs.size).toBe(200);
  });
});
