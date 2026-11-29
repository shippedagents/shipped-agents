## What and why

<!-- What this changes, and the problem it solves. Link the issue: Closes #123 -->

## Checks

- [ ] `npm run typecheck` and `npm run typecheck:web`
- [ ] `npm test`
- [ ] `npm run contracts:test` (for changes under `contracts/`, also `FOUNDRY_PROFILE=deep forge test`, the gas snapshot and `npm run abi`)
- [ ] The fork rehearsal or fork tests, if this touches the desk, payments, seats or the worker
- [ ] Docs, `.env.example` and `CHANGELOG.md` updated where behaviour, settings or interfaces changed

## Sensitive areas

<!-- Say so here if this touches the contract, the spend policy and ledger, or what the enclave measures and verify
checks, and how the change was tested. Otherwise delete this section. -->
