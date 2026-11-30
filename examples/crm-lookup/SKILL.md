---
name: crm-lookup
description: >-
  Look up the client's customers and their recent orders in the client's own CRM, through its MCP server and its
  REST API. Use when the brief names a customer, an account or an order, or asks who to follow up with.
license: Proprietary
compatibility: Written for Shipped Agents seats. Needs the CRM_MCP_TOKEN and CRM_API_KEY secrets stored for this skill.
---

# CRM lookup

The client's CRM is reached two ways. Both need secrets the client stores for this skill; you never see their values.

- Its MCP server, `crm`, has two tools you may call directly: `search_contacts` and `get_contact`.
- Its REST API at `https://api.crm.example.com` serves orders. The field list is in
  [the orders reference](references/orders.md).

## Finding a customer

1. Call the MCP tool `search_contacts` with the name or the email the brief gives.
2. Pick the one match that fits the brief. When several fit, list them in the delivery and ask the client which one
   they meant, instead of guessing.
3. Call `get_contact` with its id for the account owner, the plan and the last contact date.

## Reading orders

Call `http_request` with:

- `url`: `https://api.crm.example.com/v2/contacts/{id}/orders?limit=20`
- `skill`: `crm-lookup`
- `headers`: `{ "authorization": "Bearer {{secret:CRM_API_KEY}}" }`
- `purpose`: why the orders are needed, such as "Last orders of the customer named in the brief".

The runtime fills in the key on the way to `api.crm.example.com` and nowhere else. Never put
`{{secret:CRM_API_KEY}}` in a URL or a body: the runtime refuses both.

## When a call is refused or fails

- `secret_missing`: the client has not stored the secret yet. Report it as stuck and name the secret.
- `secret_unreadable`: the stored secret can no longer be opened. Report it as stuck and name the secret, so the
  client stores it again.
- A 401 from the API: the stored key is wrong or expired. Report it as stuck. Do not retry.
- An MCP server that is not connected: the client has not stored CRM_MCP_TOKEN. Report it as stuck.

## What good output looks like

The customer's name and account id, the owner, the plan, the last contact date and the last orders with dates and
totals, then what the brief asked for. Quote only the fields the brief needs. Customer data stays with the client:
never put it in a note for another task, an email to anyone else or a public delivery.
