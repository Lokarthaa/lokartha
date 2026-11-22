import { describe, expect, it } from "vitest";
import { type GeoPoint, haversineMeters } from "./geo";

const MONAS: GeoPoint = { lat: -6.175392, lng: 106.827153 };
const BUNDARAN_HI: GeoPoint = { lat: -6.195015, lng: 106.823011 };

describe("haversineMeters", () => {
  it("measures Monas to Bundaran HI as about 2.2 km", () => {
    // Checked against an independent computation: 2229.5 m with R = 6371008.8.
    expect(haversineMeters(MONAS, BUNDARAN_HI)).toBe(2230);
    expect(Math.abs(haversineMeters(MONAS, BUNDARAN_HI) - 2224)).toBeLessThan(
      50,
    );
  });

  it("is symmetric and zero for the same point", () => {
    expect(haversineMeters(BUNDARAN_HI, MONAS)).toBe(
      haversineMeters(MONAS, BUNDARAN_HI),
    );
    expect(haversineMeters(MONAS, MONAS)).toBe(0);
  });

  it("measures a degree of latitude as 111,195 m", () => {
    expect(haversineMeters({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBe(
      111195,
    );
  });

  it("handles the poles, the date line and antipodes without NaN", () => {
    expect(haversineMeters({ lat: 90, lng: 0 }, { lat: -90, lng: 0 })).toBe(
      20015114,
    );
    expect(haversineMeters({ lat: 0, lng: 0 }, { lat: 0, lng: 180 })).toBe(
      20015114,
    );
    expect(
      haversineMeters({ lat: 0, lng: 179.9999 }, { lat: 0, lng: -179.9999 }),
    ).toBeLessThan(30);
  });
});
