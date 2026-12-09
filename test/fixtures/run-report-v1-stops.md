## Where the run stopped

The run stopped at request 1, GET `https://api.acme.example/1`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The paying wallet held no funds on Base, so it did not pay.

The run stopped at request 2, GET `https://api.acme.example/2`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The paying wallet held less than the 0.5 USDC the 402 asked on Base, so it did not pay.

The run stopped at request 3, GET `https://api.acme.example/3`, which answered 402, asking 5 of token 0xabc. The paying wallet held less than the 402 asked, so it did not pay.

The run stopped at request 4, GET `https://api.acme.example/4`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked 0.5 USDC, more than this run pays for one call, so it did not pay.

The run stopped at request 5, GET `https://api.acme.example/5`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked more than this run pays for one call, so it did not pay.

The run stopped at request 6, GET `https://api.acme.example/6`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked 0.5 USDC, more than this run had left to pay, so it did not pay.

The run stopped at request 7, GET `https://api.acme.example/7`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked more than this run had left to pay, so it did not pay.

The run stopped at request 8, GET `https://api.acme.example/8`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked 0.5 USDC, more than the run's wallet had left to pay that day, so it did not pay.

The run stopped at request 9, GET `https://api.acme.example/9`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked more than the run's wallet had left to pay that day, so it did not pay.

The run stopped at request 10, GET `https://api.acme.example/10`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked for payment only on networks this run does not pay on, so it did not pay.

The run stopped at request 11, GET `https://api.acme.example/11`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked for payment only in tokens this run does not pay in, so it did not pay.

The run stopped at request 12, GET `https://api.acme.example/12`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 offered only payment schemes this run does not use, so it did not pay.

The run stopped at request 13, GET `https://api.acme.example/13`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402's terms could not be signed as given, so it did not pay.

The run stopped at request 14, GET `https://api.acme.example/14`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The run read the 402's terms without paying them.

The run stopped at request 15, GET `https://api.acme.example/15`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 named a payee this run does not pay, so it did not pay.

The run stopped at request 16, GET `https://api.acme.example/16`, which answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked for terms this run was not set to pay, so it did not pay.

The run stopped at request 17, GET `https://api.acme.example/17`, which answered 200, application/json: `{"rows":[]}`. The run's time ended here.

The run stopped at request 18, GET `https://docs.acme.example/private`, which was not sent: the site's robots.txt asks general clients to stay off `/private`.

The run stopped at request 19, GET `https://gone.acme.example/`, which got no answer: the host name did not resolve.

The run stopped at request 20, GET `https://api.acme.example/20`, which answered 400, application/json: `{"error":"missing_symbol"}`. **The API Reference pages show their schemas only after JavaScript runs.** The Block number page serves `openapi-skeleton` placeholders where the request and the response belong. *Request 1; the run had to go around this.*

The run stopped at request 21, GET `https://api.acme.example/21`, which answered 200, application/json: `{"rows":3}`. **The answer leaves out the documented error field.** The Overview says every answer is wrapped as `{ "data", "error", "meta" }`; the paid answer has only `data`. *Requests 1 and 5.*

The run stopped at request 99.

## Requests, in order

1. GET `https://api.acme.example/1`. The run stopped here: see “Where the run stopped”.
2. GET `https://api.acme.example/2`. The run stopped here: see “Where the run stopped”.
3. GET `https://api.acme.example/3`. The run stopped here: see “Where the run stopped”.
4. GET `https://api.acme.example/4`. The run stopped here: see “Where the run stopped”.
5. GET `https://api.acme.example/5`. The run stopped here: see “Where the run stopped”.
6. GET `https://api.acme.example/6`. The run stopped here: see “Where the run stopped”.
7. GET `https://api.acme.example/7`. The run stopped here: see “Where the run stopped”.
8. GET `https://api.acme.example/8`. The run stopped here: see “Where the run stopped”.
9. GET `https://api.acme.example/9`. The run stopped here: see “Where the run stopped”.
10. GET `https://api.acme.example/10`. The run stopped here: see “Where the run stopped”.
11. GET `https://api.acme.example/11`. The run stopped here: see “Where the run stopped”.
12. GET `https://api.acme.example/12`. The run stopped here: see “Where the run stopped”.
13. GET `https://api.acme.example/13`. The run stopped here: see “Where the run stopped”.
14. GET `https://api.acme.example/14`. The run stopped here: see “Where the run stopped”.
15. GET `https://api.acme.example/15`. The run stopped here: see “Where the run stopped”.
16. GET `https://api.acme.example/16`. The run stopped here: see “Where the run stopped”.
17. GET `https://api.acme.example/17`. The run stopped here: see “Where the run stopped”.
18. GET `https://docs.acme.example/private`. The run stopped here: see “Where the run stopped”.
19. GET `https://gone.acme.example/`. The run stopped here: see “Where the run stopped”.
20. GET `https://api.acme.example/20`. The run stopped here: see “Where the run stopped”.
21. GET `https://api.acme.example/21`.
    - Answered 402, asking 0.01 USDC on Base by the exact scheme.
    - Signed a payment of 0.01 USDC to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme, not yet collected on Base when the report was made. The seller named transaction 0x7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c.
    - The run stopped here: see “Where the run stopped”.

<!-- stuck -->
- The site's robots.txt closes `/private` to general clients.
- gone.acme.example did not resolve.
- The API Reference pages show their schemas only after JavaScript runs.
- The answer leaves out the documented error field.
