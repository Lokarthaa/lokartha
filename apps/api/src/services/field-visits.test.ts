import { describe, expect, it } from "vitest";
import { flagsFor } from "./field-visits";

describe("flagsFor", () => {
  it("flags a distance over 500 m, not 500 m itself", () => {
    expect(flagsFor(500, 10, false)).toEqual([]);
    expect(flagsFor(501, 10, false)).toEqual(["FAR_FROM_BUSINESS"]);
  });

  it("flags a missing business location instead of a distance", () => {
    expect(flagsFor(null, 10, false)).toEqual(["NO_BUSINESS_LOCATION"]);
  });

  it("flags an accuracy over 100 m, not 100 m itself", () => {
    expect(flagsFor(0, 100, false)).toEqual([]);
    expect(flagsFor(0, 100.5, false)).toEqual(["LOW_GPS_ACCURACY"]);
    expect(flagsFor(null, 500, false)).toEqual([
      "NO_BUSINESS_LOCATION",
      "LOW_GPS_ACCURACY",
    ]);
  });

  it("flags a reused photo last", () => {
    expect(flagsFor(0, 10, true)).toEqual(["DUPLICATE_PHOTO"]);
    expect(flagsFor(null, 500, true)).toEqual([
      "NO_BUSINESS_LOCATION",
      "LOW_GPS_ACCURACY",
      "DUPLICATE_PHOTO",
    ]);
  });
});
