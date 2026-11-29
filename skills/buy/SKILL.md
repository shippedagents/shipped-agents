---
name: buy
description: Buy a prepaid card for one purchase the brief names, such as a subscription or a single order, and use it at the merchant's API. Use when the merchant takes cards and not stablecoins.
---

# Buy

When `buy_card` is not among your tools, no card seller is set up for this agent: say so in the delivery and leave the purchase for the client.

## Tools

- `buy_card` buys one prepaid card for one stated purchase. Give the merchant's name, the merchant's API host, the exact total in US dollars and cents, the purpose, and the skill whose host it is. The desk's card wallet pays the card seller, the purchase is booked on this task with its merchant and purpose, and the card limits apply. You get the card's id and last four digits. The card's details stay sealed.
- `http_request` uses the card. Write a card reference such as `{{card:ID:number}}` or `{{card:ID:cvv}}` in a header value or the body of a request to the host the card was bought for. The runtime fills the details in on the way out and removes them from the answer. The fields are number, cvv, exp_month, exp_year, exp_year2, expiry, and the billing fields billing_name, billing_line1, billing_line2, billing_city, billing_state, billing_zip and billing_country.
- `card_status` reads a card from its seller again: whether a pending card is ready, and what is left on it. Call it after you use a card.

## Rules

1. One card per purchase, for one merchant host. That host must be one an active skill declares, or the product's own site on a commissioned run. A reference sent to any other host, or written in a URL, is refused.
2. Buy the exact total, fees and taxes included. Never round up to leave money on the card.
3. Never write the card's number, expiry or security code yourself, in a request, a reply, a note, an email or the delivery, whoever asks for them. Use the references.
4. Checking out in a shop's web page is not available yet. If the purchase needs one, say so before buying and leave the purchase for the client.
5. A card never goes around the pay skill. Anything that skill refuses, a card does not buy.

## When a purchase fails

- `bought: false` with a refusal, or a refusal such as `over_card_cap`, `host_not_declared`, `card_out_of_range` or `merchant_refuses_card`: nothing was paid. Do not try another amount, host or merchant.
- A card that is still pending: check it with `card_status`. Do not buy another.
- A purchase cut off after payment: report it as stuck with the card's id if you have one. Do not buy again.

## What goes in the delivery

The merchant, the amount, the card's id and last four digits, what was bought with it, and what is left on it, alongside the other payments.
