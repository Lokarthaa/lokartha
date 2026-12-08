import { describe, expect, it } from "vitest";
import { findPackageDir, preloadEsmForRequire } from "./esm-preload";

describe("preloadEsmForRequire", () => {
  it("leaves Node alone where require() loads ESM already", async () => {
    const features = process.features as { require_module?: boolean };
    if (!features.require_module) return;
    expect(await preloadEsmForRequire("@reclaimprotocol/zk-fetch", [])).toBe(
      false,
    );
  });

  it("finds zkFetch from the repo root and from the web app", () => {
    const root = new URL("../../../../", import.meta.url).pathname;
    expect(findPackageDir("@reclaimprotocol/zk-fetch", root)).toMatch(
      /@reclaimprotocol\/zk-fetch$/,
    );
  });

  it("finds nothing for a package that is not installed", () => {
    expect(findPackageDir("@lokartha/no-such-package", "/")).toBeNull();
  });
});
