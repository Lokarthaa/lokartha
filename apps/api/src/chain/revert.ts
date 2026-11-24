import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
} from "viem";

/** A contract revert as the node reported it: the error's name and its decoded arguments. */
export interface Revert {
  name: string;
  args: readonly unknown[];
}

/**
 * The contract error behind `error` when it is a revert, so it is never
 * retried: `UnknownRevert` for one the ABI cannot decode, `NoContractCode` for
 * a call to an address without code. Anything else (transport, timeout, node
 * errors) is undefined.
 */
export function revertOf(error: unknown): Revert | undefined {
  if (!(error instanceof BaseError)) return undefined;
  const reverted = error.walk(
    (e) => e instanceof ContractFunctionRevertedError,
  );
  if (reverted instanceof ContractFunctionRevertedError) {
    return {
      name: reverted.data?.errorName ?? "UnknownRevert",
      args: reverted.data?.args ?? [],
    };
  }
  if (error.walk((e) => e instanceof ContractFunctionZeroDataError)) {
    return { name: "NoContractCode", args: [] };
  }
  return undefined;
}

/** The contract error name when `error` is a revert (see {@link revertOf}). */
export function revertName(error: unknown): string | undefined {
  return revertOf(error)?.name;
}
