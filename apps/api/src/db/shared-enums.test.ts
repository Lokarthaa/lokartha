import {
  ALL_NOTIFICATION_KINDS,
  CHANGE_KINDS,
  CHANGE_STATUSES,
  COLLECTION_STAGES,
  NOTIFICATION_KINDS,
  POOL_NOTIFICATION_KINDS,
  RECOVERY_STATUSES,
  REPAYMENT_SOURCES,
  REPAYMENT_STATUSES,
  WITHDRAWAL_STATUSES,
} from "@lokartha/shared";
import { describe, expect, it } from "vitest";
import * as schema from "./schema";

/** The shared API schemas hold their own copies of the database's enums: they must not drift. */
describe("the shared API enums", () => {
  it.each([
    ["REPAYMENT_SOURCES", REPAYMENT_SOURCES, schema.REPAYMENT_SOURCES],
    ["REPAYMENT_STATUSES", REPAYMENT_STATUSES, schema.REPAYMENT_STATUSES],
    ["COLLECTION_STAGES", COLLECTION_STAGES, schema.COLLECTION_STAGES],
    ["NOTIFICATION_KINDS", NOTIFICATION_KINDS, schema.NOTIFICATION_KINDS],
    [
      "POOL_NOTIFICATION_KINDS",
      POOL_NOTIFICATION_KINDS,
      schema.POOL_NOTIFICATION_KINDS,
    ],
    [
      "ALL_NOTIFICATION_KINDS",
      ALL_NOTIFICATION_KINDS,
      schema.ALL_NOTIFICATION_KINDS,
    ],
    ["WITHDRAWAL_STATUSES", WITHDRAWAL_STATUSES, schema.WITHDRAWAL_STATUSES],
    ["CHANGE_KINDS", CHANGE_KINDS, schema.CHANGE_KINDS],
    ["CHANGE_STATUSES", CHANGE_STATUSES, schema.CHANGE_STATUSES],
    ["RECOVERY_STATUSES", RECOVERY_STATUSES, schema.RECOVERY_STATUSES],
  ] as const)(
    "%s equals the database's list, in order",
    (_name, shared, db) => {
      expect([...shared]).toEqual([...db]);
    },
  );
});
