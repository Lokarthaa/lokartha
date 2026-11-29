import type { PendingChange } from "envio";
import { indexer } from "envio";
import {
  applyGovernanceSetting,
  type Context,
  governanceId,
  logId,
  lower,
  toJson,
} from "../lib/state.ts";

// Governance events belong to a governance clone. Pool fields are updated
// through the Governance row, which maps the clone to its pool.

indexer.onEvent(
  { contract: "PoolGovernance", event: "ParamsSet" },
  async ({ event, context }) => {
    const { params } = event.params;
    await applyGovernanceSetting(context, event.chainId, event.srcAddress, {
      paramsJson: toJson(params),
      maxLoanBps: Number(params.maxLoanBps),
    });
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "OffRampSet" },
  async ({ event, context }) => {
    await applyGovernanceSetting(context, event.chainId, event.srcAddress, {
      offRamp: lower(event.params.offRamp),
    });
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "WithdrawalAccountSet" },
  async ({ event, context }) => {
    await applyGovernanceSetting(context, event.chainId, event.srcAddress, {
      withdrawalAccountRef: event.params.withdrawalAccountRef,
    });
  },
);

async function setSigner(
  context: Context,
  chainId: number,
  governance: string,
  account: string,
  role: bigint,
  active: boolean,
  timestamp: number,
): Promise<void> {
  context.Signer.set({
    id: `${governanceId(chainId, governance)}-${lower(account)}-${role}`,
    chainId,
    governance: lower(governance),
    account: lower(account),
    role: Number(role),
    active,
    updatedAt: BigInt(timestamp),
  });
}

indexer.onEvent(
  { contract: "PoolGovernance", event: "SignerRegistered" },
  async ({ event, context }) => {
    await setSigner(
      context,
      event.chainId,
      event.srcAddress,
      event.params.account,
      event.params.role,
      true,
      event.block.timestamp,
    );
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "SignerRemoved" },
  async ({ event, context }) => {
    await setSigner(
      context,
      event.chainId,
      event.srcAddress,
      event.params.account,
      event.params.role,
      false,
      event.block.timestamp,
    );
  },
);

const changeId = (chainId: number, governance: string, id: string): string =>
  `${governanceId(chainId, governance)}-${id}`;

async function getChange(
  context: Context,
  chainId: number,
  governance: string,
  id: string,
  kind: string,
  timestamp: number,
): Promise<PendingChange> {
  return context.PendingChange.getOrCreate({
    id: changeId(chainId, governance, id),
    chainId,
    governance: lower(governance),
    changeId: id,
    kind,
    status: "proposed",
    payload: "0x",
    executableAt: 0n,
    cancelledBy: undefined,
    updatedAt: BigInt(timestamp),
  });
}

indexer.onEvent(
  { contract: "PoolGovernance", event: "ChangeProposed" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const change = await getChange(
      context,
      chainId,
      srcAddress,
      params.changeId,
      String(params.kind),
      block.timestamp,
    );
    context.PendingChange.set({
      ...change,
      kind: String(params.kind),
      status: "proposed",
      payload: params.payload,
      executableAt: params.executableAt,
      updatedAt: BigInt(block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "ChangeExecuted" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const change = await getChange(
      context,
      chainId,
      srcAddress,
      params.changeId,
      "",
      block.timestamp,
    );
    context.PendingChange.set({
      ...change,
      status: "executed",
      updatedAt: BigInt(block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "ChangeCancelled" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const change = await getChange(
      context,
      chainId,
      srcAddress,
      params.changeId,
      "",
      block.timestamp,
    );
    context.PendingChange.set({
      ...change,
      status: "cancelled",
      cancelledBy: lower(params.by),
      updatedAt: BigInt(block.timestamp),
    });
  },
);

// A signer recovery shares the PendingChange entity with the kind "recovery".
indexer.onEvent(
  { contract: "PoolGovernance", event: "RecoveryProposed" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const change = await getChange(
      context,
      chainId,
      srcAddress,
      params.recoveryId,
      "recovery",
      block.timestamp,
    );
    context.PendingChange.set({
      ...change,
      kind: "recovery",
      status: "proposed",
      executableAt: params.executableAt,
      updatedAt: BigInt(block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "RecoveryExecuted" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const change = await getChange(
      context,
      chainId,
      srcAddress,
      params.recoveryId,
      "recovery",
      block.timestamp,
    );
    context.PendingChange.set({
      ...change,
      status: "executed",
      updatedAt: BigInt(block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "RecoveryCancelled" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    const change = await getChange(
      context,
      chainId,
      srcAddress,
      params.recoveryId,
      "recovery",
      block.timestamp,
    );
    context.PendingChange.set({
      ...change,
      status: "cancelled",
      cancelledBy: lower(params.by),
      updatedAt: BigInt(block.timestamp),
    });
  },
);

indexer.onEvent(
  { contract: "PoolGovernance", event: "ApprovalUsed" },
  async ({ event, context }) => {
    const { chainId, srcAddress, params, block } = event;
    context.ApprovalUsed.set({
      id: logId(chainId, block.number, event.logIndex),
      chainId,
      governance: lower(srcAddress),
      signer: lower(params.signer),
      action: Number(params.action),
      subject: params.subject,
      nonce: params.nonce,
      timestamp: BigInt(block.timestamp),
    });
  },
);
