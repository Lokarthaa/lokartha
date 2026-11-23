import type { Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { PreparedBody } from "./loan-flow";

/** Signs the typed data of a prepared approval with `key`, as a signer's wallet does. */
export function signRaw(key: Hex, prepared: PreparedBody): Promise<Hex> {
  const { domain, types, primaryType, message } = prepared.typedData;
  return privateKeyToAccount(key).signTypedData({
    domain,
    types,
    primaryType,
    message: {
      ...message,
      nonce: BigInt(message.nonce),
      deadline: BigInt(message.deadline),
    },
  });
}
