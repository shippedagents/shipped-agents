## Where the run stopped

Request 3, GET `https://docs.acme.example/private`, was not sent: the site's robots.txt asks general clients to stay off `/private`.

Request 6, POST `https://api.acme.example/v1/quote`, answered 402, asking 0.05 USDC on Base to 0x52E29e0d2Aa49bfBfC548C0A9F2196F4aa51f3ea by the exact scheme. This run did not pay 0.05 USDC on Base: its wallet held nothing there.

Request 7, GET `https://api.acme.example/v1/slow`, got no answer: the product did not answer in time.

Request 12, GET `https://api.acme.example/v1/plain`, answered 400. **The API Reference pages show their schemas only after JavaScript runs.** The Block number page serves `openapi-skeleton` placeholders where the request and the response belong. *Request 1.*

## Findings

1. **The answer leaves out the documented error field.** The Overview says every answer is wrapped as `{ "data", "error", "meta" }`; the paid answer has only `data`. *Requests 1 and 5.*

## Requests, in order

1. GET `https://docs.acme.example/` answered 200, the page “Overview \| Acme \*API\*”.
2. GET `https://docs.acme.example/openapi.json` answered 200, application/json, of which the record keeps the first part.
3. GET `https://docs.acme.example/private`: see “Where the run stopped”.
4. POST `https://api.acme.example/v1/sessions` answered 201, application/json.
5. GET `https://api.acme.example/v1/block?session_id=[masked]` with an `Authorization` header, an `X-Session` header and the header `X-Symbol: ETH`.
   - Answered 402, asking 0.001 USDC on Base by the exact or batch-settlement scheme, or, by the upto scheme, up to 0.018 USDC on Base. The 402 also offered 0.001 USDC on Polygon.
   - Signed a payment of 0.001 USDC to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme, which Base had not shown collected when the report was made. The seller named transaction 0x7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c.
   - Then answered 200, application/json: `{"data":{"result":"0x195c714"},"session":"[masked]"}`.
6. POST `https://api.acme.example/v1/quote` with the body `{"symbol":"ETH","session":"[masked]"}`: see “Where the run stopped”.
7. GET `https://api.acme.example/v1/slow`: see “Where the run stopped”.
8. GET `https://docs.acme.example/` answered 200, the same answer as request 1.
9. GET `https://docs.acme.example/logo.png` answered 200, image/png.
10. GET `https://docs.acme.example/big.png` answered 200, at least 2,000,000 bytes of image/png.
11. GET `https://docs.acme.example/docs` answered 302, to `https://docs.acme.example/docs/?token=[masked]`.
12. GET `https://api.acme.example/v1/plain`: see “Where the run stopped”.

<!-- stuck -->
- The site's robots.txt closes `/private` to general clients.
- api.acme.example did not answer in time.
- The API Reference pages show their schemas only after JavaScript runs.
