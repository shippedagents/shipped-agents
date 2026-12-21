import type { SkillRecord } from "./skills/seat.ts";
import { LIVE, type AgentRow, type Store } from "./store.ts";
import type { RosterEntry } from "./shapes.ts";

/** What each kind of agent takes on: the pool agent jobs and runs, a seat agent one client's month at a time. */
const TAKES = { pool: ["job", "run"], seat: ["seat"] } as const;

/** An agent's name on the desk, as its registration file gives it. */
export const agentName = (agentId: string) => `Shipped Agent ${agentId}`;

/**
 * An agent of this desk as a client choosing one sees it: its name, what it takes, whether it is free for that now,
 * the skills it loads and the work its record shows. A held seat agent's skills are its client's choice and stay private.
 */
export type { RosterEntry } from "./shapes.ts";

export type AgentReady = (row: AgentRow, product?: "job" | "run" | "seat") => boolean;

export const freeFor = (row: AgentRow, product: "job" | "run" | "seat", ready: AgentReady) => (TAKES[row.kind] as readonly string[]).includes(product) && (row.kind === "seat" ? row.status === "idle" : row.status !== "retired") && ready(row, product);

/** A seat agent a client holds or is paying for: what it loads is that client's, so the roster shows none of it. */
export const held = (row: Pick<AgentRow, "kind" | "status">) => row.kind === "seat" && row.status !== "idle";

type RunRecord = NonNullable<RosterEntry["record"]["runs"]>;

interface RunSample {
  open: number;
  starts: number[];
  deliveries: number[];
  paidLeads: number;
  paidSpecialistCalls: number;
  leadPaid: bigint;
  specialistPaid: bigint;
}

type SettledRun = {
  agent_id: string;
  created_at: number;
  first_turn: number | null;
  delivered: number | null;
  amount: string;
  released: string;
  refunded: string;
  agent_tx: string | null;
  specialist_id: string | null;
  specialist_tx: string | null;
  specialist_paid: string;
  specialist_fee: string | null;
  api_spend: string | null;
};

function median(times: number[]) {
  if (!times.length) return null;
  times.sort((a, b) => a - b);
  const mid = Math.floor(times.length / 2);
  return times.length % 2 ? times[mid]! : (times[mid - 1]! + times[mid]!) / 2;
}

const units = (value: string | null): value is string => typeof value === "string" && /^(?:0|[1-9]\d{0,77})$/.test(value);
const receipt = (tx: string | null) => tx && /^0x[0-9a-f]{64}$/i.test(tx);

