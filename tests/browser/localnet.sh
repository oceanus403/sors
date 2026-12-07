#!/usr/bin/env bash
set -euo pipefail

root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
run="$(mktemp -d "${HOME}/sors-browser.XXXXXXXX")"
export SORS_BROWSER_BUILD_DIR="$run/dist"
rpc_port="${SORS_TEST_RPC_PORT:-18899}"
export VITE_LOCALNET_RPC="http://127.0.0.1:$rpc_port"
export VITE_TEST_LOCALNET=1
unset VITE_LOCALNET_GENESIS_HASH
program_id="$(node -p 'require(process.argv[1]).address' "${root}/idl/sors.json")"
program_binary="${SORS_TEST_PROGRAM_BINARY:-${root}/target/deploy/sors.so}"
test -s "$program_binary" || { echo "Run anchor build --ignore-keys first." >&2; exit 1; }
if solana --url "$VITE_LOCALNET_RPC" genesis-hash >/dev/null 2>&1; then
  echo "A validator is already running on $VITE_LOCALNET_RPC." >&2
  exit 1
fi

solana-test-validator --ledger "$run/ledger" --bind-address 127.0.0.1 --rpc-port "$rpc_port" --faucet-port "$((rpc_port + 101))" \
  --gossip-port "$((rpc_port + 102))" --dynamic-port-range "$((rpc_port + 102))-$((rpc_port + 150))" \
  --bpf-program "$program_id" "$program_binary" > "$run/validator.log" 2>&1 &
validator=$!
trap 'kill "$validator" 2>/dev/null || true; wait "$validator" 2>/dev/null || true' EXIT
echo "Validator log: $run/validator.log"
for _ in {1..60}; do
  kill -0 "$validator" || { tail -20 "$run/validator.log" >&2; exit 1; }
  if hash=$(solana --url "$VITE_LOCALNET_RPC" genesis-hash 2>/dev/null); then
    export VITE_LOCALNET_GENESIS_HASH="$hash"
    break
  fi
  sleep 1
done
: "${VITE_LOCALNET_GENESIS_HASH:?Local validator did not become ready}"

cd "$root/apps/web"
if [[ "${SORS_RUN_LIGHTHOUSE:-0}" == 1 ]]; then
  cd "$root"
  npm run build --workspace @sors/sdk
  solana-keygen new --no-bip39-passphrase --silent -o "$run/seed.json" >/dev/null
  solana --url "$VITE_LOCALNET_RPC" airdrop 10 "$(solana-keygen pubkey "$run/seed.json")"
  node scripts/lib/seed-markets.mts --localnet --rpc-url "$VITE_LOCALNET_RPC" \
    --expected-genesis-hash "$VITE_LOCALNET_GENESIS_HASH" --keypair "$run/seed.json"
  cd "$root/apps/web"
  npm run build
  status=0
  for mode in mobile desktop; do
    echo "Lighthouse: $mode"
    SORS_LIGHTHOUSE_MODE="$mode" npx --no-install lhci autorun --config "$root/tests/browser/lighthouse.cjs" || status=$?
  done
  exit "$status"
fi
npx --no-install playwright test --config "$root/tests/browser/playwright.config.ts" "$@"
