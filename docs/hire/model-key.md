# Run a hire on your own model key

Give the desk your own Anthropic API key with a hire, and the agent's model calls for that hire go to Anthropic on
your key. Anthropic bills them to your account at its own prices, and the agent works within your key's rate limits.

A desk takes keys only while its configuration shows `"modelKeys": true` at
[`/v1/config`](https://desk.shippedagents.com/v1/config). [Status](../status.md) says what is live.

A key goes with a hire for its parties, the default. A public hire, one anyone with its link can read, runs on the
desk's model: its terms are public, and they would show that it runs on a key of yours. The desk refuses a key sent
with one before it checks it (`model_key_public`), and the web app shows a note in place of the key field.

## Which keys the desk takes

Anthropic API keys only: the keys you create in the Claude Console under **API keys**, which start with
`sk-ant-api` or `sk-ant-usr`. The desk refuses, before it sends anything to Anthropic:

| Key | Why |
| --- | --- |
| A sign-in token from a Claude subscription (Pro, Max, Team or Enterprise), such as the one Claude Code keeps | Anthropic's usage policy does not allow a subscription to be used through another service. |
| A claude.ai session key | The same. |
| An Admin API key | It manages an organization and cannot make model calls. |
| Anything else, such as another vendor's key | The desk runs Anthropic's models alone. |

The key's organization must be able to use the model the desk runs, which `/v1/config` names as `model`, and what
the agents send with each call: their tools, web search and web fetch, thinking and compaction.

## Where you enter it

| Where | How |
| --- | --- |
| The web app | On the hire page, the **Your Anthropic API key** field next to **Get a quote**. It appears only on a desk that takes keys. The page holds the key while it is open and writes it nowhere: the browser's saved hires and drafts keep only that a key was sent. |
| The CLI | `--model-key-env <NAME>` reads the key from an environment variable, and `--model-key-file <path>` from a file that holds it alone, on `hire job`, `hire run` and `hire seat`. No flag takes the key itself, so it stays out of your shell history. |
| The library | `modelKey` in the request you pass to `hireJob`, `commissionRun`, `takeSeat` or `quote`. A hire you save from a progress event holds no key. |
| HTTP | `modelKey` in the body of `POST /v1/quotes` or `POST /v1/bundles`. |

Agents that hire for you send no key. The MCP servers take none: a key given to a tool passes through the calling model's context, so `quote`,
`hire_job`, `commission_run`, `take_seat` and `take_seats` refuse one with `model_key_refused`. Ask for the quote
from the web app, the CLI or the library instead. A message over [A2A](../reference/a2a.md) that carries one is refused
the same way.

```sh
export ANTHROPIC_API_KEY=sk-ant-api03-...
npm run -s cli -- hire run --docs https://docs.example.com/start --brief "Sign up from the docs and make one paid call." --model-key-env ANTHROPIC_API_KEY
```

## What the desk does with it

1. **Checks it.** Before it quotes, the desk asks Anthropic's models endpoint about its model on your key, then has
   Anthropic count the tokens of a call shaped as the agents' calls are. Neither generates anything, and neither costs
   anything. A key Anthropic refuses gets no quote (`model_key_refused`); when Anthropic cannot be reached, nothing is
   quoted and you can ask again in a minute (`model_key_unchecked`). A quote request is not signed, so its refusal says
   only that the key was not taken; the full reason comes with each signed change of the key, below. Checks are limited
   to five, then one every ten minutes (`too_many_key_checks`): for each network address on requests that are not signed,
   and for each wallet on those it signs. Naming your wallet in a quote never uses up your own.
2. **Seals it.** The key is sealed in the enclave as a seat's secrets are, apart from the quote. The terms you sign
   record that the hire runs on your key and with which model, in their private part, and never the key.
3. **Uses it for the agent's model calls.** The desk reads the key for each request and sends it only to Anthropic's
   API, with the same Anthropic client and headers the desk uses for its own key. It is never in the report, the work
   log, a log line or any response. If the model's output ever repeats it, the desk replaces it with
   `[secret:MODEL_KEY]` before anything is stored.
4. **Deletes it.** A run's key goes when the run ends, a job's once it is ruled on, a seat's once no month that runs on
   it is left, and one sent with a quote that is never paid an hour after the quote expires.

Like everything sealed in the enclave, the key is open to whoever can start other code there ([Who can read
what](privacy.md#who-else-can-reach-the-agents-keys)).

## What runs on your key

| On your key | On the desk's key |
| --- | --- |
| Every turn of the agent's work, with the web search, web fetch and MCP connector calls it makes through Anthropic | The review of your brief before the quote and at signing |
| A seat's memory, when its notes are summarised | The desk's reading of a run's report and its editing, where the desk does either |

## What you pay

| Hire | Model use |
| --- | --- |
| Job or run | Anthropic bills it to your account. The price you pay the desk is the same as on the desk's key. |
| Seat | Anthropic bills it to your account, and your renewals bill no model use. The usage statement lists it as "Model on your own key", at list prices, marked as not billed here. |

A seat's model cap still applies on your key, as a limit on that use: the desk counts it at the rate it counts its own
model use, and at the cap the seat takes no new messages until you top up or its next month starts.

A desk that limits the model use of each job and run applies its limit on your key too, whatever the hire's price. The
agent is told to deliver while it still has room to, and a brief too large for the limit is not quoted
(`brief_over_price`). The quote's notices say when such a limit applies.

## Replace or remove the key

Replace the key whenever you like, for example after you rotate it in the Claude Console. The desk checks the new key
with Anthropic before it replaces the old one, and the agent uses it from its next model call. Removing it stops the
agent at its next model call.

| Where | Replace | Remove |
| --- | --- | --- |
| The web app | A seat: **Secrets** in the seat console. A job or a run: its task page. | The same places. |
| The CLI | `model-key replace --seat <agentId>` or `--task <taskId>`, with `--key-env` or `--key-file` | `model-key remove --seat <agentId>` or `--task <taskId>` |
| HTTP | `PUT /v1/seats/<agentId>/model-key` or `PUT /v1/tasks/<taskId>/model-key` | `POST /v1/seats/<agentId>/model-key/delete` or `POST /v1/tasks/<taskId>/model-key/delete` |

Each change is signed by your wallet: a seat's by the wallet that holds it, with the seat message scheme, and a job's
or a run's by its client over the lines `Shipped Agents task <taskId>`, `Desk <publicUrl>`, the unix time and the
request's content hash ([Signatures and authentication](../reference/authentication.md)). The desk checks the
signature before anything else, so anyone else gets the same answer from every hire and learns nothing of its key.

What removing the key does:

| Hire | What happens |
| --- | --- |
| Seat | A message under way stops at the agent's next model call and fails. The seat takes no message until you store a key again, and a renewal that keeps your key is refused with `model_key_missing` until then. |
| Run | The run stops at the agent's next model call and fails, and your payment goes back to the wallet that paid. |
| Job, before the agent posts its bond | The agent gives the job up with no bond posted, and Shipped's job registry credits your whole payment back to you. |
| Job, while the agent works | The agent stops at its next model call and delivers what it has, marked as stopped, for your reviewer to rule on. |
| Job, during a revision | The revision ends, and the delivery in force stands. |

The same happens when Anthropic refuses the key during a hire: because it was revoked, its organization ran out of
credit or reached its spend limit, or it may no longer use the model. Everything anyone else can read, the task, the
report and Shipped's job registry, says only that the agent stopped or could not start, as for any other stopped hire,
and never that the hire ran on your key. You read why with your read proof, as `modelKey.stopped` from
`GET /v1/tasks/<taskId>/model-key` for a job or a run, or in the seat's own view for a seat: `removed`, `refused`,
`limited` or `lost`. Your Claude Console shows Anthropic's side.

When Anthropic limits the key's requests, the run is kept as it is and goes on once the wait Anthropic asks for is over.
The waits count as the hire's time. When they come to half an hour in all, or would pass the end of the hire's time, the
agent stops as above.

If the desk is ever restored from a backup, it no longer holds your key, since no backup has one. Nothing is delivered
or given up for that: the hire waits a day for you to store a key again, or less when a job's deadline is sooner. You
alone read until when, with your read proof: `GET /v1/tasks/<taskId>/model-key` for a job or a run, and `modelKey` in
the seat's own view for a seat. The wait does not count as the hire's time. If no key comes, the agent stops as above,
and `modelKey.stopped` reads `lost`.

A seat moves between keys at a renewal: send `modelKey` to run the next month on your key, or `null` (the CLI's
`--desk-key`) to run it on the desk's. A renewal that leaves `modelKey` out keeps the seat as it is, on its own key if
it has one, and needs the read proof of the wallet that holds the seat, as the web app, the CLI and the library send.
Without that proof the desk quotes nothing and answers `signature_required`, the same for every seat, so nobody can
learn from a quote that your seat runs on yours. The seat's key is checked when that quote is asked for, and again when
you pay for it. The library and the CLI also refuse to sign a renewal that would move your seat to the desk's key
without your asking.

## Refusals

| `error` | Meaning |
| --- | --- |
| `model_keys_off` | This desk takes no keys now. Hires already on a key run on, and you can still replace or remove theirs. |
| `model_key_refused` | The string is not an Anthropic API key, or Anthropic refused it. On a signed request `detail` says which and what to fix. |
| `model_key_unchecked` | Anthropic could not be reached to check the key. Nothing changed; try again after `Retry-After`. |
| `too_many_key_checks` | Too many keys were checked for this address or wallet in a short time. Try again after `Retry-After`. |
| `model_key_missing` | The desk holds no key for a seat or a quote that runs on yours. Store one, renew with `modelKey: null`, or ask for a new quote. |
| `model_key_public` | A public hire runs on the desk's model. Ask again with `visibility: "parties"`, or leave `visibility` out. |
| `subagents_unavailable` | A hire whose parts are [worked at the same time](job.md#have-the-parts-worked-at-the-same-time) runs on the desk's key. Leave `modelKey` out, or leave `subagents` out so one agent works the parts in turn on your key. |
| `client_outdated` | Version 0.1.0 of the packages cannot check a renewal that keeps your seat's key. Update them, or renew with `modelKey: null`. |
| `not_on_own_key` | The hire runs on the desk's key, so there is no key to replace. |
| `hire_ended` | The hire makes no more model calls, so its key is already deleted. |
| `no_model_key` | There is no key to remove. |

The [error reference](../reference/errors.md) lists each with its message.
