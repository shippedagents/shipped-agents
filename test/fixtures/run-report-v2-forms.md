## Requests, in order

1. GET `https://docs.acme.example/plain.html` answered 200, an HTML page.
2. GET `https://docs.acme.example/guide` answered 200, the page “Guide”, of which the record keeps the first part.
3. GET `https://api.acme.example/v1/ok` answered 200, application/json.
4. GET `https://api.acme.example/v1/bad` answered 400.
5. GET `https://api.acme.example/v1/ok` answered 200, the same answer as request 3.
6. GET `https://api.acme.example/v1/made` answered 201, application/json.
7. GET `https://api.acme.example/v1/dump` answered 200, application/json, of which the record keeps the first part.
8. GET `https://api.acme.example/v1/dump?all=1` answered 200, application/json, of which the record keeps the first part.
9. GET `https://docs.acme.example/logo.png` answered 200, image/png.
10. GET `https://docs.acme.example/big.png` answered 200, at least 2,000,000 bytes of image/png.
11. GET `https://docs.acme.example/old` answered 301, to `https://docs.acme.example/new`.
12. GET `https://api.acme.example/v1/ping` answered 204, with no body.
13. POST `https://api.merchant.example/v1/charges` with an `x-cvc` header answered 200, not quoted: the request carried card details.
14. GET `https://docs.acme.example/private` was not sent: the site's robots.txt asks general clients to stay off `/private`.
15. GET `https://api.acme.example/v1/slow` got no answer: the product did not answer in time.
16. GET `https://down.acme.example/` got no answer: the connection failed.
17. GET `https://gone.acme.example/` got no answer: the host name did not resolve.
18. GET `https://api.acme.example/v1/garbled` got no answer: the answer could not be read.
19. GET `https://api.acme.example/v1/lost` got no answer: the connection failed after the payment was signed.
20. GET `https://api.acme.example/v1/quote` answered 402, asking 0.001 USDC on Base to 0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea by the exact scheme. The 402 also offered 0.002 USDC on Base, and one on Polygon in a token this desk does not know. Not paid.
21. GET `https://api.acme.example/v1/quote-old` answered 402, asking 0.05 USDC on Base. Not paid.
22. GET `https://api.acme.example/v1/settled`.
    - Answered 402, asking 0.01 USDC on Base by the exact scheme.
    - Paid 0.01 USDC to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme, settled on Base in transaction 0x9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b.
    - Then answered 200, application/json: `{"rows":3}`.
23. GET `https://api.acme.example/v1/used`.
    - Answered 402, asking 0.01 USDC on Base by the exact scheme.
    - Paid 0.01 USDC to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme; Base shows the payment collected; the seller named transaction 0x7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c; the transaction that collected it was not identified.
    - Then answered 200, the same answer as request 22.
24. GET `https://api.acme.example/v1/named`.
    - Answered 402, asking 0.01 USDC on Base by the exact scheme.
    - Signed a payment of 0.01 USDC to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme, which Base had not shown collected when the report was made. The seller named transaction 0x7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c. The seller's answer reported “Facilitator settle failed (402)”.
    - Then answered 200, the same answer as request 22.
25. GET `https://api.acme.example/v1/signed`.
    - Answered 402, asking 0.01 USDC on Base by the exact scheme.
    - Signed a payment of 0.01 USDC to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme, which Base had not shown collected when the report was made.
    - Then answered 200, the same answer as request 22.
26. GET `https://api.acme.example/v1/expired`.
    - Answered 402, asking 0.01 USDC on Base by the exact scheme.
    - Signed a payment of 0.01 USDC to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme, which was never collected: the authorization expired unused, so no money moved.
    - Then answered 200, the same answer as request 22.
27. GET `https://api.acme.example/v1/unsent`.
    - Answered 402, asking 0.01 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme.
    - Not paid.
    - Then answered 200, the same answer as request 22.
28. GET `https://api.acme.example/v1/unlisted`.
    - Answered 402, asking 0.01 USDC on Base by the exact scheme.
    - Signed a payment of 0.01 USDC to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme, which Base had not shown collected when the report was made. The seller named transaction 0x7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c.
    - Then answered 200, the same answer as request 22.
29. GET `https://api.acme.example/v1/seen`.
    - Answered 402, asking 0.01 USDC on Base by the exact scheme.
    - Signed a payment of 0.01 USDC to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme; Base showed it collected when the report was made, but not yet final. The seller named transaction 0x7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c.
    - Then answered 200, the same answer as request 22.

## Payments outside these requests

- Paid 1 USDC on Base to 0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea, settled in transaction 0x9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b.
- Paid 1 USDC on Base to 0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea; the chain shows the payment collected, and the transaction that collected it was not identified.
- Signed a payment of 1 USDC on Base to 0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea, which the chain had not shown collected when the report was made.
- Signed a payment of 1 USDC on Base to 0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea, which was never collected: the authorization expired unused, so no money moved.
- Signed a payment of 1 USDC on Base to 0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea; the chain showed it collected when the report was made, but not yet final.
- Paid 2 USDC on Base to 0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea in transaction 0x9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b9b.
- Sent a transfer of 2 USDC on Base to 0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea in transaction 0x7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c, not yet in a block when the report was made.
- A transfer of 2 USDC on Base to 0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea did not go through, so no money moved.

<!-- stuck -->
