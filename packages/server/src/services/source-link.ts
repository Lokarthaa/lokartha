import type { ZkFetchKind } from "@lokartha/shared";
import type { ApiConfig } from "../config";
import { ApiError } from "../errors";
import {
  createZkFetcher,
  diagnoseSourceLink,
  type ProofBinding,
  parseSourceLink,
  type SourceLinkProblem,
  type ZkFetcher,
} from "../integrations/reclaim";

/** How long the attestor may take to fetch and prove one link. */
const PROVE_TIMEOUT_MS = 90_000;

const fetchers = new WeakMap<object, ZkFetcher>();

/** The zkFetch client for the configured credentials; one per config. */
export function zkFetcherOf(config: ApiConfig): ZkFetcher | null {
  const credentials = config.integrations.zkFetch;
  if (!credentials || !config.reclaim) return null;
  let fetcher = fetchers.get(config);
  if (!fetcher) {
    fetcher = createZkFetcher(credentials);
    fetchers.set(config, fetcher);
  }
  return fetcher;
}

/** Whether pasting a link can work at all: credentials, attestors and the origin are set. */
export const linkProofsEnabled = (config: ApiConfig): boolean =>
  zkFetcherOf(config) !== null;

/**
 * Fetches the pasted link through a Reclaim attestor and returns the proof,
 * bound to `binding`. The link must be this source's data on the configured
 * origin; the proof is judged by the normal intake afterwards.
 */
export async function proveSourceLink(
  deps: { config: ApiConfig; zkFetch?: ZkFetcher | null },
  input: { kind: ZkFetchKind; link: string; binding: ProofBinding },
): Promise<unknown> {
  const { config } = deps;
  const zkFetch = deps.zkFetch ?? zkFetcherOf(config);
  if (!zkFetch || !config.reclaim) {
    throw new ApiError(409, "PROOF_PROVIDER_DISABLED");
  }
  const url = parseSourceLink(input.link, config.reclaim.origin, input.kind);
  if (!url) {
    const problem = diagnoseSourceLink(
      input.link,
      config.reclaim.origin,
      input.kind,
    );
    // Hosts only: never the token or the query.
    console.warn(
      `source link refused (${problem}): expected ${config.reclaim.origin}, got ${hostOf(input.link)}`,
    );
    throw refusal(problem);
  }
  try {
    const proof = await Promise.race([
      zkFetch.prove(input.kind, url, input.binding),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), PROVE_TIMEOUT_MS),
      ),
    ]);
    if (proof === undefined || proof === null) throw new Error("no proof");
    return proof;
  } catch (error) {
    // The reason, with any link or token cut out of it.
    const reason = (error instanceof Error ? error.message : String(error))
      .replace(/https?:\/\/\S+/g, "<link>")
      .replace(/[A-Za-z0-9_-]{40,}/g, "<redacted>")
      .slice(0, 300);
    console.warn(
      `source link fetch failed for ${input.kind} (${error instanceof Error ? error.name : "error"}): ${reason}`,
    );
    // The site itself refused the link: its token is old or not valid.
    if (/\b40[13]\b/.test(reason)) {
      throw new ApiError(422, "SOURCE_LINK_EXPIRED");
    }
    throw new ApiError(502, "SOURCE_FETCH_FAILED");
  }
}

/** The origin of a pasted link, for the log; never its path or query. */
function hostOf(raw: string): string {
  try {
    return new URL(raw.trim()).origin;
  } catch {
    return "not a link";
  }
}

/** One literal code per problem, so every code stays greppable. */
function refusal(problem: SourceLinkProblem | null): ApiError {
  switch (problem) {
    case "SOURCE_LINK_ORIGIN":
      return new ApiError(422, "SOURCE_LINK_ORIGIN");
    case "SOURCE_LINK_WRONG_SOURCE":
      return new ApiError(422, "SOURCE_LINK_WRONG_SOURCE");
    case "SOURCE_LINK_PATH":
      return new ApiError(422, "SOURCE_LINK_PATH");
    case "SOURCE_LINK_NO_TOKEN":
      return new ApiError(422, "SOURCE_LINK_NO_TOKEN");
    default:
      return new ApiError(422, "SOURCE_LINK_INVALID");
  }
}
