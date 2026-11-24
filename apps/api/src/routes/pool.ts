import {
  fromUnits,
  koperasiPoolAbi,
  koperasiPoolFactoryAbi,
  PoolRead,
  poolGovernanceAbi,
  UNITS_PER_RUPIAH,
} from "@lokartha/shared";
import { Hono } from "hono";
import { getAddress, type PublicClient, zeroHash } from "viem";
import type { AppEnv } from "../auth/context";
import { requireKoperasiRole, STAFF_ROLES } from "../auth/guards";
import type { ApiConfig } from "../config";
import { limitBody } from "../http";
import { poolOf } from "../services/pool-gate";
import { pendingOnChain } from "../services/pool-recovery";

const isoOfSeconds = (seconds: bigint): string =>
  new Date(Number(seconds) * 1000).toISOString();

/**
 * A koperasi's pool as the chain holds it, for its staff (anyone else gets a
 * 404; 409 `POOL_NOT_READY` while it has no pool): the pause flags, the
 * parameters in Rupiah, the off-ramp, the cash and principal counters, when
 * the last recovery ran and the recovery the governance holds. Nothing is
 * stored: every figure is read when it is asked for.
 */
export function poolRoutes(deps: {
  config: Pick<ApiConfig, "chain">;
  client: PublicClient;
}): Hono<AppEnv> {
  const { config, client } = deps;
  const factory = getAddress(config.chain.deployments.factory);

  return new Hono<AppEnv>().get(
    "/koperasi/:id/pool",
    limitBody(),
    async (c) => {
      const membership = await requireKoperasiRole(
        c,
        c.req.param("id"),
        STAFF_ROLES,
      );
      const { pool, governance } = await poolOf(
        c.var.db,
        membership.koperasiId,
      );
      // One block for every figure, so they describe the same moment (never a cached block number).
      const blockNumber = await client.getBlockNumber({ cacheTime: 0 });
      const fromPool = {
        address: pool,
        abi: koperasiPoolAbi,
        blockNumber,
      } as const;
      const fromGovernance = {
        address: governance,
        abi: poolGovernanceAbi,
        blockNumber,
      } as const;
      const [
        paused,
        globalPaused,
        idleCash,
        pendingWithdrawals,
        outstanding,
        params,
        offRamp,
        recoveredAt,
        recovery,
      ] = await Promise.all([
        client.readContract({ ...fromPool, functionName: "paused" }),
        client.readContract({
          address: factory,
          abi: koperasiPoolFactoryAbi,
          functionName: "globalPaused",
          blockNumber,
        }),
        client.readContract({ ...fromPool, functionName: "idleCash" }),
        client.readContract({
          ...fromPool,
          functionName: "pendingWithdrawals",
        }),
        client.readContract({
          ...fromPool,
          functionName: "outstandingPrincipal",
        }),
        client.readContract({ ...fromGovernance, functionName: "getParams" }),
        client.readContract({ ...fromGovernance, functionName: "offRamp" }),
        client.readContract({ ...fromGovernance, functionName: "recoveredAt" }),
        pendingOnChain(client, governance, blockNumber),
      ]);
      return c.json(
        PoolRead.parse({
          poolAddress: pool,
          paused,
          globalPaused,
          params: {
            aprBps: [...params.aprBps],
            maxLoanBps: params.maxLoanBps,
            singleApprovalLimit: fromUnits(params.singleApprovalLimit),
            maxOverrideBps: params.maxOverrideBps,
            withdrawDelaySeconds: params.withdrawDelay,
            serviceFeeBps: params.serviceFeeBps,
          },
          offRamp,
          idleCash: Number(idleCash / UNITS_PER_RUPIAH),
          idleCashUnits: idleCash.toString(),
          pendingWithdrawals: fromUnits(pendingWithdrawals),
          outstandingPrincipal: Number(outstanding / UNITS_PER_RUPIAH),
          outstandingPrincipalUnits: outstanding.toString(),
          recoveredAt: recoveredAt === 0n ? null : isoOfSeconds(recoveredAt),
          pendingRecovery:
            recovery.id === zeroHash
              ? null
              : {
                  recoveryId: recovery.id,
                  executableAt: isoOfSeconds(recovery.executableAt),
                },
        }),
      );
    },
  );
}
