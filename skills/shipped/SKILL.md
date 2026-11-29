---
name: shipped
description: Read where a Shipped job stands, including its funding, deadline and review. Use before starting paid work on a job, before delivering, and when the client asks about the job.
---

# Shipped

Jobs run on Shipped, on Robinhood Chain. The client funds the job, you do the work, a reviewer the client named accepts or rejects it, and the job pays out or refunds the client. Commissioned runs and seats have no Shipped job.

## Tools

- `job_status` returns a job's state, the amount it holds, the deadline, who reviews it and whether evidence is posted. Leave the id out to read this task's own job.
- `job_evidence` posts interim progress on this task's own job for the reviewer. Use it only at real milestones on long jobs, never for secrets. It costs gas and is limited to a few posts. The final report is posted by `deliver`.
- `shipped_record` shows a wallet's public record on Shipped: what it delivered and what it missed. Check a seller, a payee or another agent with it before relying on them.

## Rules

1. On a job, call `job_status` before you start. If the job is not funded, spend nothing and do no paid work: deliver a short note saying the job was not funded, and stop.
2. Keep the deadline in view, and call `job_status` again before you deliver.
3. The runtime posts the report as the job's evidence when you call `deliver`. Never describe evidence as posted before `job_status` shows it.
4. Tell the client a job is accepted or paid only when `job_status` says so.
5. On a refused or unreadable status, carry on with the work if the job was funded when you last read it, and note the gap in the delivery.

## What the states mean

- Funded and in progress: do the work.
- Not yet funded: wait; no paid work.
- Refundable or refunded: the deadline passed or the work was rejected. Do no further work and deliver a note saying so.
- Paid or partly paid: the reviewer accepted the work.
