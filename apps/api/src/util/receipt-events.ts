import type { Address } from "viem";
import type { JobReceipt } from "../relayer/jobs";
import { isRecord, lower } from "./values";

/** The first log of `eventName` that `address` emitted and whose arguments `matches`. */
export function emitted(
  receipt: JobReceipt,
  address: Address,
  eventName: string,
  matches: (args: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  const log = receipt.logs.find(
    (item) =>
      lower(item.address) === lower(address) &&
      item.eventName === eventName &&
      isRecord(item.args) &&
      matches(item.args),
  );
  return log && isRecord(log.args) ? log.args : undefined;
}
