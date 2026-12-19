#!/usr/bin/env bash
# A multi-step flow on a local anvil, as an agent would drive one: deploy the counter, change it three times and read
# it back, printing each transaction's hash. The deployer's key is the hire's secret DEPLOYER_KEY.
set -euo pipefail
rpc=http://127.0.0.1:8545
send() { cast send "$address" "$@" --rpc-url "$rpc" --private-key "$DEPLOYER_KEY" --json | jq -r .transactionHash; }

deployed=$(forge create src/Counter.sol:Counter --rpc-url "$rpc" --private-key "$DEPLOYER_KEY" --broadcast --json)
address=$(jq -r .deployedTo <<< "$deployed")
echo "deploy $(jq -r .transactionHash <<< "$deployed")"
echo "increment $(send 'increment()')"
echo "increment $(send 'increment()')"
echo "set $(send 'set(uint256)' 42)"
echo "number $(cast call "$address" 'number()(uint256)' --rpc-url "$rpc")"
