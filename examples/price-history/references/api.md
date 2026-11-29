# Example Prices API

Base URL: `https://prices.example.com`. Every paid route answers 402 with an x402 offer in USDG on Robinhood Chain
(chain 4663) when called without payment. The price is fixed per route and shown in the offer.

## GET /v1/history

| Parameter | Required | Meaning |
| --- | --- | --- |
| `symbol` | yes | A ticker such as `TSLA`, or a token symbol such as `ETH` |
| `from` | yes | First day, `YYYY-MM-DD` |
| `to` | yes | Last day, `YYYY-MM-DD`, at most 366 days after `from` |
| `currency` | no | `USD` (default) or `EUR` |

Price: 0.01 USDG for up to 31 days, 0.03 USDG up to 92 days, 0.05 USDG up to 366 days.

Answer:

```json
{ "symbol": "TSLA", "currency": "USD", "closes": [{ "date": "2026-10-01", "close": "251.32" }] }
```

Closes are strings with two decimals. Days the market was closed are left out.

## GET /v1/symbols

Free. Lists every symbol the API covers: `{ "symbols": ["AAPL", "ETH", "TSLA"] }`.

## Errors

| Status | `error` | Meaning |
| --- | --- | --- |
| 400 | `bad_period` | `from` is after `to`, or the period is longer than 366 days |
| 404 | `unknown_symbol` | The API does not cover the symbol |
| 429 | `slow_down` | Too many requests; wait for `retry-after` seconds |
