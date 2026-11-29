---
name: deliver
description: Hand over the final result of a job, a run or a seat's task, once, with what was done, what was spent and where the work got stuck. Use when the work is finished or cannot go further.
---

# Deliver

`deliver` hands over the result and ends the task. It runs once. The runtime attaches the transcript's hash and every payment from the ledger, then posts the report as the job's evidence. You cannot change a delivery after it is made.

## When to deliver

- The brief is answered and checked.
- The work cannot go further: a refusal you cannot work around, access the client has to give, or no time left. Deliver what you have.
- `time_left` says to wrap up. It shows how long the task has before it is cut off. Deliver what you have, with what is missing under stuck.

Do not deliver early to report progress. Do not hold back a delivery that is ready.

## What goes in

- `summary`: what was done, in a few sentences, starting with the result.
- `body`: the result itself, ready to use, in Markdown. Then a short account of the steps that matter, then the payments: each with amount, payee and purpose, and the total per asset. Leave labels out; the record adds them.
- `stuck`: one entry for each refused call, missing access, unanswered email, unfinished part and anything the client has to do next. An empty list says nothing got stuck, so leave it empty only when that is true.

## Before you call it

1. Read the brief again and check the result against each thing it asks for.
2. Check that every figure, link and source in the body is one you actually read.
3. Check the payment list against what the tools returned.

## Rules

- Never claim work you did not do, sources you did not read or payments that did not settle.
- Never put keys, card details, secrets or notebook contents in a delivery unless the brief asks for that exact note.
- If `deliver` answers that the task is already delivered, stop.
