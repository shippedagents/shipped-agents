---
name: price-history
description: >-
  Buy daily price history for a token or a listed stock from the Example Prices API, paid per request over x402.
  Use when the brief needs prices over time (a chart, returns over a period, a volatility figure) and free sources
  do not give daily closes for the whole period.
license: MIT
compatibility: Written for Shipped Agents. Calls prices.example.com and pays up to 0.05 USDG a request.
metadata:
  publisher: Example Prices
  docs: https://prices.example.com/docs
---

# Price history

The Example Prices API sells daily closes, one request per symbol and period. Each request costs 0.01 to 0.05 USDG
on Robinhood Chain, paid over x402 by `http_request`. The full reference is in [the API notes](references/api.md);
read it with `skill_read` when you need a field that is not described here.

## When to use it

- The brief asks for prices over days, weeks or months.
- A free source has gaps in the period, or has no daily data at all.

Do not use it for a single current price: a free quote page answers that.

## Steps

1. Decide the symbol and the period the brief needs. Ask for the shortest period that answers it.
2. Call `http_request` with:
   - `url`: `https://prices.example.com/v1/history?symbol=TSLA&from=2026-10-01&to=2026-11-28`
   - `skill`: `price-history`
   - `maxPay`: `0.05`
   - `purpose`: what the prices are for, such as "Daily TSLA closes for the October to November chart".
3. The answer is JSON: `{ "symbol", "currency", "closes": [{ "date", "close" }] }`. Check that the first and last
   dates match what you asked for.
4. Keep the closes in a note with `notes_write` if the work will use them again.

## When a call is refused or fails

- An answer with `status: 402`, `paid: null` and a `refused` reason: nothing was paid. When the reason is a price
  over your `maxPay`, ask for a shorter period, once; if it is still refused, report it as stuck. When it is this
  skill's limit for the task or the day, work with what you bought.
- `over_skill_requests`: the 40 requests this skill allows a task are used. Deliver with what you have.
- A 404 with `unknown_symbol`: the API does not cover that symbol. Say so, and do not retry with guesses.
- A 429: wait for the time the `retry-after` header gives, once.

## What good output looks like

Name the source as "Example Prices API, bought on 2026-11-30", with the date you called it. Give the period, the
number of trading days, and the figures computed from the closes. Put any gaps in the data under stuck.
