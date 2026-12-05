import { timingSafeEqual } from "node:crypto";
import { type ZkFetchKind, zkFetchSpec } from "@lokartha/shared";
import { RECLAIM_SOURCE_PATHS } from "../config";

export function sameToken(
  expected: string,
  given: string | undefined,
): boolean {
  if (!given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  return a.length === b.length && timingSafeEqual(a, b);
}

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const MAX_LINK_LENGTH = 2048;

/**
 * The link a borrower pasted, or null when it is not a link to the data of
 * this source on the configured origin: https, no credentials or fragment, the
 * exact data path, and the one-time token the source put on it.
 */
export function parseSourceLink(
  raw: string,
  origin: string,
  kind: ZkFetchKind,
): URL | null {
  if (raw.length > MAX_LINK_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  const plain =
    url.protocol === "https:" &&
    url.origin === origin &&
    url.pathname === RECLAIM_SOURCE_PATHS[kind] &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    (url.searchParams.get("t") ?? "") !== "";
  return plain ? url : null;
}

/** What binds a proof to one application and applicant. */
export interface ProofBinding {
  applicationRef: string;
  applicantRef: string;
}

/** Proves the response of a link by fetching it through a Reclaim attestor. */
export interface ZkFetcher {
  prove(kind: ZkFetchKind, url: URL, binding: ProofBinding): Promise<unknown>;
}

interface ZkFetchClient {
  zkFetch(
    url: string,
    options: {
      method: string;
      context: { contextAddress: string; contextMessage: string };
    },
    secretOptions: ReturnType<typeof zkFetchSpec>,
  ): Promise<unknown>;
}

/**
 * The zkFetch client of this app. The package is loaded on first use: it
 * brings a native attestation library the rest of the server never needs.
 */
export function createZkFetcher(credentials: {
  appId: string;
  appSecret: string;
}): ZkFetcher {
  let client: Promise<ZkFetchClient> | null = null;
  return {
    async prove(kind, url, binding) {
      client ??= import("@reclaimprotocol/zk-fetch").then(
        ({ ReclaimClient }) =>
          new ReclaimClient(
            credentials.appId,
            credentials.appSecret,
          ) as unknown as ZkFetchClient,
      );
      return (await client).zkFetch(
        url.toString(),
        {
          method: "GET",
          context: {
            contextAddress: ZERO_ADDRESS,
            contextMessage: JSON.stringify(binding),
          },
        },
        zkFetchSpec(kind),
      );
    },
  };
}
