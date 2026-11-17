#!/usr/bin/env bash
set -euo pipefail

if ! command -v forge >/dev/null 2>&1; then
  echo "forge not found: install Foundry (https://getfoundry.sh) and re-run." >&2
  exit 1
fi

cd "$(dirname "$0")/../contracts"
forge fmt --check
forge build
forge test
