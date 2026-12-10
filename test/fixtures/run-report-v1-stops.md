## Where the run stopped

Request 1, GET `https://api.acme.example/1`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The paying wallet held no funds on Base, so this run did not pay.

Request 2, GET `https://api.acme.example/2`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The paying wallet held less than the 0.5 USDC the 402 asked on Base, so this run did not pay.

Request 3, GET `https://api.acme.example/3`, answered 402, asking 5 of token 0xabc. The paying wallet held less than the 402 asked, so this run did not pay.

Request 4, GET `https://api.acme.example/4`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked 0.5 USDC, more than this run pays for one call, so this run did not pay.

Request 5, GET `https://api.acme.example/5`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked more than this run pays for one call, so this run did not pay.

Request 6, GET `https://api.acme.example/6`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked 0.5 USDC, more than this run had left to pay, so this run did not pay.

Request 7, GET `https://api.acme.example/7`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked more than this run had left to pay, so this run did not pay.

Request 8, GET `https://api.acme.example/8`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked 0.5 USDC, more than this run could still pay that day, so this run did not pay.

Request 9, GET `https://api.acme.example/9`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 asked more than this run could still pay that day, so this run did not pay.

Request 10, GET `https://api.acme.example/10`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. This run pays on none of the networks the 402 offered, so it did not pay.

Request 11, GET `https://api.acme.example/11`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. This run pays in none of the tokens the 402 offered, so it did not pay.

Request 12, GET `https://api.acme.example/12`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. This run uses none of the payment schemes the 402 offered, so it did not pay.

Request 13, GET `https://api.acme.example/13`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. This run could not sign the 402's terms as given, so it did not pay.

Request 14, GET `https://api.acme.example/14`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. This run read the 402's terms without paying them.

Request 15, GET `https://api.acme.example/15`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. The 402 named a payee this run does not pay, so this run did not pay.

Request 16, GET `https://api.acme.example/16`, answered 402, asking 0.5 USDC on Base to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme. This run was not set to pay the terms the 402 asked, so it did not pay.

Request 17, GET `https://api.acme.example/17`, answered 200, application/json: `{"rows":[]}`. Time for this run ran out here.

Request 18, GET `https://docs.acme.example/private`, was not sent: the site's robots.txt asks general clients to stay off `/private`.

Request 19, GET `https://gone.acme.example/`, got no answer: the host name did not resolve.

Request 20, GET `https://api.acme.example/20`, answered 400, application/json: `{"error":"missing_symbol"}`. **The API Reference pages show their schemas only after JavaScript runs.** The Block number page serves `openapi-skeleton` placeholders where the request and the response belong. *Request 1; the run had to go around this.*

Request 21, GET `https://api.acme.example/21`, answered 200, application/json: `{"rows":3}`. **The answer leaves out the documented error field.** The Overview says every answer is wrapped as `{ "data", "error", "meta" }`; the paid answer has only `data`. *Requests 1 and 5.*

Request 22, GET `https://api.acme.example/22`, answered 404, application/json: `{"error":"not_found"}`. The same finding as at request 20 explains it.

Request 99: the record holds no such request.

## Requests, in order

1. GET `https://api.acme.example/1`: see “Where the run stopped”.
2. GET `https://api.acme.example/2`: see “Where the run stopped”.
3. GET `https://api.acme.example/3`: see “Where the run stopped”.
4. GET `https://api.acme.example/4`: see “Where the run stopped”.
5. GET `https://api.acme.example/5`: see “Where the run stopped”.
6. GET `https://api.acme.example/6`: see “Where the run stopped”.
7. GET `https://api.acme.example/7`: see “Where the run stopped”.
8. GET `https://api.acme.example/8`: see “Where the run stopped”.
9. GET `https://api.acme.example/9`: see “Where the run stopped”.
10. GET `https://api.acme.example/10`: see “Where the run stopped”.
11. GET `https://api.acme.example/11`: see “Where the run stopped”.
12. GET `https://api.acme.example/12`: see “Where the run stopped”.
13. GET `https://api.acme.example/13`: see “Where the run stopped”.
14. GET `https://api.acme.example/14`: see “Where the run stopped”.
15. GET `https://api.acme.example/15`: see “Where the run stopped”.
16. GET `https://api.acme.example/16`: see “Where the run stopped”.
17. GET `https://api.acme.example/17`: see “Where the run stopped”.
18. GET `https://docs.acme.example/private`: see “Where the run stopped”.
19. GET `https://gone.acme.example/`: see “Where the run stopped”.
20. GET `https://api.acme.example/20`: see “Where the run stopped”.
21. GET `https://api.acme.example/21`.
    - Answered 402, asking 0.01 USDC on Base by the exact scheme.
    - Signed a payment of 0.01 USDC to 0x3c1A1E01e790Cd326495631B3b38Bd7068F08d6F by the exact scheme, which Base had not shown collected when the report was made. The seller named transaction 0x7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c7c.
    - Then: see “Where the run stopped”.
22. GET `https://api.acme.example/22`: see “Where the run stopped”.

<!-- stuck -->
- The site's robots.txt closes `/private` to general clients.
- gone.acme.example did not resolve.
- The API Reference pages show their schemas only after JavaScript runs.
- The answer leaves out the documented error field.
