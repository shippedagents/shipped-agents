#!/usr/bin/env bash
# Breaks src/EngagementRegistry.sol in one way at a time, in a scratch copy of this directory, and runs the suites
# against each break. A break that no test catches is a gap in the tests, so the script exits with 1 if one survives.
#
#   ./mutation-test.sh                                         every break against every suite
#   ./mutation-test.sh nonce-not-checked anyone-may-end        only the breaks named
#   ./mutation-test.sh -- --match-path 'test/*.invariant.t.sol'  arguments after -- go to forge test
#   ./mutation-test.sh --list                                  the names
#
# Each break replaces one exact piece of the source. If the contract changes so that a piece no longer appears
# exactly once, the script stops and names the break, so that none is skipped without notice. Needs forge and jq.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)

names=()
froms=()
tos=()
mutation() {
  names+=("$1")
  froms+=("$2")
  tos+=("$3")
}
# A revert with no data: no error selector for a test to match.
empty_revert='assembly { revert(0, 0) }'

mutation open-never-stores \
  '_engagements[engagementId] = Engagement({' \
  'Engagement memory unstored = Engagement({'
mutation open-reverts-without-data \
  'if (end != 0 && end <= from) revert InvalidTerm();' \
  "if (end != 0 && end <= from) revert InvalidTerm(); $empty_revert"
mutation ids-reused \
  'engagementId = ++_engagementCount;' \
  'engagementId = _engagementCount + 1;'
mutation backdating-allowed \
  'if (from < block.timestamp) revert InvalidTerm();' \
  ''
mutation end-equal-to-start-allowed \
  'end <= from) revert InvalidTerm();' \
  'end < from) revert InvalidTerm();'
mutation zero-client-allowed \
  'if (client == address(0)) revert ZeroAddress();' \
  ''
mutation anyone-may-open \
  $'if (msg.sender != provider) revert NotAuthorized();\n\n        if (client != msg.sender)' \
  $'\n        if (client != msg.sender)'
mutation opened-event-names-the-start-as-passed \
  'provider, from, end, termsURI, termsHash);' \
  'provider, start, end, termsURI, termsHash);'
mutation end-never-written \
  'engagement.end = end;' \
  ''
mutation end-reverts-without-data \
  'engagement.end = end;' \
  "$empty_revert engagement.end = end;"
mutation anyone-may-end \
  $'\n        ) revert NotAuthorized();' \
  $'\n        ) {}'
mutation former-owner-may-end \
  '&& !_isOwnerOrApproved(_identity.ownerOf(agentId), agentId, msg.sender)
        ) revert NotAuthorized();' \
  '&& !_isOwnerOrApproved(_providers[agentId].owner, agentId, msg.sender)
        ) revert NotAuthorized();'
mutation suspended-provider-may-end \
  'msg.sender != providerOf(agentId)' \
  'msg.sender != _providers[agentId].provider'
mutation second-early-end-allowed \
  ' || engagement.end == engagement.start' \
  ''
mutation ending-after-the-end-allowed \
  'engagement.end <= nowTime' \
  'engagement.end < nowTime'
mutation early-end-not-held-at-start \
  'uint64 end = nowTime > engagement.start ? nowTime : engagement.start;' \
  'uint64 end = nowTime;'
mutation ended-event-names-the-block-time \
  'emit EngagementEnded(engagementId, agentId, msg.sender, end);' \
  'emit EngagementEnded(engagementId, agentId, msg.sender, nowTime);'
mutation is-engaged-includes-the-end \
  'timestamp < engagement.end' \
  'timestamp <= engagement.end'
mutation is-engaged-ignores-the-client \
  'engagement.client == client && ' \
  ''
mutation signature-not-checked \
  'if (!_isValidSignature(signer, digest, signature)) revert InvalidSignature();' \
  ''
mutation deadline-not-checked \
  'if (block.timestamp > deadline) revert SignatureExpired();' \
  ''
mutation deadline-off-by-one \
  'block.timestamp > deadline' \
  'block.timestamp >= deadline'
mutation nonce-not-checked \
  'if (_nonceUsed[signer][nonce]) revert NonceUsed();' \
  ''
mutation nonce-not-spent \
  '_nonceUsed[signer][nonce] = true;' \
  ''
mutation high-s-accepted \
  'uint256(s) <= _HALF_ORDER && ' \
  ''
mutation any-erc1271-success-accepted \
  'return ok && result.length >= 32 && abi.decode(result, (bytes32)) == bytes32(IERC1271.isValidSignature.selector);' \
  'return ok;'
mutation short-erc1271-answer-decoded \
  'ok && result.length >= 32 && ' \
  'ok && '
mutation fixed-chain-id \
  'keccak256("1"), block.chainid, address(this)' \
  'keccak256("1"), 31337, address(this)'
mutation domain-without-the-registry \
  'keccak256("1"), block.chainid, address(this)' \
  'keccak256("1"), block.chainid, address(0)'
mutation stranger-may-name-a-provider \
  'if (!_isOwnerOrApproved(owner, agentId, msg.sender)) revert NotAuthorized();' \
  ''
