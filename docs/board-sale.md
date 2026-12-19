# Selling a paid board reward

The manual board worker can take one reserved ZENI assignment. It checks the poster, token, Reader, reservation, deadline and listing hash against the measured terms. It reads a finalized receipt on two hosts and checks the seller guide against its reviewed digest. The writer sees only plain text. Review the attested report before acceptance and use its review hash again for delivery. Automatic job selection still accepts only USDG.

The seller runs separately. The job must be paid on chain and the Reader must hold both its full reward and the returned bond. Only the reward is for sale. The operator cannot export the wallet or supply transaction data.

Use the same pinned HTTPS origin and operator account as for the board. Give each command a private JSON file with a matching action.

- `ops otc status FILE` takes `{"action":"status"}`. Check the payment, balances, pending transaction, existing order and allowance.
- `ops otc offer FILE` takes `action` set to `offer`, the buyer's `wantId`, their `buyer` wallet and a decimal string `price` in USDG per whole token. The desk checks the request digest, wallet, assets, quantity, ceiling, expiry and any signature. Confirm the request ID through the partner channel, especially if the public listing omits the signature. The digest binds the encryption key. Check the preview and total before sending.
- To submit the reviewed offer, pause new hires, confirm the Reader is idle, and repeat the same request with `"send": true`. The Reader approves exactly the reward and encrypts the order for the buyer. Check status before reopening. The order can settle while the desk is open.
- `ops otc revoke FILE` takes `{"action":"revoke"}` for a preview. After expiry, pause new hires and add `"send": true` to clear any remaining allowance. Confirm zero allowance and reopen.

The buyer chooses which offers to fill. Seaport permits partial fills and anyone holding the decrypted order can settle it at the signed terms. Each fill pays the Reader directly. An interrupted submission may still have reached the buyer. Check the recorded order hash and on-chain fill fraction before any further action. Reconcile the actual token transfers against the buyer's settlement receipt.
