import type { Hex } from "viem";
import { mnemonicToAccount } from "viem/accounts";

/** The public mnemonic anvil (and Hardhat) derive their dev accounts from. */
export const ANVIL_MNEMONIC =
  "test test test test test test test test test test test junk";
/** Every account the repo derives from the mnemonic: deployer, roles, spare accounts and role admin. */
const ANVIL_DEV_INDEXES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

/** Local development chain; the only chain where the anvil keys may hold a role. */
export const LOCAL_CHAIN_ID = 31337;

let anvilKeys: Set<string> | undefined;

/** True for a private key anyone can derive from anvil's public mnemonic. */
export function isAnvilDevKey(key: Hex): boolean {
  anvilKeys ??= new Set(
    ANVIL_DEV_INDEXES.map((addressIndex) => {
      const raw = mnemonicToAccount(ANVIL_MNEMONIC, {
        addressIndex,
      }).getHdKey().privateKey;
      return `0x${Buffer.from(raw ?? []).toString("hex")}`;
    }),
  );
  return anvilKeys.has(key.toLowerCase());
}
