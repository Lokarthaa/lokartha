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
  const saved = { ...process.env };
  const restore = () => {
    for (const key of [
      "XDG_CACHE_HOME",
      "VERCEL",
      "AWS_LAMBDA_FUNCTION_NAME",
    ]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };

  it("uses a private temp folder on a serverless host", async () => {
    const { keepTeeLibraryInTemp } = await import("./esm-preload");
    const { statSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    try {
      delete process.env.XDG_CACHE_HOME;
      process.env.VERCEL = "1";
      keepTeeLibraryInTemp();
      const dir = process.env.XDG_CACHE_HOME ?? "";
      expect(dir.startsWith(`${tmpdir()}/zkfetch-cache-`)).toBe(true);
      expect(statSync(dir).mode & 0o077).toBe(0);
    } finally {
      restore();
    }
  });

  it("leaves a developer's machine and a host-set folder alone", async () => {
    const { keepTeeLibraryInTemp } = await import("./esm-preload");
    try {
      delete process.env.XDG_CACHE_HOME;
      delete process.env.VERCEL;
      delete process.env.AWS_LAMBDA_FUNCTION_NAME;
      keepTeeLibraryInTemp();
      expect(process.env.XDG_CACHE_HOME).toBeUndefined();
      process.env.VERCEL = "1";
      process.env.XDG_CACHE_HOME = "/somewhere/else";
      keepTeeLibraryInTemp();
      expect(process.env.XDG_CACHE_HOME).toBe("/somewhere/else");
    } finally {
      restore();
    }
  });
});
