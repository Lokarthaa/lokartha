#!/usr/bin/env bash
# Source this file to export the role keys of the local anvil chain, derived
# from anvil's well-known mnemonic. Testnet-only keys: never use them anywhere
# that holds value. One derivation serves the deploy script, the demo script,
# `dev:local` and the API test chain, so they cannot drift apart.
#
# Mnemonic indexes: 0 deployer, 1 relayer, 2 attestor, 3 scorer, 4 bridge,
# 10 role admin (address only).
ANVIL_MNEMONIC="test test test test test test test test test test test junk"
export ANVIL_MNEMONIC

anvil_key() {
  cast wallet private-key --mnemonic "$ANVIL_MNEMONIC" --mnemonic-index "$1"
}

DEPLOYER_PRIVATE_KEY=$(anvil_key 0)
RELAYER_PRIVATE_KEY=$(anvil_key 1)
ATTESTOR_PRIVATE_KEY=$(anvil_key 2)
SCORER_PRIVATE_KEY=$(anvil_key 3)
BRIDGE_PRIVATE_KEY=$(anvil_key 4)
ROLE_ADMIN_ADDRESS=$(cast wallet address --mnemonic "$ANVIL_MNEMONIC" --mnemonic-index 10)
FEE_RECIPIENT_ADDRESS=$(cast wallet address --mnemonic "$ANVIL_MNEMONIC" --mnemonic-index 11)
export DEPLOYER_PRIVATE_KEY RELAYER_PRIVATE_KEY ATTESTOR_PRIVATE_KEY SCORER_PRIVATE_KEY BRIDGE_PRIVATE_KEY ROLE_ADMIN_ADDRESS FEE_RECIPIENT_ADDRESS