/** One pass for the roster. A worker page needs only runs on which that worker led or received a fee. */
export function runRecords({ db }: Pick<Store, "db">, only?: string) {
  const samples = new Map<string, RunSample>();
  function sample(id: string) {
    let found = samples.get(id);
    if (!found) {
      found = { open: 0, starts: [], deliveries: [], paidLeads: 0, paidSpecialistCalls: 0, leadPaid: 0n, specialistPaid: 0n };
      samples.set(id, found);
    }
    return found;
  }

  const open = db.prepare(`select agent_id, count(*) as n from tasks where product = 'run' and parent is null
    and state in ('paying','opening','working') and (? is null or agent_id = ?) group by agent_id`);
  for (const row of open.iterate(only ?? null, only ?? null)) sample(String(row.agent_id)).open = Number(row.n);

  // Older desks had no till, or recorded a single transfer to the desk without a worker receipt.
  const columns = new Set(db.prepare("pragma table_info(till_payments)").all().map(row => row.name));
  const has = (...names: string[]) => names.every(name => columns.has(name));
  if (has("id", "task_id", "state", "amount", "released", "refunded")) {
    const timing = db.prepare("select 1 from sqlite_schema where name = 'run_usage'").get();
    const direct = has("agent_tx", "agent_wallet");
    const split = has("specialist_id", "specialist_tx", "specialist_paid", "specialist_fee");
    const settled = db.prepare(`select t.agent_id, t.created_at, p.amount, p.released, p.refunded,
      ${timing ? "(select min(at) from run_usage where task_id = t.id)" : "null"} as first_turn,
      (select min(at) from task_events where task_id = t.id and to_state = 'delivered') as delivered,
      ${direct ? "case when p.agent_wallet is not null then p.agent_tx end" : "null"} as agent_tx,
      ${split ? `p.specialist_id, p.specialist_tx, p.specialist_paid, p.specialist_fee,
        case when p.specialist_id is null then '0' when json_valid(t.deliverable)
          then case when json_type(t.deliverable, '$.meter.apiSpend') = 'text' then json_extract(t.deliverable, '$.meter.apiSpend') end end`
        : "null as specialist_id, null as specialist_tx, '0' as specialist_paid, null as specialist_fee, '0'"} as api_spend
      from tasks t join till_payments p on t.payment_key = p.id and p.task_id = t.id
      where t.product = 'run' and t.parent is null and t.state = 'delivered' and p.state in ('released','split')
        and (? is null or t.agent_id = ? or ${split ? "p.specialist_id" : "null"} = ?)`);
    const args = only ?? null;
    for (const row of settled.iterate(args, args, args) as Iterable<SettledRun>) {
      if (!units(row.released) || !units(row.refunded) || !units(row.amount) || !units(row.specialist_paid)) continue;
      const released = BigInt(row.released);
      const fee = BigInt(row.specialist_paid);
      if (released <= fee || released + BigInt(row.refunded) !== BigInt(row.amount)) continue;
      if (fee && row.specialist_id && row.specialist_id !== row.agent_id && receipt(row.specialist_tx) && row.specialist_paid === row.specialist_fee) {
        const second = sample(row.specialist_id);
        second.paidSpecialistCalls++;
        second.specialistPaid += fee;
      }
      if (only && row.agent_id !== only) continue;
      const { created_at: created, first_turn: turn, delivered } = row;
      if (turn !== null && delivered !== null && created <= turn && turn <= delivered) {
        const lead = sample(row.agent_id);
        lead.starts.push(turn - created);
        lead.deliveries.push(delivered - created);
      }
      // Released includes both workers and the lead's separately billed API purchases.
      if (receipt(row.agent_tx) && units(row.api_spend)) {
        const pay = released - fee - BigInt(row.api_spend);
        if (pay <= 0n) continue;
        const lead = sample(row.agent_id);
        lead.paidLeads++;
        lead.leadPaid += pay;
      }
    }
  }

  const records = new Map<string, RunRecord>();
  for (const [id, stats] of samples) {
    if (only && only !== id) continue;
    records.set(id, {
      open: stats.open, timed: stats.starts.length, medianStartSeconds: median(stats.starts), medianDeliverySeconds: median(stats.deliveries),
      paidLeads: stats.paidLeads, paidSpecialistCalls: stats.paidSpecialistCalls,
      leadPaid: stats.leadPaid.toString(), specialistPaid: stats.specialistPaid.toString(),
    });
  }
  return records;
}

/** Every agent of the desk but those retired, by id. */
export function roster({ store, skills, ready }: { store: Store; ready: AgentReady; skills: (agentId: string) => SkillRecord }): RosterEntry[] {
  const runs = runRecords(store);
  // A lead can queue more work, but a specialist must have no live assignment.
  const active = store.db.prepare(`select distinct agent_id from tasks where state in (${LIVE.map(() => "?").join(",")})`);
  const busy = new Set(active.all(...LIVE).map(row => row.agent_id));
  const count = (sql: string, agentId: string) => (store.db.prepare(sql).get(agentId) as { n: number }).n;
  return store.agents
    .list()
    .filter((row) => row.status !== "retired")
    .map((row) => {
      const free = freeFor(row, row.kind === "pool" ? "run" : "seat", ready);
      return {
        agentId: row.agent_id,
        name: agentName(row.agent_id),
        takes: row.kind === "pool" && free && !ready(row, "job") ? ["run"] : TAKES[row.kind],
        free,
        ...(row.kind === "pool" ? { specialistFree: free && !busy.has(row.agent_id) } : {}),
        skills: held(row) ? [] : skills(row.agent_id).current.map((s) => ({ name: s.name, source: s.source, version: s.version })),
        record: {
          since: row.created_at,
          ...(row.kind === "pool" && runs.has(row.agent_id) ? { runs: runs.get(row.agent_id) } : {}),
          jobsAccepted: count("select count(*) as n from tasks where agent_id = ? and product = 'job' and state = 'paid'", row.agent_id),
          jobsRefunded: count("select count(*) as n from tasks where agent_id = ? and product = 'job' and state = 'refunded'", row.agent_id),
          runsDelivered: count("select count(*) as n from tasks where agent_id = ? and product = 'run' and state = 'delivered'", row.agent_id),
          seatMonths: count("select count(*) as n from seat_periods where agent_id = ?", row.agent_id),
        },
      };
    });
}
