import type { createTestIndexer } from "envio";

export const CHAIN_A = 31337;
export const CHAIN_B = 84532;

export const ZERO = "0x0000000000000000000000000000000000000000";
export const POOL = "0x00000000000000000000000000000000000a0001";
export const GOV = "0x00000000000000000000000000000000000b0001";
export const OFFRAMP = "0x00000000000000000000000000000000000c0001";
export const FEE = "0x00000000000000000000000000000000000c0002";
export const STRANGER = "0x00000000000000000000000000000000000d0001";
export const FACTORY = "0x00000000000000000000000000000000000f0001";

export const bytes32 = (n: number): `0x${string}` =>
  `0x${n.toString(16).padStart(64, "0")}`;

export const REF = bytes32(0x11);
export const LOAN = bytes32(0x21);

// 2023-11-14 22:13:20 UTC, 2023-11-15 05:13 WIB
export const T0 = 1_700_000_000;
export const DAY = 86_400;
export const dayWib = (timestamp: number): number =>
  Math.floor((timestamp + 25_200) / DAY);

export type Indexer = ReturnType<typeof createTestIndexer>;

// biome-ignore lint/suspicious/noExplicitAny: the simulate item type is a large union
export type Item = any;

type Params = Record<string, unknown>;
type Opts = {
  block?: number;
  ts?: number;
  logIndex?: number;
  src?: string;
};

function item(contract: string, event: string, params: Params, o: Opts): Item {
  return {
    contract,
    event,
    params,
    ...(o.src ? { srcAddress: o.src } : {}),
    ...(o.logIndex === undefined ? {} : { logIndex: o.logIndex }),
    block: { number: o.block ?? 1, timestamp: o.ts ?? T0 },
  };
}

export const poolEvent = (
  event: string,
  params: Params = {},
  o: Opts & { pool?: string } = {},
): Item =>
  item("KoperasiPool", event, params, { ...o, src: o.pool ?? o.src ?? POOL });

export const govEvent = (
  event: string,
  params: Params = {},
  o: Opts & { gov?: string } = {},
): Item =>
  item("PoolGovernance", event, params, { ...o, src: o.gov ?? o.src ?? GOV });

export const factoryEvent = (
  event: string,
  params: Params = {},
  o: Opts = {},
): Item => item("KoperasiPoolFactory", event, params, o);

export const tokenEvent = (
  event: string,
  params: Params = {},
  o: Opts = {},
): Item => item("MockIDRX", event, params, o);

export const attestationEvent = (
  event: string,
  params: Params = {},
  o: Opts = {},
): Item => item("AttestationRegistry", event, params, o);

export const poolCreated = (
  o: Opts & { pool?: string; gov?: string; ref?: string } = {},
): Item =>
  factoryEvent(
    "PoolCreated",
    {
      koperasiRef: o.ref ?? REF,
      pool: o.pool ?? POOL,
      governance: o.gov ?? GOV,
    },
    o,
  );

export const transfer = (
  from: string,
  to: string,
  value: bigint,
  o: Opts = {},
): Item => tokenEvent("Transfer", { from, to, value }, o);

export async function run(
  indexer: Indexer,
  items: Item[],
  chainId: number = CHAIN_A,
): Promise<void> {
  await indexer.process({ chains: { [chainId]: { simulate: items } } });
}

export const poolId = (chainId = CHAIN_A, pool = POOL): string =>
  `${chainId}-${pool}`;
export const loanKey = (chainId = CHAIN_A, pool = POOL, loan = LOAN): string =>
  `${chainId}-${pool}-${loan}`;
