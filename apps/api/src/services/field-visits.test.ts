import { describe, expect, it } from "vitest";
import { flagsFor } from "./field-visits";

describe("flagsFor", () => {
  it("flags a distance over 500 m, not 500 m itself", () => {
    expect(flagsFor(500, undefined)).toEqual([]);
    expect(flagsFor(501, undefined)).toEqual(["FAR_FROM_BUSINESS"]);
  });

  it("flags a missing business location instead of a distance", () => {
    expect(flagsFor(null, undefined)).toEqual(["NO_BUSINESS_LOCATION"]);
  });

  it("flags an accuracy over 100 m, not 100 m itself, and says nothing without one", () => {
    expect(flagsFor(0, 100)).toEqual([]);
    expect(flagsFor(0, 100.5)).toEqual(["LOW_GPS_ACCURACY"]);
    expect(flagsFor(null, 500)).toEqual([
      "NO_BUSINESS_LOCATION",
      "LOW_GPS_ACCURACY",
    ]);
  });
});
