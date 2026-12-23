import type { ComponentChildren } from "preact";
import type { RosterEntry } from "../../src/roster.ts";
import type { Capacity } from "../../src/shapes.ts";
import type { Build } from "../console.ts";
import type { Product } from "../routes.ts";
import type { PartForm } from "../hire.ts";
import type { StepProps } from "./console.tsx";
import {
  COUNCIL_MIN_FEE, LEGEND, LIMITS, Button, Field, Fragment, bondLine, capAmount, capsOf, chainName, councilShort, dateTime,
  described, dueNow, formatUnits, fromLocalInput, jobMinimum, jobPrice, offersSpecialists, oneOff, partsAllowed, plural, presetDeadline, href, relative, specialistFee, span,
  roomy, spread, taskApiMax, taskBudget, toLocalInput, together, unitsOf, usdg, useApp, useEffect, useRef, useState, DeskRefusal, withParts,
} from "./terms-host.ts";

const elapsed = (seconds: number) => seconds < 60 ? `${seconds}s` : span(seconds);

function AgentRecord({ agent }: { agent: RosterEntry }) {
  const { record, takes } = agent;
  const r = record.runs;
  if (takes.includes("seat")) return <span class="muted mono">{plural(record.seatMonths, "seat month")} on its record</span>;
  return (
    <span class="stack-sm muted mono">
      <span>{plural(record.jobsAccepted, "job")} accepted, {plural(record.runsDelivered, "run")} delivered{r && <> · {plural(r.open, "open lead run")}</>}</span>
      {r && r.timed > 0 && r.medianStartSeconds !== null && r.medianDeliverySeconds !== null && (
        <span>Median from request to first model call {elapsed(r.medianStartSeconds)}, to delivery {elapsed(r.medianDeliverySeconds)} ({plural(r.timed, "lead run")})</span>
      )}
      {r && r.paidLeads > 0 && <span>{usdg(r.leadPaid)} paid for {plural(r.paidLeads, "lead run")}, excluding API reimbursements</span>}
      {r && r.paidSpecialistCalls > 0 && <span>{usdg(r.specialistPaid)} paid for {plural(r.paidSpecialistCalls, "specialist assignment")}</span>}
    </span>
  );
}

/** The desk's free agents for the product, to choose one by name, skills and record, or to leave the choice to the desk. */
export function AgentChoice({ product, specialist, chosen, onChoose, locked }: { product: Product; specialist?: string; chosen: string | null; onChoose: (agent: string | null) => void; locked: boolean }) {
  const { anon } = useApp();
  const [agents, setAgents] = useState<RosterEntry[] | null>(null);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(10);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    anon.roster().then(
      (r) => live && setAgents(r.agents),
      () => live && setFailed(true),
    );
    return () => {
      live = false;
    };
  }, [anon]);
  const free = (agents ?? []).filter((a) => a.free && a.takes.includes(product) && a.agentId !== specialist);
  const gone = chosen !== null && agents !== null && !free.some((a) => a.agentId === chosen);
  const matches = free.length <= 10 ? free : free.filter((a) => [a.agentId, a.name, ...a.skills.map((s) => s.name)].some((s) => s.toLowerCase().includes(query)));
  const visible = matches.slice(0, limit);
  const selected = free.find((a) => a.agentId === chosen);
  if (selected && !visible.includes(selected)) visible.unshift(selected);
  return (
    <fieldset disabled={locked} class="stack-sm">
      <legend>{specialist ? "Lead agent" : "The agent"}</legend>
      {free.length > 10 && (
        <label>Find an agent by name, id or skill ({matches.length} of {free.length})
          <input type="search" value={query} onInput={(e) => { setQuery(e.currentTarget.value.toLowerCase()); setLimit(10); }} />
        </label>
      )}
      <div class="choices">
        <label class="choice">
          <input type="radio" name="c-agent" checked={chosen === null} onChange={() => onChoose(null)} />
          <strong>Any free agent</strong>
          <span class="muted">The desk quotes one that is free when you ask.</span>
        </label>
        {visible.map((a) => (
          <label key={a.agentId} class="choice">
            <input type="radio" name="c-agent" checked={chosen === a.agentId} onChange={() => onChoose(a.agentId)} />
            <strong>{a.name}</strong>
            <span class="muted">{a.skills.length ? `Loads ${a.skills.map((k) => k.name).join(", ")}` : "Loads no skills yet"}</span>
            <AgentRecord agent={a} />
          </label>
        ))}
      </div>
      {matches.length > limit && <button type="button" class="btn" onClick={() => setLimit(limit + 10)}>Show more agents</button>}
      {agents === null && !failed && <p class="field-hint">Reading the desk's agents.</p>}
      {failed && <p class="field-hint">The roster could not be read. Choose any free agent or try again later.</p>}
      {agents !== null && free.length === 0 && <p class="field-hint">No agent is free for this now. The quote says when to ask again.</p>}
      {gone && <p class="field-hint">Agent {chosen} is unavailable for this role. Choose a different agent.</p>}
      <p class="field-hint">
        Each agent's record is public: <a href={href.agents()}>the agents on the record</a>.
      </p>
    </fieldset>
  );
}

