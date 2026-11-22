import { decryptJson, encryptJson } from "../crypto";
import { type GeoPoint, GeoPointSchema } from "./geo";

/** A location is personal data: it is kept encrypted and decrypted only to measure a distance. */
export function sealLocation(columnKey: Uint8Array, point: GeoPoint): string {
  return encryptJson(columnKey, { lat: point.lat, lng: point.lng });
}

/** Reverses `sealLocation`; throws on a blob that is not a valid location. */
export function openLocation(columnKey: Uint8Array, blob: string): GeoPoint {
  return GeoPointSchema.parse(decryptJson(columnKey, blob));
}
