import { describe, expect, it } from "vitest";
import { migrationUrl } from "./migration-url";

describe("migrationUrl", () => {
  it("prefers DATABASE_URL_MIGRATE", () => {
    expect(
      migrationUrl({
        DATABASE_URL_MIGRATE: "pg://owner",
        DATABASE_URL: "pg://api",
      }),
    ).toEqual({ url: "pg://owner", fellBack: false });
  });

  it.each([undefined, "", "  "])(
    "falls back to DATABASE_URL when the migrate url is %j",
    (value) => {
      expect(
        migrationUrl({ DATABASE_URL_MIGRATE: value, DATABASE_URL: "pg://api" }),
      ).toEqual({ url: "pg://api", fellBack: true });
    },
  );

  it("is undefined when neither is set", () => {
    expect(migrationUrl({})).toBeUndefined();
  });
});
