import { mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { createRequire, Module, register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** The ESM-only packages zkFetch's CommonJS build loads with `require()`. */
export const ZK_FETCH_ESM_DEPS = [
  "@reclaimprotocol/tls",
  "@reclaimprotocol/tls/webcrypto",
  "@reclaimprotocol/attestor-core",
] as const;

// A plain `import()` of a computed URL, out of the bundler's sight: it must
// run in Node as written. The body is fixed; only a file URL goes in.
const importUrl = new Function("url", "return import(url)") as (
  url: string,
) => Promise<Record<string, unknown>>;

/**
 * Where `pkg` really lives. Next copies an external package it cannot reach
 * from the app into `.next/node_modules/<scope>/<name>-<hash>`, so that is
 * looked at too, next to plain resolution from the app and the API package.
 */
export function findPackageDir(pkg: string, base: string): string | null {
  const [scope, name] = pkg.startsWith("@")
    ? (pkg.split("/") as [string, string])
    : ["", pkg];
  const roots = [base, join(base, "apps/web"), join(base, "packages/server")];
  for (const root of roots) {
    try {
      const manifest = createRequire(join(root, "noop.js")).resolve(
        `${pkg}/package.json`,
      );
      return realpathSync(join(manifest, ".."));
    } catch {
      // Not reachable from here, or the package hides its manifest.
    }
    for (const next of [".next/node_modules", ".next/dev/node_modules"]) {
      const dir = join(root, next, scope);
      try {
        const hit = readdirSync(dir).find((entry) =>
          new RegExp(`^${name}-[0-9a-f]{8,}$`).test(entry),
        );
        if (hit) return realpathSync(join(dir, hit));
      } catch {
        // No such folder.
      }
    }
  }
  return null;
}

/**
 * A module loader hook that does what newer Node does by itself: a `.js` file
 * in a package not marked `"type": "module"` is loaded as ESM when its source
 * has `import`/`export` statements (esprima-next ships its ESM build so).
 * Vercel's functions run without that detection, so attestor-core's import
 * of it fails without this.
 */
const DETECT_ESM = `
import { readFile } from "node:fs/promises";
const ESM = /^\\s*(import\\s*[{*\\w"']|export\\s)/m;
export async function load(url, context, nextLoad) {
  const result = await nextLoad(url, context);
  if (result.format !== "commonjs" || !url.startsWith("file:")) return result;
  const source = result.source ?? (await readFile(new URL(url)));
  if (!ESM.test(String(source))) return result;
  return { format: "module", source, shortCircuit: true };
}
`;

let detecting = false;
/** Turns the detection on once, where Node does not detect ESM by itself. */
export function detectEsmSyntax(): void {
  if (detecting) return;
  detecting = true;
  register(`data:text/javascript,${encodeURIComponent(DETECT_ESM)}`);
}

/**
 * Lets a CommonJS package `require()` ESM-only packages where Node refuses to
 * (Vercel's functions answer ERR_REQUIRE_ESM). Each module is imported the
 * ESM way first and its namespace put in the require cache under the path
 * `require()` resolves it to, so the later `require()` takes it from there:
 * the same object Node returns where it loads ESM from `require()` itself.
 * Does nothing in that case, or when the package cannot be found.
 */
export async function preloadEsmForRequire(
  pkg: string,
  deps: readonly string[],
  options: { force?: boolean; base?: string } = {},
): Promise<boolean> {
  const features = process.features as { require_module?: boolean };
  if (features.require_module && !options.force) return false;
  // Where require() cannot load ESM, ESM detection is off as well.
  detectEsmSyntax();
  const dir = findPackageDir(pkg, options.base ?? process.cwd());
  if (dir === null) return false;
  const pkgRequire = createRequire(join(dir, "package.json"));
  for (const dep of deps) {
    const file = pkgRequire.resolve(dep);
    if (pkgRequire.cache[file]) continue;
    const entry = new Module(file);
    entry.filename = file;
    entry.exports = await importUrl(pathToFileURL(file).href);
    entry.loaded = true;
    pkgRequire.cache[file] = entry;
  }
  return true;
}

/**
 * zkFetch keeps its native attestation library (about 40 MB) in its own
 * package folder, else in the user's cache folder. A serverless function can
 * write to neither, so there, and only there, the cache goes to a private
 * folder (mode 0700) in the temp folder: the library is downloaded once per
 * running instance and reused after. zkFetch itself checks the file's sha256
 * before it loads it. A cache folder set by the host is left as it is.
 */
export function keepTeeLibraryInTemp(): void {
  if (process.env.XDG_CACHE_HOME) return;
  if (!process.env.VERCEL && !process.env.AWS_LAMBDA_FUNCTION_NAME) return;
  process.env.XDG_CACHE_HOME = mkdtempSync(join(tmpdir(), "zkfetch-cache-"));
}
