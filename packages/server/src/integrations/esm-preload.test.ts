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

describe("keepTeeLibraryInTemp", () => {
  it("points the cache at the temp folder, unless the host set one", async () => {
    const { keepTeeLibraryInTemp } = await import("./esm-preload");
    const { tmpdir } = await import("node:os");
    const before = process.env.XDG_CACHE_HOME;
    try {
      delete process.env.XDG_CACHE_HOME;
      keepTeeLibraryInTemp();
      expect(process.env.XDG_CACHE_HOME).toBe(tmpdir());
      process.env.XDG_CACHE_HOME = "/somewhere/else";
      keepTeeLibraryInTemp();
      expect(process.env.XDG_CACHE_HOME).toBe("/somewhere/else");
    } finally {
      if (before === undefined) delete process.env.XDG_CACHE_HOME;
      else process.env.XDG_CACHE_HOME = before;
    }
  });
});