const usdgPlain = (units: string) => formatUnits(BigInt(units), 6);

/** A long list of parts folds to one line, so a hundred of them do not stand between the price and the rest of the step. */
function FoldedParts({ n, children }: { n: number; children: ComponentChildren }) {
  if (n <= 10) return <>{children}</>;
  return (
    <details class="fold">
      <summary>Titles and briefs of the {n} parts</summary>
      {children}
    </details>
  );
}

/**
 * How the hire is split. One part is an ordinary hire; more parts stay one job with one reviewer and one bond, and the
 * agent delivers one report with a section for each. The line under it says how many agents can take it now.
 */
function HireParts({ job, set, err, most, atOnce, partMin }: { job: Build["job"]; set: (job: Build["job"]) => void; err: StepProps["err"]; most: number; atOnce: number | null; partMin: string }) {
  const { anon, config } = useApp();
  const [capacity, setCapacity] = useState<Capacity | null>(null);
  const amount = job.amount.trim();
  const total = unitsOf(amount);
  const inRange = total !== null && total >= BigInt(jobMinimum(config)) && total <= BigInt(config.prices.jobMax);
  const retryAt = useRef(0);
  useEffect(() => {
    setCapacity(null);
    if (!inRange) return;
    let live = true;
    let pending = false;
    let timer: ReturnType<typeof setTimeout>;
    function schedule(delay: number) {
      clearTimeout(timer);
      if (live && !pending && !document.hidden) timer = setTimeout(read, Math.max(delay, retryAt.current - Date.now()));
    }
    async function read() {
      pending = true;
      try {
        const result = await anon.capacity(amount);
        if (live && !document.hidden) setCapacity(result);
      } catch (error) {
        if (error instanceof DeskRefusal && error.retryAfter) retryAt.current = Date.now() + error.retryAfter * 1000;
        if (live) setCapacity(null);
      } finally {
        pending = false;
        schedule(15_000);
      }
    }
    const onVisible = () => {
      if (document.hidden) setCapacity(null);
      schedule(0);
    };
    schedule(400);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [anon, amount, inRange]);
  const n = job.parts.length;
  const sizes = (atOnce === null ? [1, 2, 3, 5, 10] : [1, 2, 5, 10, 25, 50, 100]).filter((k) => k <= most);
  return (
    <fieldset class="stack-sm">
      <legend>Parts</legend>
      <p class="field-hint">
        Split the work into up to {most} parts of at least {usdg(partMin)} each. You sign and fund once. {atOnce === null ? "One agent works every part." : `Each part is worked by a subagent of its own, up to ${atOnce} at the same time across the desk. One agent certifies them and answers for the whole hire.`}
      </p>
      <div class="presets" role="group" aria-label="Number of parts">
        {sizes.map((k) => (
          <Button key={k} size="sm" aria-pressed={n === k} onClick={() => set(withParts(job, k))}>
            {k === 1 ? "One part" : `${k} parts`}
          </Button>
        ))}
        {n < most && <Button size="sm" onClick={() => set(withParts(job, n + 1))}>Add a part</Button>}
      </div>
      {n > 1 && (
        <>
          <div class="choices" data-cols="2" role="radiogroup" aria-label="How the price is split">
            <label class="choice">
              <input type="radio" name="c-split" checked={job.split === "equal"} onChange={() => set(spread({ ...job, split: "equal" }))} />
              <strong>Equal shares</strong>
              <span class="muted">Each part gets the same share of the price.</span>
            </label>
            <label class="choice">
              <input type="radio" name="c-split" checked={job.split === "custom"} onChange={() => set({ ...job, split: "custom" })} />
              <strong>Your own shares</strong>
              <span class="muted">You set each part's share. They add up to the price.</span>
            </label>
          </div>
          {err("parts") && <p class="field-error" role="alert">{err("parts")}</p>}
          <FoldedParts n={n}>
          <ol class="stack-sm">
            {job.parts.map((part, i) => {
              const put = (patch: Partial<PartForm>) => set({ ...job, parts: job.parts.map((p, k) => (k === i ? { ...p, ...patch } : p)) });
              return (
                <li key={i} class="stack-sm">
                  <Field id={`c-part${i}`} label={`Part ${i + 1}`} hint={job.split === "equal" ? "An equal share of the price." : "This part's share of the price."} error={err(`part${i}`)}>
                    <div class="input-suffix">
                      <input type="text" inputMode="decimal" class="mono" {...described(`c-part${i}`, { hint: true, error: err(`part${i}`) })} value={part.amount} readOnly={job.split === "equal"} onInput={(e) => put({ amount: e.currentTarget.value.replace(",", ".") })} autoComplete="off" />
                      <span>USDG</span>
                    </div>
                  </Field>
                  <Field id={`c-part${i}-title`} label="Title" hint="Optional. The hire's title without one." error={err(`part${i}Title`)}>
                    <input type="text" {...described(`c-part${i}-title`, { hint: true, error: err(`part${i}Title`) })} value={part.title} maxLength={LIMITS.title[1]} onInput={(e) => put({ title: e.currentTarget.value })} autoComplete="off" />
                  </Field>
                  <Field id={`c-part${i}-brief`} label="Brief" hint="Optional. What this part delivers. The agent works from the hire's brief without one." error={err(`part${i}Brief`)}>
                    <textarea rows={3} {...described(`c-part${i}-brief`, { hint: true, error: err(`part${i}Brief`) })} value={part.brief} maxLength={LIMITS.brief[1]} onInput={(e) => put({ brief: e.currentTarget.value })} />
                  </Field>
                  {n > 1 && (
                    <Button size="sm" onClick={() => set(spread({ ...job, parts: job.parts.filter((_, k) => k !== i) }))}>
                      Remove part {i + 1}
                    </Button>
                  )}
                </li>
              );
            })}
          </ol>
          </FoldedParts>
        </>
      )}
      {inRange && capacity && capacity.amount === String(total) && (
        <p class="field-hint" aria-live="polite">
          {capacity.agents === 0
            ? `No agent can take a hire of ${usdg(capacity.amount)} right now. Availability updates automatically. Nothing is queued.`
            : `${plural(capacity.agents, "agent")} of this desk's ${capacity.of} can take a hire of ${usdg(capacity.amount)} now.`}
        </p>
      )}
    </fieldset>
  );
}

function SpecialistFields({ build, update, err, pool }: StepProps & { pool: RosterEntry[] | null }) {
  const { config } = useApp();
  const run = build.run;
  const specialist = run.specialist;
  const offered = offersSpecialists(config.runMeter);
  if (!offered && !specialist) return null;
  const enable = (on: boolean) => update({ run: { ...run, specialist: on ? { agent: "", fee: "", brief: "" } : undefined } });
  const put = (patch: Partial<NonNullable<typeof specialist>>) => {
    if (specialist) update({ run: { ...run, specialist: { ...specialist, ...patch } } });
  };
  const choices = pool?.filter((a) => a.agentId !== build.agent && a.specialistFree !== false) ?? [];
  const selected = choices.find((a) => a.agentId === specialist?.agent);
  const total = dueNow(build, config, null).units;
  const fee = specialist && specialistFee(specialist.fee);
  const api = unitsOf(run.apiBudget?.trim() || "0");
  return (
    <fieldset class="stack-sm">
      <legend>Optional specialist</legend>
      <label class="check-row">
        <input type="checkbox" checked={!!specialist} disabled={build.workroom && !specialist} onChange={(e) => enable(e.currentTarget.checked)} />
        <span>Allow the lead to hire one specialist</span>
      </label>
      {build.workroom && <p class="field-hint">Turn off the workroom under Brief to add a specialist.</p>}
      {specialist && (
        <>
          <p>The lead can ask this agent once, only for the brief below. You get the fee back if the lead skips the specialist. The desk controls both wallets.</p>
          <Field id="c-specialist" label="Specialist" hint={build.agent ? `Agent ${build.agent} is the lead.` : "The desk picks a different agent as lead."} error={err("specialist")}>
            <select {...described("c-specialist", { hint: true, error: err("specialist") })} value={specialist.agent} onChange={(e) => put({ agent: e.currentTarget.value })}>
              <option value="">Choose an available agent</option>
              {specialist.agent && !selected && <option value={specialist.agent} disabled>Agent {specialist.agent}</option>}
              {choices.map((a) => <option key={a.agentId} value={a.agentId}>{a.name}</option>)}
            </select>
          </Field>
          {pool === null && offered && <p role="status">Reading available agents…</p>}
          {pool && (pool.length < 2 || !choices.length) && <p class="field-hint">You need a lead and a separate specialist with no active assignments. Remove the specialist or try again later.</p>}
          {selected && <AgentRecord agent={selected} />}
          <Field id="c-specialistBrief" label="Specialist brief" hint="Write the exact task this agent may receive. Include what to check and what to return." count={{ n: specialist.brief.trim().length, max: LIMITS.brief[1] }} error={err("specialistBrief")}>
            <textarea rows={4} {...described("c-specialistBrief", { hint: true, error: err("specialistBrief") })} value={specialist.brief} maxLength={LIMITS.brief[1]} onInput={(e) => put({ brief: e.currentTarget.value })} />
          </Field>
          <Field id="c-specialistFee" label="Specialist fee in USDG" hint="A fixed fee for the specialist’s delivery." error={err("specialistFee")}>
            <input type="text" inputMode="decimal" maxLength={19} {...described("c-specialistFee", { hint: true, error: err("specialistFee") })} value={specialist.fee} onInput={(e) => put({ fee: e.currentTarget.value })} />
          </Field>
          {total !== null && fee && api !== null && (
            <dl class="terms" aria-label="Prepaid breakdown">
              <dt>Lead time</dt><dd>{usdg(total - fee - api)}</dd>
              <dt>Specialist fee</dt><dd>{usdg(fee)}</dd>
              <dt>API allowance</dt><dd>{usdg(api)}</dd>
              <dt>Total prepaid limit</dt><dd><strong>{usdg(total)}</strong></dd>
            </dl>
          )}
          <p class="field-hint">The API allowance is added to the time price with a specialist. Unused minutes and API funds come back on delivery.</p>
        </>
      )}
    </fieldset>
  );
}

export function TermsFields({ build, update, locked, err, now, pool }: StepProps & { now: number; pool: RosterEntry[] | null }) {
  const { config } = useApp();
  if (build.product === null) return <p class="muted">The terms follow from the engagement. Choose one under Engagement first.</p>;
  if (build.product === "seat") {
    return (
      <div class="stack-sm">
        {build.renew ? (
          <p>This renews seat {build.renew}. The renewal quote bills next month's fee and the usage since your last bill, which the seat's usage statement itemises. The new month starts when the current one ends.</p>
        ) : (
          <p>The seat runs for a month from the moment it opens. Nothing renews by itself: it continues only if you pay a renewal quote.</p>
        )}
        <p class="muted">The seat's results are for you alone: you read them with your wallet.</p>
      </div>
    );
  }
  const room = roomy(build);
  if (build.product === "run") {
    const run = build.run;
    const meter = config.runMeter;
    const task = oneOff(build);
    const apiMax = taskApiMax(meter);
    // A workroom on the test machine: its runs are fixed-price until the meter pauses for the wait and the evidence.
    const machine = room && Boolean(config.runner);
    const set = (patch: Partial<Build["run"]>) => update({ run: { ...run, ...patch } });
    return (
      <fieldset disabled={locked} class="stack">
        <legend class="visually-hidden">Terms</legend>
        {(task || meter || run.minutes !== undefined) && (
          <fieldset class="stack-sm">
            <legend>{task ? "Time and API limits" : "How to pay for the run"}</legend>
            {meter?.remaining !== undefined && <p>{meter.remaining === 0 ? "No metered runs remain." : `${meter.remaining} metered ${meter.remaining === 1 ? "run" : "runs"} left. A quote does not reserve one.`}</p>}
            {task ? (
              <p>{meter?.tasks ? `${usdg(meter.perMinute)} per started minute. Queue time and report checks are free. The receipt shows time used, the charge and any refund.` : "This desk does not take one-off tasks."}</p>
            ) : <div class="choices" data-cols="2">
              <label class="choice">
                <input type="radio" name="c-pricing" checked={run.minutes === undefined} onChange={() => set({ minutes: undefined })} />
                <strong>Fixed price</strong>
                <span class="muted">{usdg(config.prices.run)} for the report.</span>
              </label>
              {meter && (
                <label class="choice">
                  <input type="radio" name="c-pricing" disabled={meter.remaining === 0 || machine} checked={run.minutes !== undefined} onChange={() => set({ minutes: String(meter.minMinutes) })} />
                  <strong>By the minute</strong>
                  <span class="muted">{machine ? "Not with a workroom on the test machine yet. A run there is fixed-price." : `${usdg(meter.perMinute)} per started minute. Queue time and the desk’s report checks are free.`}</span>
                </label>
              )}
            </div>}
            {(!task || meter?.tasks) && (task || run.minutes !== undefined) && (
              <Field id="c-minutes" label="Maximum minutes" hint={meter ? `Choose ${meter.minMinutes} to ${meter.maxMinutes}. You prepay the limit and get unused minutes back on delivery. A failed run returns the full payment.` : "Minute pricing is unavailable. Choose the fixed price to continue."} error={err("minutes")}>
                <input type="text" {...described("c-minutes", { hint: true, error: err("minutes") })} disabled={!meter} inputMode="numeric" maxLength={4} value={run.minutes ?? ""} onInput={(e) => set({ minutes: e.currentTarget.value })} />
              </Field>
            )}
          </fieldset>
        )}
        {run.minutes !== undefined && meter?.payout === "agent" && !run.specialist && <p class="field-hint">The charge goes to the agent wallet shown on the quote. The desk controls that wallet.</p>}
        {task && (apiMax > 0n || !!err("apiBudget")) && (
          <Field id="c-apiBudget" label="API spending limit in USDG" optional hint={`Up to ${usdg(apiMax)} total for x402 calls through selected skills. Blank or zero allows only free calls. ${run.specialist ? "You prepay this amount separately and get unused funds back." : "Paid calls are included in the minute price."}`} error={err("apiBudget")}>
            <input type="text" {...described("c-apiBudget", { hint: true, error: err("apiBudget") })} inputMode="decimal" maxLength={40} placeholder="0" value={run.apiBudget ?? ""} onInput={(e) => set({ apiBudget: e.currentTarget.value })} />
          </Field>
        )}
        {task && <SpecialistFields build={build} update={update} locked={locked} err={err} pool={pool} />}
        <p class="muted">{task ? "List any addresses where you receive payments so those calls are marked Commissioned." : "Payments the agent makes to your own product are labelled Commissioned on its public record, so they never count as demand. Payments to your product's site count as yours already. Add any other address you are paid at."}</p>
        <Field id="c-payees" label="Payment addresses" optional hint="One address per line, at most 20." error={err("payees")}>
          <textarea class="mono" {...described("c-payees", { hint: true, error: err("payees") })} value={run.payees} rows={3} onInput={(e) => set({ payees: e.currentTarget.value })} placeholder="0x…" spellcheck={false} />
        </Field>
        <fieldset>
          <legend>Who can read the brief and the report</legend>
          <div class="choices" data-cols="2">
            <label class="choice">
              <input type="radio" name="c-run-visibility" checked={room || run.visibility === "parties"} onChange={() => set({ visibility: "parties" })} />
              <strong>Only you</strong>
              <span class="muted">You read the brief and report with your wallet. The desk holds them privately.</span>
            </label>
            <label class="choice">
              <input type="radio" name="c-run-visibility" checked={!room && run.visibility === "public"} disabled={room} onChange={() => set({ visibility: "public" })} />
              <strong>Anyone with its link</strong>
              <span class="muted">Anyone with the link sees {run.specialist ? "both briefs" : "the brief"} and the report, including who commissioned it.</span>
            </label>
          </div>
          {room && <p class="field-hint">With a workroom, the brief and the report are never published. To publish them, turn the workroom off under Brief.</p>}
        </fieldset>
      </fieldset>
    );
  }
  const job = build.job;
  const set = (patch: Partial<Build["job"]>) => update({ job: spread({ ...job, ...patch }) });
  // Shown as soon as it applies: it comes from the desk's rule, so waiting for the step to be confirmed only hides it.
  const amountError = err("amount") ?? councilShort(job, config);
  const min = jobMinimum(config);
  const fixed = min === config.prices.jobMax;
  const range = jobPrice(config);
  const priceNote = fixed ? `The fixed price is ${range}.` : config.hire ? `Choose a total price from ${range} for the whole hire, including all parts.` : `Choose a price from ${range}.`;
  return (
    <fieldset disabled={locked} class="stack">
      <legend class="visually-hidden">Terms</legend>
      <Field id="c-amount" label="Price" hint={`${priceNote} You lock it in the job when you fund it, and it is paid to the agent only when the work is accepted. ${bondLine(job.amount, config)}`} error={amountError}>
        <div class="input-suffix">
          <input type="text" inputMode="decimal" class="mono" {...described("c-amount", { hint: true, error: amountError })} value={job.amount} readOnly={fixed && unitsOf(job.amount) === BigInt(min)} onInput={(e) => set({ amount: e.currentTarget.value.replace(",", ".") })} placeholder={usdgPlain(min)} autoComplete="off" />
          <span>USDG</span>
        </div>
      </Field>
      {config.hire && config.hire.partsPerAgent >= 2 && <HireParts job={job} set={(patch) => update({ job: patch })} err={err} most={partsAllowed(job, config)} atOnce={together(job, config) ? config.hire.subagents!.atOnce : null} partMin={config.prices.jobMin} />}
      <Field id="c-deadline" label="Due" hint="When the report is due. The agent wraps up in time to deliver by then. Shown in your time zone; the desk keeps time in UTC." error={err("deadline")}>
        <div class="presets" role="group" aria-label="Quick picks">
          {[1, 3, 7].map((days) => (
            <Button key={days} size="sm" onClick={() => set({ deadline: presetDeadline(now, days) })}>
              In {days === 7 ? "a week" : days === 1 ? "a day" : `${days} days`}
            </Button>
          ))}
        </div>
        <input type="datetime-local" {...described("c-deadline", { hint: true, error: err("deadline") })} value={toLocalInput(job.deadline)} onInput={(e) => set({ deadline: fromLocalInput(e.currentTarget.value) })} />
        {job.deadline && (
          <p class="field-hint">
            That is {dateTime(job.deadline)}, {relative(job.deadline, now)}.
            {config.minWorkSeconds ? ` Fund it by ${dateTime(job.deadline - config.minWorkSeconds)}: the agent takes the job only if your payment lands by then${config.workerBondBps === 0 ? "" : ", and posts its bond when it starts"}. The quote gives the exact time.` : ""}
          </p>
        )}
      </Field>
      <fieldset>
        <legend>Who reviews the work</legend>
        <p class="field-hint">
          {config.workerBondBps === 0
            ? "Acceptance pays the agent. Rejection credits you the price less any reviewer fee. If nobody rules in time, you get the full price back."
            : "The reviewer reads the report and accepts it, which pays the agent, or rejects it, which credits you the price and the agent's bond, less the reviewer's fee. If nobody rules in time, your price comes back to you and the agent keeps only its own bond, less Shipped's fee on it."}
        </p>
        {/* A desk offers Shipped's council only where the council reads step one with its members' keys. */}
        {config.council ? (
          <div class="choices" data-cols="2">
            <label class="choice">
              <input type="radio" name="c-reviewer" checked={job.reviewer === "wallet"} onChange={() => set({ reviewer: "wallet" })} />
              <strong>A second wallet of yours</strong>
              <span class="muted">You judge the work: that wallet reads step one and accepts or rejects it, and the report is released to you on an acceptance. No fee. The ruling is a transaction, so the wallet needs a little ETH on Robinhood Chain.</span>
            </label>
            <label class="choice">
              <input type="radio" name="c-reviewer" checked={job.reviewer === "council"} onChange={() => set({ reviewer: "council" })} />
              <strong>Shipped's council</strong>
              <span class="muted">Shipped runs the council. Each of its three members judges with a model from OpenAI, Anthropic or xAI, so step one can go to up to all three of those companies. Step one carries the report's headings and first stuck points, in the agent's words; your brief and the full report never go. A ruling needs two of the three. Each vote's opinion is public and gives its verdict and checks, never step one's words. The fee of {usdg(COUNCIL_MIN_FEE)} comes out of the price, and the report is released to you on an acceptance.</span>
            </label>
          </div>
        ) : (
          <p>A second wallet of yours judges the work: it reads step one and accepts or rejects it, and the report is released to you on an acceptance. No fee. The ruling is a transaction, so the wallet needs a little ETH on Robinhood Chain.</p>
        )}
      </fieldset>
      {(job.reviewer === "wallet" || !config.council) && (
        <>
          <Field id="c-reviewerWallet" label="Reviewer wallet" hint={`An address of yours other than the one that pays. A rejection refunds the paying wallet, so Shipped's registry does not let it judge its own job, and neither does this form. Only one wallet? Add a second account in your wallet app, paste its address here and send it a little ETH on Robinhood Chain for the ruling${config.council ? ", or choose Shipped's council" : ""}.`} error={err("reviewerWallet")}>
            <input type="text" class="mono" {...described("c-reviewerWallet", { hint: true, error: err("reviewerWallet") })} value={job.reviewerWallet} onInput={(e) => set({ reviewerWallet: e.currentTarget.value.trim() })} placeholder="0x…" autoComplete="off" spellcheck={false} />
          </Field>
        </>
      )}
      <fieldset>
        <legend>Who can read the title, brief and report</legend>
        <div class="choices" data-cols="2">
          <label class="choice">
            <input type="radio" name="c-job-visibility" checked={room || job.visibility === "parties"} onChange={() => set({ visibility: "parties" })} />
            <strong>{job.reviewer === "council" ? "You and the council" : "You and your reviewer"}</strong>
            <span class="muted">{job.reviewer === "council" ? "You read them with your wallet, the council's members read step one with their keys, and the desk holds them; the public record and the job on chain show only amounts, dates and hashes." : "Each of you reads them with your wallet, and the desk holds them; the public record and the job on chain show only amounts, dates and hashes."}</span>
          </label>
          <label class="choice">
            <input type="radio" name="c-job-visibility" checked={!room && job.visibility === "public"} disabled={room} onChange={() => set({ visibility: "public" })} />
            <strong>Anyone with its link</strong>
            <span class="muted">Anyone with the link reads the title, the brief and the report.</span>
          </label>
        </div>
        {room && <p class="field-hint">With a workroom, the title, the brief and the report are never published. To publish them, turn the workroom off under Brief.</p>}
      </fieldset>
    </fieldset>
  );
}

export function WalletStep({ build, update, locked, err }: StepProps) {
  const { config } = useApp();
  if (oneOff(build)) return (
    <div class="stack-sm">
      <strong>{taskBudget(build)}</strong>
      <p>Only selected catalog skills can make paid calls, using USDG on {chainName(config.chainId)}. The agent pays from its wallet. {build.run.specialist ? "You cover time, actual API costs and any earned specialist fee within the prepaid limit." : "Your price depends only on time used."}</p>
    </div>
  );
  const caps = capsOf(config);
  const markup = config.seats.markupBps;
  return (
    <div class="stack">
      <p>The agent pays for what the work needs from its own wallet, which the desk funds. These are the most it may spend. They are the desk's limits and apply to every hire{build.product === "seat" ? "." : "; there is nothing to set here."}</p>
      {caps.length === 0 ? (
        <p class="muted">Purchases are off. The agent can use free services only.</p>
      ) : (
        <dl class="terms" aria-label="The most the agent may spend">
          {caps.map((c) => (
            <Fragment key={`${c.chainId}-${c.symbol}`}>
              <dt>
                {chainName(c.chainId)}, {c.symbol}
              </dt>
              <dd class="mono">
                {capAmount(c, c.perPayment)} a payment · {capAmount(c, c.perTask)} a task · {capAmount(c, c.perDay)} a day
              </dd>
            </Fragment>
          ))}
        </dl>
      )}
      {build.product === "seat" && <SeatCaps build={build} update={update} locked={locked} err={err} markup={markup} />}
      <div class="stack-sm">
        <h3>How each payment is labelled</h3>
        <ul class="legend">
          <li>{LEGEND.earned}</li>
          <li>{LEGEND.commissioned}</li>
        </ul>
        {build.product === "run" && <p class="muted">Payments to your product's site, and to the payment addresses under Terms, are labelled Commissioned.</p>}
      </div>
    </div>
  );
}

/** A seat's month: the desk's caps, and fields for lower ones of the client's own, which go into the terms it signs. */
function SeatCaps({ build, update, locked, err, markup }: StepProps & { markup: number }) {
  const { config } = useApp();
  const set = (patch: Partial<Build["caps"]>) => update({ caps: { ...build.caps, ...patch } });
  const field = (kind: "model" | "spend" | "allSeats", id: string, label: string, hint: string, error: string | null | undefined) => (
    <Field id={id} label={label} optional hint={hint} error={error}>
      <div class="input-suffix">
        <input type="text" inputMode="decimal" class="mono" {...described(id, { hint: true, error })} value={build.caps[kind]} onInput={(e) => set({ [kind]: e.currentTarget.value.replace(",", ".") })} autoComplete="off" />
        <span>USDG</span>
      </div>
    </Field>
  );
  return (
    <div class="stack-sm">
      <h3>The seat's month</h3>
      <p>
        The seat's model use and spending are billed with your next renewal{markup > 0 ? `, at cost plus a handling fee of ${markup / 100}%` : ", at cost"}. Caps bound that bill. The desk's are {usdg(config.seats.modelCap)} of model use and {usdg(config.seats.spendCap)} of spending a month; set lower ones here, and they go into the terms you sign.
      </p>
      {config.seats.modelReserve && <p>Each model request needs at least {usdg(config.seats.modelReserve)} left under both the model cap and any shared cap. The desk holds room for the request and bills only measured use. With less left, work stops.</p>}
      <fieldset disabled={locked} class="stack-sm">
        <legend class="visually-hidden">Caps of your own</legend>
        {field("model", "c-cap-model", "Model use a month", `Empty: the desk's ${usdg(config.seats.modelCap)}.`, err("capModel"))}
        {field("spend", "c-cap-spend", "Spending a month", `What the agent pays from its wallet for your work. Empty: the desk's ${usdg(config.seats.spendCap)}.`, err("capSpend"))}
        {field("allSeats", "c-cap-all", "Across all your seats", "Model use and spending of every seat this wallet holds on the desk, each over its current month. It is your wallet's, so it replaces the one you set before. Empty: the one you set last, if any, holds.", err("capAllSeats"))}
      </fieldset>
      <p class="muted">At a cap the seat takes no new messages until you top it up or its next month starts. Nothing is taken from your wallet without your signature on a quote or a top-up.</p>
    </div>
  );
}
