import type { SkillRecord } from "./skills/seat.ts";
import type { AgentRow, Store } from "./store.ts";

/** What each kind of agent takes on: the pool agent jobs and runs, a seat agent one client's month at a time. */
const TAKES = { pool: ["job", "run"], seat: ["seat"] } as const;

/** An agent's name on the desk, as its registration file gives it. */
export const agentName = (agentId: string) => `Shipped Agent ${agentId}`;

/**
 * An agent of this desk as a client choosing one sees it: its name, what it takes, whether it is free for that now,
 * the skills it loads, and the work its record shows. Everything here is public on the agent's record already, but
 * for a held seat agent's skills, which are left out: they are its client's choice.
 */
export interface RosterEntry {
  agentId: string;
  name: string;
  takes: readonly ("job" | "run" | "seat")[];
  /** A seat agent no client holds or is paying for, or the pool agent while it takes work. */
  free: boolean;
  /** What it loads now; none for a seat agent a client holds, whose skills are that client's choice and not shown here. */
  skills: { name: string; source: string; version: string }[];
  record: {
    /** When the desk made the agent, in unix seconds. */
    since: number;
    /** Jobs whose reviewer accepted the work, so the agent was paid. */
    jobsAccepted: number;
    /** Jobs that ended refunded: rejected, given up, or left without a ruling. */
    jobsRefunded: number;
    /** Commissioned runs whose report was delivered. */
    runsDelivered: number;
    /** Seat months clients paid for, renewals included. */
    seatMonths: number;
  };
}

/**
 * Whether an agent can take `product` now. Only once its registration has finished, which its evidence marks: until then
 * the registry may not name the desk as its provider yet, and an engagement with it is refused on chain.
 */
export const freeFor = (row: Pick<AgentRow, "kind" | "status" | "evidence">, product: "job" | "run" | "seat") => row.evidence !== null && (TAKES[row.kind] as readonly string[]).includes(product) && (row.kind === "seat" ? row.status === "idle" : row.status !== "retired");

/** A seat agent a client holds or is paying for: what it loads is that client's, so the roster shows none of it. */
export const held = (row: Pick<AgentRow, "kind" | "status">) => row.kind === "seat" && row.status !== "idle";

/** Every agent of the desk but those retired, by id. */
export function roster({ store, skills }: { store: Store; skills: (agentId: string) => SkillRecord }): RosterEntry[] {
  const count = (sql: string, agentId: string) => (store.db.prepare(sql).get(agentId) as { n: number }).n;
  return store.agents
    .list()
    .filter((row) => row.status !== "retired")
    .map((row) => ({
      agentId: row.agent_id,
      name: agentName(row.agent_id),
      takes: TAKES[row.kind],
      free: freeFor(row, TAKES[row.kind][0]),
      skills: held(row) ? [] : skills(row.agent_id).current.map((s) => ({ name: s.name, source: s.source, version: s.version })),
      record: {
        since: row.created_at,
        jobsAccepted: count("select count(*) as n from tasks where agent_id = ? and product = 'job' and state = 'paid'", row.agent_id),
        jobsRefunded: count("select count(*) as n from tasks where agent_id = ? and product = 'job' and state = 'refunded'", row.agent_id),
        runsDelivered: count("select count(*) as n from tasks where agent_id = ? and product = 'run' and state = 'delivered'", row.agent_id),
        seatMonths: count("select count(*) as n from seat_periods where agent_id = ?", row.agent_id),
      },
    }));
}