mutation zero-provider-allowed \
  'if (provider == address(0)) revert ZeroAddress();' \
  ''
mutation set-provider-keeps-the-evidence \
  'delete _runtimes[agentId];' \
  ''
mutation anyone-may-unset \
  $'{\n            revert NotAuthorized();\n        }' \
  '{}'
mutation unset-keeps-the-record \
  'delete _providers[agentId];' \
  ''
mutation owner-not-compared \
  'if (_identity.ownerOf(agentId) != record.owner) return address(0);' \
  ''
mutation anyone-may-record-evidence \
  $'if (msg.sender != provider) revert NotAuthorized();\n        // Evidence' \
  '// Evidence'
mutation evidence-without-a-wallet \
  'if (_identity.getAgentWallet(agentId) == address(0)) revert ZeroAddress();' \
  ''
mutation set-runtime-reverts-without-data \
  'bytes32 binding = bindingOf(agentId);' \
  "$empty_revert bytes32 binding = bindingOf(agentId);"
mutation runtime-of-ignores-the-provider \
  'record.provider != providerOf(agentId) || ' \
  ''
mutation runtime-of-ignores-the-binding \
  ' || record.binding != bindingOf(agentId)' \
  ''
mutation payable-function-added \
  'function getIdentityRegistry()' \
  'function deposit() external payable {} function getIdentityRegistry()'
mutation delegatecall-added \
  'function getIdentityRegistry()' \
  'function upgrade(address to, bytes calldata data) external { (bool ok,) = to.delegatecall(data); require(ok); } function getIdentityRegistry()'
mutation self-destruct-added \
  'function getIdentityRegistry()' \
  'function retire() external { selfdestruct(payable(msg.sender)); } function getIdentityRegistry()'

selected=()
forge_args=()
while [[ $# -gt 0 ]]; do
  case $1 in
    --list)
      printf '%s\n' "${names[@]}"
      exit 0
      ;;
    --)
      shift
      forge_args=("$@")
      break
      ;;
    *)
      found=
      for i in "${!names[@]}"; do
        [[ ${names[$i]} == "$1" ]] && selected+=("$i") && found=1
      done
      [[ -n $found ]] || { echo "No break is called $1. ./mutation-test.sh --list names them." >&2; exit 2; }
      ;;
  esac
  shift
done
[[ ${#selected[@]} -gt 0 ]] || selected=("${!names[@]}")

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R "$here/src" "$here/test" "$here/lib" "$here/foundry.toml" "$work/"
contract="$work/src/EngagementRegistry.sol"
original=$(<"$contract")

# Prints the failing tests as Suite.test and the start of the reason, one per line. A run that does not compile prints nothing and fails.
failing() {
  # A counterexample kept from an earlier break would be replayed against this one first.
  rm -rf "$work/cache/fuzz" "$work/cache/invariant"
  (cd "$work" && FOUNDRY_INVARIANT_SHRINK_RUN_LIMIT=0 forge test --json ${forge_args[@]+"${forge_args[@]}"} 2>"$work/stderr") >"$work/result.json" || true
  if ! jq -e 'type == "object" and length > 0' "$work/result.json" >/dev/null 2>&1; then
    cat "$work/stderr" >&2
    return 1
  fi
  jq -r 'to_entries[] | (.key | sub(".*:"; "")) as $suite
    | .value.test_results | to_entries[] | select(.value.status != "Success")
    | "\($suite).\(.key | sub("\\(.*"; ""))  \((.value.reason // "") | gsub("\\s+"; " ") | .[0:110])"' "$work/result.json"
}

echo "Unbroken contract"
if ! unbroken=$(failing); then
  echo "  does not compile" >&2
  exit 1
fi
if [[ -n $unbroken ]]; then
  echo "  the suites fail before anything is broken:" >&2
  sed 's/^/    /' <<<"$unbroken" >&2
  exit 1
fi
echo "  every test passes"

survivors=()
for i in "${selected[@]}"; do
  name=${names[$i]} from=${froms[$i]} to=${tos[$i]}
  rest=${original#*"$from"}
  if [[ $rest == "$original" || $rest == *"$from"* ]]; then
    echo "$name: its piece of the source does not appear exactly once. Update the break in this script." >&2
    exit 1
  fi
  printf '%s\n' "${original%%"$from"*}$to$rest" >"$contract"
  echo "$name"
  if ! caught=$(failing); then
    echo "  does not compile. Fix the break in this script." >&2
    exit 1
  fi
  if [[ -z $caught ]]; then
    echo "  SURVIVED: no test failed"
    survivors+=("$name")
  else
    count=$(wc -l <<<"$caught" | tr -d ' ')
    [[ $count == 1 ]] && echo "  caught by 1 test:" || echo "  caught by $count tests:"
    sed 's/^/    /' <<<"$caught"
  fi
  printf '%s\n' "$original" >"$contract"
done

echo
if [[ ${#survivors[@]} -gt 0 ]]; then
  echo "${#survivors[@]} of ${#selected[@]} breaks survived: ${survivors[*]}"
  exit 1
fi
echo "All ${#selected[@]} breaks were caught."
