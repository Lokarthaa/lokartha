import { desc, eq, sql } from "drizzle-orm";
import type { ApplicationRow } from "../auth/guards";
import type { Db } from "../db/client";
import { applications, borrowers, fieldVisits } from "../db/schema";
import { ApiError } from "../errors";
import { audit } from "./audit";
import { openLocation, sealLocation } from "./business-location";
import { type GeoPoint, haversineMeters } from "./geo";

/** A visit farther than this from the business is flagged. */
export const FAR_FROM_BUSINESS_M = 500;
/** A GPS fix less precise than this is flagged. */
export const LOW_GPS_ACCURACY_M = 100;
/** How old a photo may be, and how far ahead of the server clock it may claim to be. */
export const PHOTO_MAX_AGE_S = 600;
export const PHOTO_MAX_AHEAD_S = 60;

export type FieldVisitFlag =
  | "FAR_FROM_BUSINESS"
  | "NO_BUSINESS_LOCATION"
  | "LOW_GPS_ACCURACY"
  | "DUPLICATE_PHOTO";

export interface VisitPhoto {
  source: "camera" | "gallery";
  capturedAt: string;
  sha256: string;
}

export interface VisitInput {
  form: Record<string, { rating: number; note: string }>;
  photo: VisitPhoto;
  location: GeoPoint;
  /** The device's own estimate of the fix, in metres. */
  accuracyM: number;
}

export interface RecordedVisit {
  id: string;
  distanceM: number | null;
  flags: FieldVisitFlag[];
}

export interface VisitView {
  id: string;
  form: unknown;
  flags: string[];
  distanceM: number | null;
  capturedAt: string;
  createdAt: string;
}

/** The flags of the application's latest visit (none without a visit), for whoever signs a decision. */
export async function latestVisitFlags(
  db: Db,
  applicationId: string,
): Promise<string[]> {
  const [visit] = await db
    .select({ flags: fieldVisits.flags })
    .from(fieldVisits)
    .where(eq(fieldVisits.applicationId, applicationId))
    .orderBy(desc(fieldVisits.createdAt), desc(fieldVisits.id))
    .limit(1);
  return visit?.flags ?? [];
}

/** 422 `PHOTO_NOT_CAMERA` unless the photo came from the camera just now. */
function requireFreshCameraPhoto(photo: VisitPhoto, now: Date): void {
  const ageS = (now.getTime() - Date.parse(photo.capturedAt)) / 1000;
  if (
    photo.source !== "camera" ||
    ageS > PHOTO_MAX_AGE_S ||
    ageS < -PHOTO_MAX_AHEAD_S
  ) {
    throw new ApiError(422, "PHOTO_NOT_CAMERA");
  }
}

export function flagsFor(
  distanceM: number | null,
  accuracyM: number,
  duplicatePhoto: boolean,
): FieldVisitFlag[] {
  const flags: FieldVisitFlag[] = [];
  if (distanceM === null) flags.push("NO_BUSINESS_LOCATION");
  else if (distanceM > FAR_FROM_BUSINESS_M) flags.push("FAR_FROM_BUSINESS");
  if (accuracyM > LOW_GPS_ACCURACY_M) flags.push("LOW_GPS_ACCURACY");
  if (duplicatePhoto) flags.push("DUPLICATE_PHOTO");
  return flags;
}

/**
 * Records a field visit of `application`, which must be under review. The
 * photo must be a fresh camera shot (422 `PHOTO_NOT_CAMERA`); 409
 * `INVALID_STATUS` otherwise. The visit's location is stored encrypted and is
 * only measured against the business, never returned or audited.
 */
export async function recordFieldVisit(
  db: Db,
  columnKey: Uint8Array,
  now: Date,
  application: ApplicationRow,
  officerUserId: string,
  input: VisitInput,
): Promise<RecordedVisit> {
  requireFreshCameraPhoto(input.photo, now);
  return db.transaction(async (tx) => {
    const [current] = await tx
      .select({ status: applications.status })
      .from(applications)
      .where(eq(applications.id, application.id));
    if (current?.status !== "under_review") {
      throw new ApiError(409, "INVALID_STATUS");
    }
    const [borrower] = await tx
      .select({ location: borrowers.businessLocationEnc })
      .from(borrowers)
      .where(eq(borrowers.id, application.borrowerId));
    const distanceM = borrower?.location
      ? haversineMeters(
          input.location,
          openLocation(columnKey, borrower.location),
        )
      : null;
    // One visit at a time per photo hash, so two visits that race with the same
    // photo cannot both miss each other. The hash is supplied by the client:
    // this only catches a photo reused as it was sent, and proves nothing about
    // the photo itself.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`photo:${input.photo.sha256}`}, 0))`,
    );
    // Any earlier visit, of any application, that used the same photo.
    const [reused] = await tx
      .select({ id: fieldVisits.id })
      .from(fieldVisits)
      .where(sql`${fieldVisits.photoMeta} ->> 'sha256' = ${input.photo.sha256}`)
      .limit(1);
    const flags = flagsFor(distanceM, input.accuracyM, reused !== undefined);

    const [row] = await tx
      .insert(fieldVisits)
      .values({
        applicationId: application.id,
        officerUserId,
        form: input.form,
        photoMeta: {
          source: input.photo.source,
          capturedAt: input.photo.capturedAt,
          sha256: input.photo.sha256,
        },
        locationEnc: sealLocation(columnKey, input.location),
        distanceM,
        flags,
        capturedAt: new Date(input.photo.capturedAt),
      })
      .returning({ id: fieldVisits.id });
    if (!row) throw new Error("field visit insert returned no row");
    // Ids and flags only: where the officer stood is not audit material.
    await audit(tx, {
      actorUserId: officerUserId,
      action: "field_visit.recorded",
      objectType: "field_visit",
      objectId: row.id,
      meta: { applicationId: application.id, flags },
    });
    return { id: row.id, distanceM, flags };
  });
}

/** The visits of an application, newest first, without any coordinates. */
export async function listFieldVisits(
  db: Db,
  applicationId: string,
): Promise<VisitView[]> {
  const rows = await db
    .select({
      id: fieldVisits.id,
      form: fieldVisits.form,
      flags: fieldVisits.flags,
      distanceM: fieldVisits.distanceM,
      capturedAt: fieldVisits.capturedAt,
      createdAt: fieldVisits.createdAt,
    })
    .from(fieldVisits)
    .where(eq(fieldVisits.applicationId, applicationId))
    .orderBy(desc(fieldVisits.createdAt));
  return rows.map((row) => ({
    ...row,
    capturedAt: row.capturedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  }));
}
