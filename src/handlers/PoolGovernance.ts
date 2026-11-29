import type { PendingChange } from "envio";
import { indexer } from "envio";
import {
  applyGovernanceSetting,
  type Context,
  getGovernance,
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

// The contract's ChangeKind enum, in declaration order.
const CHANGE_KINDS = [
  "add_signer",
  "remove_signer",
  "set_params",
  "set_withdrawal_account",
  "set_off_ramp",
] as const;
const kindName = (kind: bigint): string =>
  CHANGE_KINDS[Number(kind)] ?? String(kind);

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
  const { signerEpoch } = await getGovernance(context, chainId, governance);
  return context.PendingChange.getOrCreate({
    id: changeId(chainId, governance, id),
    chainId,
    governance: lower(governance),
    changeId: id,
    kind,
    status: "proposed",
    epoch: signerEpoch,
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
      kindName(params.kind),
      block.timestamp,
    );
    context.PendingChange.set({
      ...change,
      kind: kindName(params.kind),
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
    // The recovery replaced the signer set: every change proposed before it
    // can no longer execute (StaleChange), though it can still be cancelled.
    const link = await getGovernance(context, chainId, srcAddress);
    context.Governance.set({ ...link, signerEpoch: link.signerEpoch + 1 });
    const open = await context.PendingChange.getWhere({
      governance: { _eq: lower(srcAddress) },
    });
    for (const other of open) {
      if (
        other.chainId === chainId &&
        other.status === "proposed" &&
        other.kind !== "recovery"
      ) {
        context.PendingChange.set({
          ...other,
          status: "stale",
          updatedAt: BigInt(block.timestamp),
        });
      }
    }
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
