import type { ZkFetchKind } from "@lokartha/shared";
import type { ApiConfig } from "../config";
import { ApiError } from "../errors";
import {
  createZkFetcher,
  type ProofBinding,
  parseSourceLink,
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
  if (!url) throw new ApiError(422, "SOURCE_LINK_INVALID");
  try {
    const proof = await Promise.race([
      zkFetch.prove(input.kind, url, input.binding),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), PROVE_TIMEOUT_MS),
      ),
    ]);
    if (proof === undefined || proof === null) throw new Error("no proof");
    return proof;
  } catch {
    throw new ApiError(502, "SOURCE_FETCH_FAILED");
  }
}
