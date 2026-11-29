# Orders API

`GET https://api.crm.example.com/v2/contacts/{id}/orders?limit=20`, with `authorization: Bearer <key>`.

| Field | Meaning |
| --- | --- |
| `id` | The order's id |
| `placedAt` | When it was placed, ISO 8601 |
| `total` | The total as a decimal string |
| `currency` | ISO 4217 code, such as `EUR` |
| `status` | `open`, `paid`, `refunded` or `cancelled` |

`limit` is 1 to 100. Orders come newest first. A contact with no orders answers `{ "orders": [] }`.

Errors: 401 when the key is missing or wrong, 404 when the contact id is unknown.
