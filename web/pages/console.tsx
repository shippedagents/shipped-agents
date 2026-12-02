import { Fragment, type ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { COUNCIL_MIN_FEE } from "@shippedcalls/sdk";
import type { Hire } from "../../src/client.ts";
import { formatUnits, type Address } from "viem";
import { LEGEND } from "../../src/marks.ts";
import { A, useApp, usePage } from "../app.tsx";
import { adviceOf, arrival, capsOf, changedOf, chosenAt, pinnedElsewhere, takesSkills, declinedAtSigning, draftOf, linkFor, dueNow, emptyBuild, hasContent, nextStep, problemsOf, readyToQuote, requestOf, sameRequest, spendLater, statusOf, STEPS, stepOf, SKILL_LIMIT, draftFigureOf, draftId, withFigure, withLink, type Build, type Cap, type Change, type Status, type StepKey } from "../console.ts";
import { drafts, twinOf } from "../drafts.ts";
import type { Advice } from "../../src/screen.ts";
import { DeskRefusal } from "../../src/client/errors.ts";
import { chainName, date, dateTime, plural, relative, short, usdg } from "../format.ts";
import { fromLocalInput, LIMITS, openFor, presetDeadline, saved as savedIn, toLocalInput, type Errors, type Store } from "../hire.ts";
import { href, type Product } from "../routes.ts";
import { Button, Copy, described, Field, Label, Notice, ProblemNotice, Stamp, useNow } from "../ui.tsx";
import { useQuote } from "./hire.tsx";
import { conflictsOf, noFilters, reachOf, type Conflict, type Filters, type Reach } from "../catalog.ts";
import { Loadout, ReachSheet, SkillPicker, SkillSheet, useCatalog, useWide, type Catalog } from "./skills.tsx";
import { AfterSign, filesOf, forgetFiles, keepFiles, UploadPanel, WhatBecomesPublic } from "./uploads.tsx";
import { changeLine, figureOf, fittingWords, PARTS, partWords, type Figure, type PartStatus } from "../figure.ts";
import { AgentFigure, lookOf } from "../agent.tsx";
import type { Piece } from "../../src/figure/layout.ts";
import { KIT_VERSION } from "../../src/figure/version.ts";
import { problemOf, type Problem } from "../errors.ts";
import { bundleOf, type Report } from "../skills.ts";
import { replaceStaged, secretsNeeded, stageOf, uploadConflicts, type Staged } from "../uploads.ts";
import type { Listing } from "../types.ts";
import type { HireResult } from "./hire-flow.tsx";
import { HireFlowBody, termsFields, useHireFlow, type Phase } from "./hire-flow.tsx";

/** Session and local storage, or a store that keeps nothing when the browser refuses them. */
function storage(which: "sessionStorage" | "localStorage"): Store {
  try {
    return window[which];
  } catch {
    const nothing: Store = { getItem: () => null, setItem: () => undefined, removeItem: () => undefined, length: 0, key: () => null };
    return nothing;
  }
}

const book = () => drafts({ tab: storage("sessionStorage"), browser: storage("localStorage"), hire: (id) => savedIn(storage("localStorage")).hire(id) });

/** Keeps a build where the console finds it, so the quote page can send the client back to it filled in. */
export const keepDraft = (build: Build) => book().keep(build);

type Offer = ReturnType<typeof arrival>["offer"];

function startBuild(renew: string | null, fragment: string): { build: Build; offer: Offer } {
  const build = book().read(renew) ?? emptyBuild();
  // A renewal keeps the agent of the seat it renews, when this browser hired that seat.
  if (renew) return { build: withFigure({ ...build, product: "seat", renew, figure: seatFigure(renew) ?? build.figure }), offer: null };
  const arrived = arrival(build, fragment);
  return { ...arrived, build: withFigure(arrived.build) };
}

function seatFigure(agentId: string) {
  const terms = savedIn(storage("localStorage"))
    .hires()
    .map((h) => h.quote.terms)
    .find((t) => t.product === "seat" && t.agentId === agentId && t.figure);
  return terms?.figure ? draftFigureOf({ id: terms.figure.seed, kit: terms.figure.kit }) : null;
}

/** The step whose answer brings each piece of the agent: its light lifts off the field answered there. */
const STEP_OF: Record<Piece | "core", StepKey> = { head: "brief", torso: "brief", arms: "skills", shoulders: "skills", fitting: "skills", hips: "terms", legs: "terms", core: "wallet" };

const STATUS_WORD: Record<Status | "active", string> = { todo: "To do", done: "Done", problem: "Needs a fix", info: "To read", none: "Not used", pending: "Pending", active: "Active" };
const PRODUCT_WORD: Record<Product, string> = { job: "A job", run: "A commissioned run", seat: "A monthly seat" };
/** Beside the agent when another order already has its look: only the drawing changes. */
const REDRAWN = "Another order already has an agent with this look, so yours got a new one. Your brief, skills and terms are unchanged.";
/** At the button, when the desk refused a signature for that reason and the build asked for a new quote. */
const UNUSED = "Your first signature was not used: another order took that look first, and nothing was charged. Sign this quote for the same brief, skills and terms with a new look.";

const excerpt = (text: string, n = 64) => {
  const t = text.trim().replace(/\s+/g, " ");
  return t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t;
};

const hostOf = (url: string) => {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
};

/** A cap in its own asset: "12.5 USDC". */
const capAmount = (c: Cap, units: bigint) => `${formatUnits(units, c.decimals)} ${c.symbol}`;

/** One figure per asset and chain: "20 USDG a task on Robinhood Chain; 20 USDC a task on Base". */
const perChain = (caps: Cap[], pick: (c: Cap) => bigint, per: string) => caps.map((c) => `${capAmount(c, pick(c))} ${per} on ${chainName(c.chainId)}`).join("; ");

export function ConsolePage({ renew, fragment }: { renew: string | null; fragment: string }) {
  const { config, session, saved, navigate, anon, origin } = useApp();
  const now = useNow(30_000);
  const [arrived] = useState(() => startBuild(renew, fragment));
  const [build, setBuild] = useState<Build>(arrived.build);
  const [offer, setOffer] = useState<Offer>(arrived.offer);
  const [hire, setHire] = useState<Hire | null>(() => (build.quoteId ? saved.hire(build.quoteId) : null));
  const [phase, setPhase] = useState<Phase>("terms");
  const quote = useQuote((kept) => {
    // A skill updated between the last read of the catalog and the quote is read before anything is signed for it.
    if (pinnedElsewhere(build, kept.quote.terms.catalog ?? []).length) {
      saved.forget(kept.quote.quoteId);
      void catalog.refresh().catch(() => null).then(() => goTo("skills", "skills"));
      return;
    }
    setHire(kept);
    // A renewal's terms carry its seat's agent, whatever this build drew.
    const seat = kept.quote.terms.figure;
    update({ quoteId: kept.quote.quoteId, ...(build.renew && seat ? { figure: draftFigureOf({ id: seat.seed, kit: seat.kit }) } : {}) });
    focusStep("review");
  });
  const skilled = takesSkills(build.product);
  const catalog = useCatalog(skilled);
  const listed = useMemo(() => catalog.listings?.map((l) => l.id) ?? null, [catalog.listings]);
  const unkept = build.product === "seat" && !build.seat ? build.uploads.filter((u) => u.state === "waiting" && !filesOf(u.hash)).map((u) => u.name) : [];
  const loadout = useMemo(() => (catalog.listings ?? []).filter((l) => build.skills.includes(l.id)), [catalog.listings, build.skills]);
  const reach = useMemo(() => reachOf(loadout, catalog.bundled, session?.account ?? null, build.product === "seat" ? build.uploads : [], skilled ? build.skills : []), [loadout, catalog.bundled, session?.account, build.uploads, skilled, build.product, build.skills]);
  const unread = skilled && !build.seat ? reach.unread : [];
  const changed = skilled ? changedOf(build, catalog.listings) : [];
  const keyed = build.product === "job" ? build.skills.filter((id) => reach.secrets.some((s) => s.skills.includes(id))) : [];
  const problems = useMemo(() => problemsOf(build, { config, client: session?.account ?? null, now, listed, unkept, unread, changed, keyed }), [build, config, session?.account, now, listed, unkept.join(), unread.join(), changed.join(), keyed.join()]);
  // A skill chosen before this page kept versions, or added by a link, is taken at the version listed when first seen.
  useEffect(() => {
    const unseen = build.skills.filter((id) => !build.versions[id]);
    if (unseen.length && catalog.listings) update({ versions: chosenAt(build.versions, unseen, catalog.listings) });
  }, [catalog.listings, build.skills.join()]);
  // Reads the catalog again when it could not be read, or each chosen skill whose files did not arrive.
  const reread = () => {
    if (catalog.error !== null || !catalog.listings) return catalog.reload();
    for (const l of catalog.listings) if (build.skills.includes(l.id) && !catalog.bundled.get(l.id)) void catalog.retry(l).catch(() => undefined);
  };
  const conflicts = useMemo(() => (build.product === "job" ? conflictsOf(build.skills, reach, SKILL_LIMIT, "job") : [...conflictsOf(build.skills, reach, SKILL_LIMIT), ...uploadConflicts(build.uploads, build.skills)]), [build.product, build.skills, build.uploads, reach]);
  const [checked, setChecked] = useState<Report | null>(null);
  const [seatActive, setSeatActive] = useState(false);
  // The draft the desk is reading now, as its JSON, and why the last check could not be made.
  const [checking, setChecking] = useState<string | null>(null);
  const [checkProblem, setCheckProblem] = useState<Problem | null>(null);
  const [twin, setTwin] = useState<Hire | null>(null);
  const [clearing, setClearing] = useState(false);
  const [filters, setFilters] = useState<Filters>(noFilters);
  const [sheet, setSheet] = useState<string | null>(null);
  const wide = useWide();
  const [open, setOpen] = useState<StepKey | null>(() => (hire ? "review" : build.product ? nextStep("engagement", build, problems) : "engagement"));
  const heads = useRef<Partial<Record<StepKey, HTMLButtonElement | null>>>({});

  useEffect(() => keepDraft(build), [build]);
  // The last keystroke is kept even when the tab is left before the effect above runs.
  const latest = useRef(build);
  latest.current = build;
  useEffect(() => {
    const keep = () => keepDraft(latest.current);
    addEventListener("pagehide", keep);
    return () => removeEventListener("pagehide", keep);
  }, []);
  const first = useRef(true);
  // The address bar always holds the link that reopens this build, and an earlier form's address becomes it.
  const link = `/hire${build.renew ? `?renew=${build.renew}` : ""}${linkFor(build) ? `#${linkFor(build)}` : ""}`;
  useEffect(() => {
    if (location.pathname.startsWith("/hire") && location.pathname + location.search + location.hash !== link) history.replaceState(null, "", link);
  }, [link]);
  // A link opened while the page is up, such as one followed from another page of the app, is offered as on arrival.
  useEffect(() => {
    if (first.current) {
      first.current = false;
      return;
    }
    if (renew) return;
    const next = arrival(build, fragment);
    setBuild(next.build);
    setOffer(next.offer);
  }, [fragment]);

  // A hire that already has its task, finished from the quote page or before a reload, goes on at the task page; a seat
  // with skills of the client's own still to upload stays here for them.
  useEffect(() => {
    if (!hire?.taskId || phase !== "terms" || build.seat) return;
    if (build.product === "seat" && build.uploads.some((u) => u.state === "waiting")) {
      update({ seat: { taskId: hire.taskId, agentId: hire.quote.terms.agentId } });
      return;
    }
    book().drop(build);
    navigate(href.task(hire.taskId), { replace: true });
  }, [hire?.taskId, phase]);

  // Nothing in the build changes while the wallet is asked or the quote checked, so a signature is never left behind a
  // quote the page has set aside.
  const locked = Boolean(hire?.signature) || phase === "checking" || phase === "signing";
  // A quote stands for the build it was asked for: any change since, valid or not, makes it out of date.
  const stale = Boolean(hire && !hire.signature && (!readyToQuote(problems) || !sameRequest(hire.request, requestOf(build, hire.request.client as Address))));
  const title = build.renew ? `Renew seat ${build.renew}` : build.product === "job" ? "Hire an agent for a job" : build.product === "run" ? "Commission a run" : build.product === "seat" ? "Take a monthly seat" : "Hire an agent";
  usePage(title);

  function update(patch: Partial<Build>) {
    setBuild((b) => ({ ...b, ...patch }));
  }

  const confirm = (key: StepKey) => {
    if (!build.confirmed.includes(key)) update({ confirmed: [...build.confirmed, key] });
  };

  const focusStep = (key: StepKey) => requestAnimationFrame(() => {
    const head = heads.current[key];
    head?.focus({ preventScroll: true });
    head?.scrollIntoView({ block: "nearest" });
  });

  const focusField = (field: string) => requestAnimationFrame(() => document.getElementById(`c-${field}`)?.focus());

  const goTo = (key: StepKey, field?: string) => {
    setOpen(key);
    if (field) focusField(field);
    else focusStep(key);
  };

  const advice = adviceOf(build);
  const draftKey = JSON.stringify(draftOf(build));

  /** Asks the desk about the brief as it stands. Its answer is kept with the draft it read; a later edit sets it aside. */
  const checkBrief = async (): Promise<Advice | null> => {
    const draft = draftOf(build);
    if (!draft || Object.keys(problems.brief).length || adviceOf(build)) return adviceOf(build);
    const key = JSON.stringify(draft);
    setChecking(key);
    setCheckProblem(null);
    try {
      const answer = await anon.checkBrief({ ...draft, ...(session ? { client: session.account } : {}) });
      setBuild((b) => (JSON.stringify(draftOf(b)) === key ? { ...b, check: { for: draft, advice: answer } } : b));
      return answer;
    } catch (e) {
      setCheckProblem(problemOf(e));
      return null;
    } finally {
      setChecking((k) => (k === key ? null : k));
    }
  };

  const proceed = (key: StepKey) => {
    confirm(key);
    const first = Object.keys(problems[key])[0];
    if (first) return focusField(first);
    if (key === "brief") void checkBrief();
    goTo(nextStep(key, build, problems));
  };

  const checkNow = () => {
    confirm("brief");
    const first = Object.keys(problems.brief)[0];
    if (first) return focusField(first);
    void checkBrief();
  };

  // A brief the desk declines at signing is kept as its answer: the hire is dropped and step 02 shows why, in the same
  // words the check before signing uses, with the build open to change.
  /**
   * Another order has this build's agent: the build draws a new one, says so in one line, and asks again for the quote
   * it was asking for, if any.
   */
  const [redrawn, setRedrawn] = useState(false);
  // The desk refused a signature because another order took this look first: the next quote says why it asks again.
  const [unused, setUnused] = useState(false);
  const [askAgain, setAskAgain] = useState(false);
  // Whether the quote asked last was "Hire it again", so asking again for a new agent asks the same way.
  const again = useRef(false);
  const redraw = (ask: boolean) => {
    setBuild((b) => ({ ...b, figure: { id: draftId(), kit: KIT_VERSION }, quoteId: null }));
    setRedrawn(true);
    setAskAgain(ask);
  };
  useEffect(() => {
    if (quote.error && problemOf(quote.error).code === "figure_taken") {
      quote.retry();
      redraw(true);
    }
  }, [quote.error]);
  useEffect(() => {
    if (!askAgain) return;
    setAskAgain(false);
    void askQuote(again.current);
  }, [build.figure?.id]);
  // A build opened from a link, or kept from before, may draw an agent another order has hired since.
  useEffect(() => {
    const f = build.figure;
    if (!f || build.quoteId || build.seat || build.renew) return;
    let live = true;
    fetch(`${origin}/v1/figures/${f.id}?kit=${f.kit}`)
      .then((r) => (r.ok ? (r.json() as Promise<{ taken: boolean }>) : null))
      .then((answer) => {
        if (live && answer?.taken) redraw(false);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [build.figure?.id]);
  const retaken = (h: Hire) => {
    saved.forget(h.quote.quoteId);
    setHire(null);
    setPhase("terms");
    setUnused(true);
    redraw(true);
    focusStep("review");
  };

  const declined = (h: Hire, detail: string) => {
    saved.forget(h.quote.quoteId);
    setHire(null);
    setPhase("terms");
    setBuild((b) => ({ ...declinedAtSigning(b, detail), quoteId: null }));
    goTo("brief", "brief");
  };

  const askQuote = async (anew = false) => {
    again.current = anew;
    update({ confirmed: STEPS.map((s) => s.key) });
    if (!readyToQuote(problems)) return;
    // The listing is read again as the quote is asked for: a skill updated since it was chosen is read before it is signed.
    if (skilled && build.skills.length) {
      const fresh = await catalog.refresh().catch(() => null);
      if (fresh && changedOf(build, fresh).length) return goTo("skills", "skills");
    }
    // Every brief is checked before its quote, so a decline shows here and not after signing.
    if (!advice && (await checkBrief())?.decision === "declined") return goTo("brief", "brief");
    if (hire && !hire.signature) saved.forget(hire.quote.quoteId);
    setHire(null);
    setTwin(null);
    update({ quoteId: null });
    void quote.ask((client) => {
      const fresh = problemsOf(build, { config, client, now: Math.floor(Date.now() / 1000) });
      if (!readyToQuote(fresh)) return null;
      const request = requestOf(build, client);
      // The same build signed in another tab, or hired before, is never quoted again without the client saying so.
      const same = twinOf(saved.hires(), request);
      if (same && !(same.taskId && anew)) {
        setTwin(same);
        return null;
      }
      return request;
    }, () => undefined);
  };

  /**
   * After the engagement is signed and before it is paid, the seat's own skills named in its terms go to the desk,
   * staged against the quote. A skill whose files this tab no longer holds is not sent, and the desk then refuses the
   * payment naming it; anything that fails stops the payment, and Try again sends it again from the signature.
   */
  const stage = async (h: Hire) => {
    for (const u of h.quote.terms.uploads ?? []) {
      const bundle = filesOf(u.hash);
      if (bundle) await anon.stageSkill(h.quote.quoteId, bundle);
    }
  };

  /** Clears this tab's build. A signed hire stays in the browser and is listed at the top until it is finished. */
  const startNew = () => {
    book().drop(build);
    if (hire && !hire.signature) saved.forget(hire.quote.quoteId);
    setBuild(withFigure(emptyBuild()));
    setRedrawn(false);
    setUnused(false);
    setHire(null);
    setPhase("terms");
    setOffer(null);
    setTwin(null);
    setSeatActive(false);
    setChecked(null);
    setClearing(false);
    setOpen("engagement");
    history.replaceState(null, "", "/hire");
    focusStep("engagement");
  };

  // A refusal about one field opens the step that holds it.
  useEffect(() => {
    if (quote.field) goTo(stepOf(quote.field.name), quote.field.name);
  }, [quote.field]);

  const err = (field: string) => {
    const step = stepOf(field);
    const own = build.confirmed.includes(step) ? (problems[step] as Errors)[field] : undefined;
    return own ?? (quote.field?.name === field ? quote.field.message : null);
  };

  const done = () => {
    book().drop(build);
  };

  const onChecked = (report: Report) => {
    setChecked(report);
    const staged = stageOf(report);
    if (!staged) return;
    keepFiles(staged.hash, bundleOf(report.entries));
    setBuild((b) => ({ ...b, uploads: replaceStaged(b.uploads, staged) }));
  };
  const removeUpload = (name: string) => {
    const gone = build.uploads.find((u) => u.name === name);
    if (gone) forgetFiles(gone.hash);
    setBuild((b) => ({ ...b, uploads: b.uploads.filter((u) => u.name !== name) }));
  };
  const onUploaded = (name: string, state: Staged["state"], reason: string | null) => setBuild((b) => ({ ...b, uploads: b.uploads.map((u) => (u.name === name ? { ...u, state, reason } : u)) }));
  // A seat with skills of the client's own stays here after signing, to upload them once it is active.
  const onHired = (result: HireResult) => {
    if (build.product === "seat" && build.uploads.some((u) => u.state === "waiting")) {
      update({ seat: { taskId: result.task.id, agentId: result.task.agentId } });
      return;
    }
    done();
    navigate(href.task(result.task.id), { replace: true });
  };
  const hostsOf = (skill: string) => build.uploads.find((u) => u.name === skill)?.manifest.hosts ?? catalog.bundled.get(skill)?.manifest?.hosts ?? [];
  const needed = secretsNeeded(
    build.uploads.filter((u) => u.state === "loaded"),
    loadout.map((l) => ({ skill: l.id, secrets: catalog.bundled.get(l.id)?.manifest?.secrets ?? [] })),
  ).map((n) => ({ ...n, hosts: hostsOf(n.skill) }));


  const summary: Record<StepKey, string> = {
    engagement: build.renew ? `Renewal of seat ${build.renew}` : build.product ? PRODUCT_WORD[build.product] : "Not chosen yet",
    brief: checking === draftKey ? `${briefSummary(build)} · checking with the desk` : advice?.decision === "declined" ? "Declined by the desk" : advice?.complete ? `${briefSummary(build)} · accepted by the desk` : briefSummary(build),
    skills: skillsSummary(build),
    terms: termsSummary(build, now),
    wallet: walletSummary(capsOf(config)),
    review: !hire ? "Not quoted yet" : seatActive ? `Seat ${build.seat?.agentId ?? ""} is active` : hire.signature ? "Signed, pending until the hire is recorded" : stale ? "Quote out of date: the build changed" : phase === "review" ? "Reviewing what you sign" : `Quoted, agent ${hire.quote.terms.agentId}`,
  };

  const figure = figureOf({
    build,
    problems,
    limit: SKILL_LIMIT,
    network: chainName(config.chainId),
    wallet: walletSummary(capsOf(config)),
    hire: { signed: Boolean(hire?.signature), accepted: Boolean(hire?.taskId), paid: build.product === "job" ? Boolean(hire?.funded) : Boolean(hire?.taskId), active: seatActive },
    verdict: advice?.decision === "declined" ? "declined" : advice?.complete ? "accepted" : null,
    refused: checked && !checked.checked.ok ? checked.checked.name : null,
  });
  const [drawn, setDrawn] = useState(false);
  const strip = <FigureStrip figure={figure} drawn={drawn && !wide} />;
  // The words that ordered the parts, for the drawing to inscribe where it is large enough to read them.
  const named = (id: string) => catalog.listings?.find((l) => l.id === id)?.name ?? id;
  const words = {
    collar: build.brief.trim().split(/\s+/).slice(0, 8).join(" "),
    arms: figure.fittings.map((f) => (f.source === "catalog" ? named(f.skill) : f.skill)),
    leg: build.product === "job" && build.job.deadline ? `Due ${date(build.job.deadline)}` : build.product === "seat" ? "One month" : undefined,
  };
  const agent = (
    <>
      {redrawn && (
        <p class="agent-note" role="status">
          {REDRAWN}
        </p>
      )}
      <AgentFigure seed={build.figure?.id ?? null} version={build.figure?.kit ?? null} look={{ ...lookOf(figure), words }} from={(piece) => `step-${STEP_OF[piece]}`} size={wide ? "large" : "medium"} onShown={setDrawn} />
    </>
  );

  const step = (key: StepKey, body: ComponentChildren) => {
    const meta = STEPS.find((s) => s.key === key)!;
    const status = key === "review" && seatActive ? "active" : statusOf(key, build, problems, locked);
    const isOpen = open === key;
    return (
      <li key={key} class="build-step" data-status={status} data-open={isOpen ? "true" : undefined}>
        <h2 class="build-step-head">
          <button type="button" id={`step-${key}`} ref={(el) => {
              heads.current[key] = el;
            }} aria-expanded={isOpen} aria-controls={`step-${key}-body`} onClick={() => setOpen(isOpen ? null : key)}>
            <span class="step-no">{meta.no}</span>
            <span class="build-step-title">{meta.title}</span>
            <span class="build-step-summary">{summary[key]}</span>
            <span class="build-step-status">{STATUS_WORD[status]}</span>
          </button>
        </h2>
        {isOpen && (
          <div class="build-step-body stack" id={`step-${key}-body`} role="region" aria-labelledby={`step-${key}`}>
            {locked && key !== "review" && key !== "wallet" && (
              <Notice tone="quiet">
                <p>This build is signed, so its terms are fixed. Finish the hire under Review and sign.</p>
              </Notice>
            )}
            {body}
            {key !== "review" && (
              <div class="btn-row">
                <Button kind="solid" onClick={() => proceed(key)}>
                  Continue
                </Button>
              </div>
            )}
          </div>
        )}
      </li>
    );
  };

  return (
    <div class="wrap page console-page">
      <div class="split">
        <div class="console-main">
          <header class="page-head">
            <span class="caps">Build sheet</span>
            <h1 tabIndex={-1}>{title}</h1>
            {!wide && agent}
            <p class="lede">Fill in the six steps in any order. The last one gets the desk's quote and shows exactly what your wallet will sign.</p>
            <p class="field-hint copy">
              <Copy text={`${location.origin}${link}`} label="Copy the link to this build" /> The link holds the engagement, the skills, the terms and the agent drawn for them. Your brief stays in this browser.
            </p>
            {hasContent(build) &&
              (clearing ? (
                <div class="btn-row" role="group" aria-label="Start a new build">
                  <span class="field-hint">{hire?.signature ? "This tab's build is cleared. The signed hire stays listed here until it is finished." : "This tab's build is cleared, the brief included."}</span>
                  <Button size="sm" onClick={startNew}>
                    Clear it and start again
                  </Button>
                  <Button size="sm" kind="quiet" onClick={() => setClearing(false)}>
                    Keep it
                  </Button>
                </div>
              ) : (
                <div class="btn-row">
                  <Button size="sm" kind="quiet" onClick={() => setClearing(true)}>
                    Start a new build
                  </Button>
                </div>
              ))}
          </header>
          {offer && <LinkOffer offer={offer} onUse={() => {
            setBuild((b) => withLink(b, offer.link));
            setOffer(null);
          }} onKeep={() => setOffer(null)} />}
          <Waiting hires={saved.hires().filter((h) => h.signature && !h.taskId && h.quote.quoteId !== build.quoteId)} kept={book().elsewhere(build)} onContinue={hasContent(build) ? null : (kept) => {
            setBuild(withFigure(kept));
            setHire(kept.quoteId ? saved.hire(kept.quoteId) : null);
            setOpen("review");
          }} />
          <EntryNotice build={build} />
          {!wide && strip}
          <ol class="build-sheet" aria-label="Build sheet">
            {step("engagement", <EngagementStep build={build} update={update} locked={locked} err={err} />)}
            {step("brief", <BriefStep build={build} update={update} locked={locked} err={err} answer={<BriefAnswer advice={advice} earlier={build.check !== null && !advice} checking={checking === draftKey} problem={checkProblem} onCheck={checkNow} locked={locked} />} />)}
            {step("skills", <SkillsStep build={build} update={update} locked={locked} err={err} catalog={catalog} reach={reach} conflicts={conflicts} filters={filters} onFilters={setFilters} sheet={sheet} onSheet={setSheet} onReread={reread} uploads={<UploadPanel uploads={build.uploads} checked={checked} onChecked={onChecked} onRemove={removeUpload} locked={locked} conflicts={conflicts} />} />)}
            {step("terms", <TermsStep build={build} update={update} locked={locked} err={err} now={now} />)}
            {step("wallet", <WalletStep build={build} />)}
            {step(
              "review",
              build.seat ? (
                <AfterSign seat={build.seat} holder={(hire?.request.client as Address | undefined) ?? null} staged={hire?.quote.terms.uploads?.length ? hire.quote.quoteId : null} uploads={build.uploads} secrets={needed} unread={reach.unread} onUploaded={onUploaded} onLeave={done} onActive={() => setSeatActive(true)} onStartNew={startNew} />
              ) : (
                <ReviewStep build={build} problems={problems} hire={hire} stale={stale} quoting={quote} checking={checking !== null && checking === draftKey} onAsk={() => void askQuote()} twin={twin && <Twin hire={twin} onAgain={() => void askQuote(true)} />} onLater={(h, deadline) => {
                    saved.forget(h.quote.quoteId);
                    setHire(null);
                    setPhase("terms");
                    update({ job: { ...build.job, deadline }, quoteId: null });
                    focusStep("review");
                  }} onGoTo={goTo} onChange={(h, p, e) => {
                    if (e instanceof DeskRefusal && e.code === "declined") return declined(h, e.message);
                    if (e instanceof DeskRefusal && e.code === "figure_taken") return retaken(h);
                    if (h.signature) setUnused(false);
                    setHire(h);
                    setPhase(p);
                  }} unused={unused} onDone={onHired} beforePay={stage} reach={build.product === "seat" ? <><ReachSheet reach={reach} chosen={build.skills.length + build.uploads.length} conflicts={conflicts} id="review-reach" onRetry={reread} />{build.uploads.length > 0 && <WhatBecomesPublic />}</> : build.product === "job" && build.skills.length > 0 ? <ReachSheet reach={reach} chosen={build.skills.length} conflicts={conflicts} id="review-reach" onRetry={reread} job /> : null} />
              ),
            )}
          </ol>
        </div>
        <aside class="aside stack" aria-label="The agent and the build as drafted">
          {wide && agent}
          {wide && strip}
          <DraftLabel build={build} hire={stale ? null : hire} phase={phase} active={seatActive} />
        </aside>
      </div>
      <OrderLine build={build} hire={stale ? null : hire} />
    </div>
  );
}

function briefSummary(b: Build) {
  if (b.product === "job" && b.job.title.trim()) return `“${excerpt(b.job.title)}”`;
  if (b.product === "run" && hostOf(b.run.docsUrl)) return b.brief.trim() ? `${hostOf(b.run.docsUrl)} · “${excerpt(b.brief, 40)}”` : hostOf(b.run.docsUrl);
  return b.brief.trim() ? `“${excerpt(b.brief)}”` : "Not written yet";
}

function skillsSummary(b: Build) {
  if (b.product === "run") return "Not chosen for a run";
  if (b.product === null) return "Chosen for a job or a seat";
  if (b.product === "job") return b.skills.length ? `${b.skills.length} of ${SKILL_LIMIT} from the catalog` : "None chosen";
  const own = b.uploads.length ? `, ${b.uploads.length} of your own` : "";
  return b.skills.length || b.uploads.length ? `${b.skills.length} of ${SKILL_LIMIT} from the catalog${own}` : "None chosen";
}

function termsSummary(b: Build, now: number) {
  if (b.product === "job") {
    const price = b.job.amount.trim() ? `${b.job.amount.trim()} USDG` : "No price yet";
    const due = b.job.deadline ? `due ${relative(b.job.deadline, now)}` : "no deadline yet";
    const reviewer = b.job.reviewer === "council" ? "Shipped's council reviews" : "your wallet reviews";
    return `${price} · ${due} · ${reviewer}`;
  }
  if (b.product === "run") {
    const n = b.run.payees.split(/[\s,]+/).filter(Boolean).length;
    return `${n ? plural(n, "payment address", "payment addresses") : "No payment addresses"} · report ${b.run.visibility === "public" ? "public" : "only you"}`;
  }
  if (b.product === "seat") return b.renew ? "The next month" : "One month · report only you";
  return "Set by the engagement";
}

function walletSummary(caps: Cap[]) {
  if (!caps.length) return "The desk publishes no spending caps";
  return `Up to ${perChain(caps, (c) => c.perPayment, "a payment")}`;
}

type StepProps = { build: Build; update: (patch: Partial<Build>) => void; locked: boolean; err: (field: string) => string | null | undefined };

/** The agent could not take the job by its deadline: the earliest one it could take, and a way to ask for it. */
function Later({ deadline, onUse, onRetry }: { deadline: number; onUse: () => void; onRetry: () => void }) {
  return (
    <Notice tone="gold" title="The agent can take this job with a later deadline" role="alert">
      <p>Work the agent already took on keeps it busy past the time this job would have to start. It could take this job with a deadline of {dateTime(deadline)} or later. Nothing was recorded or charged.</p>
      <div class="btn-row">
        <Button size="sm" kind="solid" onClick={onUse}>
          Set the deadline to {dateTime(deadline)}
        </Button>
        <Button size="sm" onClick={onRetry}>
          Try again
        </Button>
      </div>
      <p class="field-hint">Setting the deadline drops this quote, ready for a new one. Trying again keeps this deadline, and works once the agent is free in time.</p>
    </Notice>
  );
}

/** The earliest deadline the desk named when the agent could not take the job by this one, if it named one. */
const laterOf = (error: unknown) => (error instanceof DeskRefusal && error.code === "agent_unavailable" && typeof error.facts.earliestDeadline === "number" ? error.facts.earliestDeadline : null);

/** The same build already signed or hired from this browser: no second quote without the client saying so. */
function Twin({ hire, onAgain }: { hire: Hire; onAgain: () => void }) {
  if (!hire.taskId) {
    return (
      <Notice tone="ink" title="You signed this build already" role="alert">
        <p>
          The signature is kept in this browser, perhaps from another tab, and the hire is not recorded yet. <A href={href.quote(hire.quote.quoteId)}>Open it to finish</A>: nothing is signed or paid twice there.
        </p>
      </Notice>
    );
  }
  return (
    <Notice tone="ink" title="You hired this build already" role="alert">
      <p>
        The same engagement, brief and terms are <A href={href.task(hire.taskId)}>on a task</A> from this wallet. Change the build, or hire it once more on purpose.
      </p>
      <div class="btn-row">
        <Button size="sm" onClick={onAgain}>
          Hire it again
        </Button>
      </div>
    </Notice>
  );
}

/** What a link would set, field by field: applied on an empty build and shown once, else offered. */
function LinkOffer({ offer, onUse, onKeep }: { offer: NonNullable<Offer>; onUse: () => void; onKeep: () => void }) {
  const list = (
    <dl class="terms" aria-label="What the link sets">
      {offer.changes.map((c: Change) => (
        <Fragment key={c.label}>
          <dt>{c.label}</dt>
          <dd>
            {c.to}
            {offer.mode !== "told" && c.from !== null && <span class="muted"> (now {c.from})</span>}
          </dd>
        </Fragment>
      ))}
    </dl>
  );
  if (offer.mode === "told") {
    return (
      <Notice title="This link set your build" role="status">
        {list}
        <div class="btn-row">
          <Button size="sm" onClick={onKeep}>
            Done
          </Button>
        </div>
      </Notice>
    );
  }
  if (offer.mode === "kept") {
    return (
      <Notice title="This link was not applied" role="status">
        <p>This build has a quote, so a link does not change it. Finish this hire, or start a new build and open the link again.</p>
        {list}
        <div class="btn-row">
          <Button size="sm" onClick={onKeep}>
            Keep my build
          </Button>
        </div>
      </Notice>
    );
  }
  return (
    <Notice tone="gold" title="This link would change your build" role="alert">
      <p>Nothing changes unless you choose it.</p>
      {list}
      <div class="btn-row">
        <Button size="sm" kind="solid" onClick={onUse}>
          Use this link
        </Button>
        <Button size="sm" onClick={onKeep}>
          Keep my build
        </Button>
      </div>
    </Notice>
  );
}

/** Hires signed in this browser and not finished, and a seat whose own skills wait to upload, wherever they began. */
function Waiting({ hires, kept, onContinue }: { hires: Hire[]; kept: Build | null; onContinue: ((kept: Build) => void) | null }) {
  if (!hires.length && !kept?.seat) return null;
  return (
    <Notice title="Signed and not finished" role="status">
      <ul class="legend">
        {hires.map((h) => (
          <li key={h.quote.quoteId}>
            <A href={href.quote(h.quote.quoteId)}>{h.quote.terms.title}</A>: signed with {short(h.request.client)}, not recorded yet. Open it to finish; nothing is signed or paid twice.
          </li>
        ))}
        {kept?.seat && (
          <li>
            Seat {kept.seat.agentId}: its own skills wait to upload.{" "}
            {onContinue ? (
              <button type="button" class="text-button" onClick={() => onContinue(kept)}>
                Continue it here
              </button>
            ) : (
              "Open the build sheet in a new tab to continue it."
            )}
          </li>
        )}
      </ul>
    </Notice>
  );
}

function EntryNotice({ build }: { build: Build }) {
  const { config } = useApp();
  if (!config.takesWork) {
    return (
      <Notice title="Hiring opens when the first agents go live" role="status">
        <p>This desk is not taking work yet, so nothing can be quoted or signed here. You can fill in the build sheet now.</p>
      </Notice>
    );
  }
  const closed = build.product ? openFor(config, build.product) : null;
  if (!closed) return null;
  return (
    <Notice title="Not open on this desk" role="status">
      <p>{closed} Nothing here can be quoted until it is.</p>
    </Notice>
  );
}

function EngagementStep({ build, update, locked, err }: StepProps) {
  const { config } = useApp();
  const options: { product: Product; body: string; price: string; paid: string }[] = [
    { product: "job", body: "A piece of work, delivered by a deadline you set. You fund it, and the money goes to the agent only when your reviewer accepts the work.", price: `${usdg(config.prices.jobMin)} to ${usdg(config.prices.jobMax)}`, paid: "On acceptance" },
    { product: "run", body: "An agent uses your own product from its public docs, with real money, the way a new customer would. You get the report of the whole run.", price: usdg(config.prices.run), paid: "Up front, held until delivery" },
    { product: "seat", body: "An agent that works only for you for a month. You send it work by message or on a schedule, and it keeps notes you can export.", price: `${usdg(config.prices.seat)} a month`, paid: "Up front, for the month" },
  ];
  const error = err("product");
  return (
    <fieldset disabled={locked || Boolean(build.renew)} aria-describedby={error ? "c-product-error" : undefined}>
      <legend>What you are hiring for</legend>
      {build.renew && <p class="field-hint">This renews seat {build.renew}, so the engagement is a monthly seat.</p>}
      <div class="choices">
        {options.map((o, i) => {
          const closed = openFor(config, o.product);
          return (
            <label key={o.product} class="choice">
              <input type="radio" name="c-product" id={i === 0 ? "c-product" : undefined} checked={build.product === o.product} disabled={Boolean(closed) && build.product !== o.product} onChange={() => update({ product: o.product })} />
              <strong>{PRODUCT_WORD[o.product]}</strong>
              <span class="muted">{o.body}</span>
              <span class="muted mono">
                {o.price} · {o.paid}
              </span>
              {closed && <span class="muted">{closed}</span>}
            </label>
          );
        })}
      </div>
      {error && (
        <p class="field-error" id="c-product-error" role="alert">
          {error}
        </p>
      )}
    </fieldset>
  );
}

const count = (value: string, max: number) => ({ n: value.trim().length, max });

/** The desk's answer on the brief, under the field. A decline is the field's own error, so it is not repeated here. */
function BriefAnswer({ advice, earlier, checking, problem, onCheck, locked }: { advice: Advice | null; earlier: boolean; checking: boolean; problem: Problem | null; onCheck: () => void; locked: boolean }) {
  const ask = (label: string) =>
    !locked && (
      <div class="btn-row">
        <Button onClick={onCheck}>{label}</Button>
      </div>
    );
  if (checking) {
    return (
      <p class="field-hint" role="status">
        The desk is reading the brief.
      </p>
    );
  }
  if (problem) {
    return (
      <div class="stack-sm" role="status">
        <p class="field-hint">The desk could not check the brief just now. {problem.detail}</p>
        {ask("Check the brief again")}
      </div>
    );
  }
  if (advice?.decision === "declined") return null;
  if (advice) {
    return (
      <div class="stack-sm brief-answer" role="status">
        {advice.by === "model" ? (
          <>
            <p>
              <strong>The desk takes this brief.</strong> {advice.reason}
            </p>
            {advice.deliverable && <p>What the agent would deliver: {advice.deliverable}</p>}
          </>
        ) : (
          <p>
            <strong>{advice.reason}</strong> {advice.unreviewed?.reason}
          </p>
        )}
        <p class="field-hint">The desk reads the brief once more when you sign, with the price and the terms, and that reading decides.</p>
        {!advice.complete && ask("Check the brief again")}
      </div>
    );
  }
  return (
    <div class="stack-sm">
      <p class="field-hint">{earlier ? "The desk checked an earlier version of this brief. Check this one before you ask for a quote." : "Before you ask for a quote, the desk reads the brief and says whether it takes it. Nothing is recorded or charged."}</p>
      {ask("Check the brief")}
    </div>
  );
}

function BriefStep({ build, update, locked, err, answer }: StepProps & { answer: ComponentChildren }) {
  const p = build.product;
  const briefHint =
    p === "run" ? (
      "Say what to try and what counts as done: sign up, make a first paid call, and note each place a stranger would get stuck. The brief is public: it is part of the terms the agent's record links to."
    ) : p === "seat" ? (
      "What the seat is for this month, on the record in its terms. Messages carry the work itself, so say who it works for and what it must never do in each message that needs it. The brief is public: it is part of the terms the agent's record links to."
    ) : (
      <>
        <p>What you need done and what a good result looks like. The agent works from this alone, so name the sources, the format and anything it must not do.</p>
        <p>{p === "job" ? "Your reviewer judges the work against it. " : ""}The brief is public: it is part of the terms the agent's record links to, whoever can read the report.</p>
      </>
    );
  return (
    <fieldset disabled={locked} class="stack">
      <legend class="visually-hidden">Brief</legend>
      {p === null && <p class="field-hint">The brief works for any engagement. Choose one under Engagement to see what else it needs.</p>}
      {p === "job" && (
        <Field id="c-title" label="Title" hint="A short name for the job. It appears on the job and on the agent's public record." error={err("title")} count={count(build.job.title, LIMITS.title[1])}>
          <input type="text" {...described("c-title", { hint: true, error: err("title") })} value={build.job.title} maxLength={LIMITS.title[1] + 20} onInput={(e) => update({ job: { ...build.job, title: e.currentTarget.value } })} placeholder="Market scan of x402 sellers" autoComplete="off" />
        </Field>
      )}
      {p === "run" && (
        <Field id="c-docsUrl" label="Docs address" hint="The public page the agent starts from, such as your quickstart. The agent is told to work from your docs alone." error={err("docsUrl")}>
          <input type="url" {...described("c-docsUrl", { hint: true, error: err("docsUrl") })} value={build.run.docsUrl} onInput={(e) => update({ run: { ...build.run, docsUrl: e.currentTarget.value.trim() } })} placeholder="https://docs.example.com/quickstart" autoComplete="url" spellcheck={false} />
        </Field>
      )}
      <Field id="c-brief" label={p === "run" ? "What a new customer should do" : "Brief"} hint={briefHint} error={err("brief")} count={count(build.brief, LIMITS.brief[1])}>
        <textarea {...described("c-brief", { hint: true, error: err("brief") })} value={build.brief} rows={p === "job" ? 7 : 6} onInput={(e) => update({ brief: e.currentTarget.value })} placeholder={p === "run" ? "Sign up from the docs, make a first paid call, and note every place a new customer would get stuck." : p === "seat" ? "Each week, find new x402 sellers on Base and keep notes on what each one charges." : "Find the five largest x402 sellers on Base and list each with its price, what it sells and a source."} />
      </Field>
      {p !== null && answer}
    </fieldset>
  );
}

function SkillsStep({ build, update, locked, err, catalog, reach, conflicts, filters, onFilters, sheet, onSheet, uploads, onReread }: StepProps & { catalog: Catalog; reach: Reach; conflicts: Conflict[]; filters: Filters; onFilters: (f: Filters) => void; sheet: string | null; onSheet: (id: string | null) => void; uploads: ComponentChildren; onReread: () => void }) {
  if (!takesSkills(build.product)) {
    return (
      <div class="stack-sm">
        <p>A run works from the docs you name. It loads the built-in skills and reads any skill listed in the catalog when the brief needs it, so it takes no skills of your choosing.</p>
        <p class="muted">Catalog skills come with a job, which loads exactly the ones you pick, or a monthly seat, which can also load skills you upload.</p>
      </div>
    );
  }
  const job = build.product === "job";
  const toggle = (id: string) => {
    if (build.skills.includes(id)) {
      const { [id]: _, ...versions } = build.versions;
      return update({ skills: build.skills.filter((s) => s !== id), versions });
    }
    update({ skills: [...build.skills, id], versions: chosenAt(build.versions, [id], catalog.listings) });
  };
  const error = err("skills");
  const open = sheet ? catalog.listings?.find((l) => l.id === sheet) ?? null : null;
  const moved = changedOf(build, catalog.listings);
  return (
    <div class="stack">
      <p>
        A skill teaches the agent one product: how to use it, which hosts it may call and what it may spend there. Each line shows what it reaches, spends, pays and needs.
        {job ? " The job loads exactly the skills you pick, at the version shown, and no others. Skills that need a secret, such as an API key, come with a monthly seat." : ""}
      </p>
      {moved.length > 0 && <Updated ids={moved} build={build} listings={catalog.listings ?? []} locked={locked} onRead={onSheet} onKeep={(ids) => update({ versions: chosenAt(build.versions, ids, catalog.listings) })} />}
      {error && (
        <p class="field-error" id="c-skills" role="alert" tabIndex={-1}>
          {error}
        </p>
      )}
      <Loadout listings={catalog.listings} chosen={build.skills} onRemove={toggle} locked={locked} limit={SKILL_LIMIT} />
      <div class="skill-browser" data-sheet={open ? "true" : undefined}>
        <SkillPicker catalog={catalog} chosen={build.skills} onToggle={toggle} locked={locked} filters={filters} onFilters={onFilters} sheet={sheet} onSheet={onSheet} conflicts={conflicts} />
        {open && (
          <SkillSheet
            listing={open}
            catalog={catalog}
            chosen={build.skills.includes(open.id)}
            onToggle={() => toggle(open.id)}
            onClose={() => {
              onSheet(null);
              requestAnimationFrame(() => document.getElementById(`c-skill-${open.id}`)?.focus());
            }}
            locked={locked}
          />
        )}
      </div>
      {!job && uploads}
      <ReachSheet reach={reach} chosen={build.skills.length + (job ? 0 : build.uploads.length)} conflicts={conflicts} id="skills-reach" onRetry={onReread} job={job} />
    </div>
  );
}

/** Chosen skills listed at a newer version since they were chosen: read it, then keep it, before the quote names it. */
function Updated({ ids, build, listings, locked, onRead, onKeep }: { ids: string[]; build: Build; listings: readonly Listing[]; locked: boolean; onRead: (id: string) => void; onKeep: (ids: string[]) => void }) {
  return (
    <Notice tone="gold" role="status" title={ids.length === 1 ? `${ids[0]} has a new version` : `${ids.length} skills have new versions`}>
      <ul class="stack-sm">
        {ids.map((id) => {
          const now = listings.find((l) => l.id === id);
          return (
            <li key={id}>
              <strong>{id}</strong>: you chose version {build.versions[id]?.version}, and version {now?.version} is listed now. The quote names the version listed when you ask for it.{" "}
              <Button size="sm" onClick={() => onRead(id)}>
                Read version {now?.version}
              </Button>
            </li>
          );
        })}
      </ul>
      <div class="btn-row">
        <Button size="sm" kind="solid" disabled={locked} onClick={() => onKeep(ids)}>
          {ids.length === 1 ? "Keep the new version" : "Keep the new versions"}
        </Button>
      </div>
    </Notice>
  );
}

function TermsStep({ build, update, locked, err, now }: StepProps & { now: number }) {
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
  if (build.product === "run") {
    const run = build.run;
    const set = (patch: Partial<Build["run"]>) => update({ run: { ...run, ...patch } });
    return (
      <fieldset disabled={locked} class="stack">
        <legend class="visually-hidden">Terms</legend>
        <p class="muted">Payments the agent makes to your own product are labelled Commissioned on its public record, so they never count as demand. Payments to your product's site count as yours already; add any other address you are paid at.</p>
        <Field id="c-payees" label="Payment addresses" optional hint="One address per line, at most 20." error={err("payees")}>
          <textarea class="mono" {...described("c-payees", { hint: true, error: err("payees") })} value={run.payees} rows={3} onInput={(e) => set({ payees: e.currentTarget.value })} placeholder="0x…" spellcheck={false} />
        </Field>
        <fieldset>
          <legend>Who can read the report</legend>
          <div class="choices" data-cols="2">
            <label class="choice">
              <input type="radio" name="c-run-visibility" checked={run.visibility === "public"} onChange={() => set({ visibility: "public" })} />
              <strong>Anyone with its link</strong>
              <span class="muted">A run's report is made to be shared, and opens with who commissioned it.</span>
            </label>
            <label class="choice">
              <input type="radio" name="c-run-visibility" checked={run.visibility === "parties"} onChange={() => set({ visibility: "parties" })} />
              <strong>Only you</strong>
              <span class="muted">You sign in with your wallet to read it. Its hashes are public, and so are the terms, brief included.</span>
            </label>
          </div>
        </fieldset>
      </fieldset>
    );
  }
  const job = build.job;
  const set = (patch: Partial<Build["job"]>) => update({ job: { ...job, ...patch } });
  const bond = `${config.workerBondBps / 100}%`;
  return (
    <fieldset disabled={locked} class="stack">
      <legend class="visually-hidden">Terms</legend>
      <Field id="c-amount" label="Price" hint={`The whole price, from ${usdg(config.prices.jobMin)} to ${usdg(config.prices.jobMax)}. You lock it in the job when you fund it, and it is paid to the agent only when the work is accepted. Once your payment is in, the agent posts a bond of ${bond} of it.`} error={err("amount")}>
        <div class="input-suffix">
          <input type="text" inputMode="decimal" class="mono" {...described("c-amount", { hint: true, error: err("amount") })} value={job.amount} onInput={(e) => set({ amount: e.currentTarget.value.replace(",", ".") })} placeholder="10" autoComplete="off" />
          <span>USDG</span>
        </div>
      </Field>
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
            {config.minWorkSeconds ? ` Fund it by ${dateTime(job.deadline - config.minWorkSeconds)}: the agent takes the job only if your payment lands by then, and posts its bond when it starts. The quote gives the exact time.` : ""}
          </p>
        )}
      </Field>
      <fieldset>
        <legend>Who reviews the work</legend>
        <p class="field-hint">The reviewer reads the report and accepts it, which pays the agent, or rejects it, which credits you the price and the agent's bond, less the reviewer's fee. If nobody rules in time, your price comes back to you and the agent keeps only its own bond, less Shipped's fee on it.</p>
        <div class="choices" data-cols="2">
          <label class="choice">
            <input type="radio" name="c-reviewer" checked={job.reviewer === "council"} onChange={() => set({ reviewer: "council" })} />
            <strong>Shipped's council</strong>
            <span class="muted">The council reads the report and rules on it. Its fee of {usdg(COUNCIL_MIN_FEE)} comes out of the price. The report is public, because the council reads it without signing in.</span>
          </label>
          <label class="choice">
            <input type="radio" name="c-reviewer" checked={job.reviewer === "wallet"} onChange={() => set({ reviewer: "wallet" })} />
            <strong>A second wallet of yours</strong>
            <span class="muted">That wallet reads the report and accepts or rejects it. No fee.</span>
          </label>
        </div>
      </fieldset>
      {job.reviewer === "wallet" && (
        <>
          <Field id="c-reviewerWallet" label="Reviewer wallet" hint="Use a different wallet from the one that pays: a rejection refunds the paying wallet. Shipped's registry refuses the paying wallet as reviewer, and so does this form." error={err("reviewerWallet")}>
            <input type="text" class="mono" {...described("c-reviewerWallet", { hint: true, error: err("reviewerWallet") })} value={job.reviewerWallet} onInput={(e) => set({ reviewerWallet: e.currentTarget.value.trim() })} placeholder="0x…" autoComplete="off" spellcheck={false} />
          </Field>
          <fieldset>
            <legend>Who can read the report</legend>
            <div class="choices" data-cols="2">
              <label class="choice">
                <input type="radio" name="c-job-visibility" checked={job.visibility === "parties"} onChange={() => set({ visibility: "parties" })} />
                <strong>You and your reviewer</strong>
                <span class="muted">Each of you signs in with your wallet to read it. Its hashes are public, and so are the terms, brief included.</span>
              </label>
              <label class="choice">
                <input type="radio" name="c-job-visibility" checked={job.visibility === "public"} onChange={() => set({ visibility: "public" })} />
                <strong>Anyone with its link</strong>
                <span class="muted">Useful when you want to share the result.</span>
              </label>
            </div>
          </fieldset>
        </>
      )}
    </fieldset>
  );
}

function WalletStep({ build }: { build: Build }) {
  const { config } = useApp();
  const caps = capsOf(config);
  const markup = config.seats.markupBps;
  return (
    <div class="stack">
      <p>The agent pays for what the work needs from its own wallet, which the desk funds. These are the most it may spend. They are the desk's limits and apply to every hire; there is nothing to set here.</p>
      {caps.length === 0 ? (
        <p class="muted">This desk publishes no spending caps, so its agents make no payments.</p>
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
      {build.product === "seat" && (
        <div class="stack-sm">
          <h3>The seat's month</h3>
          <p>
            Model use up to {usdg(config.seats.modelCap)} and spending up to {usdg(config.seats.spendCap)} each month. At either allowance the seat takes no new messages until you top it up or the next month starts.
          </p>
          <p class="muted">Usage is billed with your next renewal quote{markup > 0 ? `, with a handling fee of ${markup / 100}%` : ", with no handling fee"}. Nothing is taken from your wallet without your signature on a quote or a top-up.</p>
        </div>
      )}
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

function ReviewStep({
  build,
  problems,
  hire,
  stale,
  quoting,
  checking,
  twin,
  onLater,
  onAsk,
  onGoTo,
  onChange,
  onDone,
  beforePay,
  reach,
  unused,
}: {
  build: Build;
  problems: ReturnType<typeof problemsOf>;
  hire: Hire | null;
  stale: boolean;
  quoting: ReturnType<typeof useQuote>;
  checking: boolean;
  twin: ComponentChildren;
  onLater: (hire: Hire, deadline: number) => void;
  onAsk: () => void;
  onGoTo: (key: StepKey, field?: string) => void;
  onChange: (hire: Hire, phase: Phase, error: unknown) => void;
  onDone: (result: HireResult) => void;
  beforePay: (hire: Hire) => Promise<void>;
  reach: ComponentChildren;
  unused: boolean;
}) {
  const { config, session, saved } = useApp();
  const blockers = STEPS.flatMap((s) => Object.entries(problems[s.key]).map(([field, message]) => ({ step: s, field, message: message! })));
  const closed = !config.takesWork || (build.product !== null && openFor(config, build.product) !== null);
  const oldSigned = Boolean(hire && saved.hire(hire.quote.quoteId)?.signature);

  // The flow stays mounted while it runs, task id or not: unmounting it would stop the hire between two signatures.
  if (hire && !stale) return <>{reach}<QuoteInline key={hire.quote.quoteId} hire={hire} onAskAgain={onAsk} onEdit={() => onGoTo("engagement")} onChange={onChange} onDone={onDone} beforePay={beforePay} onLater={onLater} note={unused && !hire.signature ? UNUSED : null} /></>;

  return (
    <div class="stack">
      {reach}
      {stale && (
        <Notice title="The build changed after this quote" role="status">
          <p>The quote is for the build as it was. Ask for a new one to sign the build as it is now. {oldSigned ? "Your wallet signed the old one, and the signature was not sent to the desk." : "Nothing was signed with the old one."} Nothing was charged.</p>
        </Notice>
      )}
      {build.confirmed.includes("review") && blockers.length > 0 && (
        <div class="stack-sm" role="alert">
          <p>Before a quote, these need a fix:</p>
          <ul class="legend">
            {blockers.map((b) => (
              <li key={`${b.step.key}-${b.field}`}>
                <button type="button" class="text-button" onClick={() => onGoTo(b.step.key, b.field)}>
                  {b.step.no} {b.step.title}
                </button>
                : {b.message}
              </li>
            ))}
          </ul>
        </div>
      )}
      {twin}
      {quoting.error !== null && <ProblemNotice error={quoting.error} onRetry={quoting.retry} retryLabel="Dismiss" />}
      <Button kind="solid" size="lg" busy={quoting.busy || checking} disabled={closed} onClick={onAsk} block>
        {checking ? "The desk is reading the brief" : quoting.busy ? "Asking the desk" : stale ? "Ask for a new quote" : session ? "Get a quote" : "Connect a wallet and get a quote"}
      </Button>
      <p class="field-hint">The quote names the agent, its record and every term. A quote is free, signs nothing and is held for an hour.</p>
    </div>
  );
}

function QuoteInline({ hire: initial, onAskAgain, onEdit, onChange, onDone, beforePay, onLater, note }: { hire: Hire; onAskAgain: () => void; onEdit: () => void; onChange: (hire: Hire, phase: Phase, error: unknown) => void; onDone: (result: HireResult) => void; beforePay: (hire: Hire) => Promise<void>; onLater: (hire: Hire, deadline: number) => void; note: string | null }) {
  const flow = useHireFlow(initial, { onChange, onDone, beforePay });
  const { hire, phase, left } = flow;
  const terms = hire.quote.terms;

  useEffect(() => {
    if (phase === "review") requestAnimationFrame(() => document.getElementById("review-title")?.focus());
  }, [phase]);

  return (
    <div class="stack">
      <div class="row">
        <Stamp word={hire.signature ? "Pending" : left.open ? "Quoted" : "Expired"} tone={hire.signature || left.open ? "live" : "plain"} size="sm" />
        <span class="muted">{hire.signature ? "Signed. Pending until the chain confirms the hire." : left.open ? `Agent ${terms.agentId} · ${left.words}` : "This quote can no longer be signed."}</span>
      </div>
      <dl class="terms" aria-label="What you sign">
        {termsFields(hire.quote).map((f) => (
          <Fragment key={f.k}>
            <dt>{f.k}</dt>
            <dd>{f.v}</dd>
          </Fragment>
        ))}
      </dl>
      <HireFlowBody
        flow={flow}
        onAskAgain={onAskAgain}
        onEdit={onEdit}
        headingLevel={3}
        note={note}
        refusal={(error, retry) => {
          const deadline = laterOf(error);
          return deadline === null ? null : <Later deadline={deadline} onUse={() => onLater(hire, deadline)} onRetry={retry} />;
        }}
      />
    </div>
  );
}

function DraftLabel({ build, hire, phase, active = false }: { build: Build; hire: Hire | null; phase: Phase; active?: boolean }) {
  const { config } = useApp();
  const stamp = hire ? <Stamp word={active ? "Active" : hire.signature ? "Pending" : phase === "review" ? "Reviewing" : "Quoted"} tone="live" /> : undefined;
  if (build.product === "job") {
    const job = build.job;
    const reviewer = job.reviewer === "council" ? "Shipped's council" : job.reviewerWallet || "A wallet of yours";
    return (
      <Label
        draft={!hire}
        no={hire ? "Quoted" : "Draft"}
        band={hire ? `Job · Agent ${hire.quote.terms.agentId}` : "Job · Not quoted yet"}
        title={job.title.trim() || "Your job's title"}
        titleEmpty={!job.title.trim()}
        sub={build.brief.trim() || undefined}
        fields={[
          { k: "Price", v: job.amount ? `${job.amount} USDG` : "Not set", big: true },
          { k: "Due", v: job.deadline ? dateTime(job.deadline) : "Not set" },
          { k: "Reviewer", v: reviewer.startsWith("0x") ? <span class="addr">{reviewer}</span> : reviewer, wide: true },
          { k: "Report", v: job.reviewer === "council" || job.visibility === "public" ? "Public" : "You and the reviewer" },
          { k: "Bond", v: `${config.workerBondBps / 100}% of the price` },
        ]}
        foot={stamp}
      />
    );
  }
  if (build.product === "run") {
    const host = hostOf(build.run.docsUrl);
    return (
      <Label
        draft={!hire}
        no={hire ? "Quoted" : "Draft"}
        band={hire ? `Run · Agent ${hire.quote.terms.agentId}` : "Run · Not quoted yet"}
        title={host ? `Commissioned run of ${host}` : "Your product's run"}
        titleEmpty={!host}
        sub={build.brief.trim() || undefined}
        fields={[
          { k: "Price", v: usdg(hire?.quote.terms.price.amount ?? config.prices.run), big: true },
          { k: "Paid", v: "Now, over x402" },
          { k: "Held", v: "In the desk's till until delivery", wide: true },
          { k: "Report", v: build.run.visibility === "public" ? "Public" : "Only you" },
          { k: "If it fails", v: "Paid back to you" },
        ]}
        foot={stamp}
      />
    );
  }
  if (build.product === "seat") {
    return (
      <Label
        draft={!hire}
        no={build.renew ? `Seat ${build.renew}` : hire ? "Quoted" : "Draft"}
        band={hire ? `Seat · Agent ${hire.quote.terms.agentId}` : build.renew ? "Seat · Renewal, not quoted yet" : "Seat · Not quoted yet"}
        title={build.renew ? "Monthly seat, renewed" : "Monthly seat"}
        sub={build.brief.trim() || undefined}
        fields={[
          { k: "Price", v: hire ? usdg(hire.quote.terms.price.amount) : `${usdg(config.prices.seat)} a month`, big: true },
          { k: "Skills", v: build.skills.length + build.uploads.length ? `${build.skills.length} from the catalog${build.uploads.length ? `, ${build.uploads.length} of your own` : ""}` : "None yet" },
          { k: "Includes", v: <>Model use up to {usdg(config.seats.modelCap)} and spending up to {usdg(config.seats.spendCap)} each month. More can be paid in advance.</>, wide: true },
          { k: "Paid", v: "Now, over x402" },
          { k: "Report", v: "Only you" },
        ]}
        foot={stamp}
      />
    );
  }
  return (
    <Label
      draft
      no="Draft"
      band="Not chosen yet"
      title="Your agent"
      titleEmpty
      sub={build.brief.trim() || undefined}
      fields={[{ k: "Engagement", v: "Choose a job, a run or a seat", wide: true }]}
    />
  );
}

/** What is due now and what the agent may spend later: two figures, never added together. */
function OrderLine({ build, hire }: { build: Build; hire: Hire | null }) {
  const { config } = useApp();
  const due = dueNow(build, config, hire ? BigInt(hire.quote.terms.price.amount) : null);
  const later = spendLater(build, config);
  const dueNote =
    build.product === null
      ? "Choose the engagement"
      : due.units === null
        ? "Set the price under Terms"
        : build.product === "job"
          ? "Locked in the Shipped job until the work is accepted"
          : build.product === "run"
            ? "Held in the till until the report is delivered"
            : build.renew && due.from !== "quote"
              ? "The month's fee, plus usage since your last bill"
              : "The month's fee, released from the till as the month passes";
  const laterLine =
    build.product === null
      ? { amount: "Not set", note: "Set by the engagement" }
      : later.month
        ? { amount: `Model use up to ${usdg(later.month.model)}, spending up to ${usdg(later.month.spend)}`, note: "This month, billed with a renewal quote" }
        : later.caps.length
          ? { amount: `Up to ${perChain(later.caps, (c) => c.perTask, "a task")}`, note: "From the agent's own wallet, which the desk funds. Not billed to you" }
          : { amount: "Nothing", note: "This desk's agents make no payments" };
  return (
    <section class="order-line" aria-labelledby="order-title">
      <div class="order-line-row">
        <h2 id="order-title" class="visually-hidden">
          Order
        </h2>
        <dl>
          <div>
            <dt>Due now</dt>
            <dd class="mono">{due.units === null ? "Not set" : usdg(due.units)}</dd>
            <dd class="order-note">
              {dueNote}
              {due.from === "quote" ? ", as quoted" : ""}
            </dd>
          </div>
          <div>
            <dt>The agent may spend later</dt>
            <dd class="mono">{laterLine.amount}</dd>
            <dd class="order-note">{laterLine.note}</dd>
          </div>
        </dl>
        <p class="order-note">Nothing is charged until you sign in your wallet.</p>
      </div>
    </section>
  );
}


const STATE_WORD: Record<Figure["state"], string> = { draft: "Not signed", pending: "Pending", active: "Active" };
const TRACK_STATE = { absent: undefined, hollow: undefined, solid: "done", struck: "stopped" } as const;

/**
 * The figure as a plain strip of its seven parts and its fittings, with each one's state in words, the labels pinned to
 * it, and a polite line that says what changed. The form never waits on it, and the drawing adds nothing to it.
 */
function FigureStrip({ figure, drawn }: { figure: Figure; drawn: boolean }) {
  const before = useRef<Figure | null>(null);
  const [line, setLine] = useState("");
  useEffect(() => {
    const said = before.current ? changeLine(before.current, figure) : null;
    before.current = figure;
    if (said) setLine(said);
  }, [JSON.stringify(figure)]);
  const { engagement, skills, wallet, network, deliverable } = figure.labels;
  const fitted = figure.fittings.length;
  const fitStatus: PartStatus = !fitted ? "absent" : figure.fittings.some((f) => f.status === "struck") ? "struck" : figure.fittings.some((f) => f.status === "hollow") ? "hollow" : "solid";
  return (
    <section class={`figure-slot figure-strip stack-sm${drawn ? " visually-hidden" : ""}`} aria-labelledby="figure-title">
      <h2 id="figure-title" class="caps">
        The agent so far · {STATE_WORD[figure.state]}
      </h2>
      <ol class="track" aria-label="Its seven parts and its fittings">
        {PARTS.map((p) => {
          const part = figure.parts[p.key];
          return (
            <li key={p.key} data-state={TRACK_STATE[part.status]} data-status={part.status}>
              <span class="bar" aria-hidden="true" />
              <span>{partWords(p.key, part)}</span>
            </li>
          );
        })}
        <li data-state={TRACK_STATE[fitStatus]} data-status={fitStatus}>
          <span class="bar" aria-hidden="true" />
          <span>{fittingWords(figure)}</span>
        </li>
      </ol>
      <dl class="figure-labels">
        <div>
          <dt>Engagement</dt>
          <dd>{engagement ? PRODUCT_WORD[engagement] : "Not chosen yet"}</dd>
        </div>
        <div>
          <dt>Skills</dt>
          <dd>
            {skills.catalog} of {skills.limit}
            {skills.own ? `, ${skills.own} of your own` : ""}
            {fitted > skills.shown ? `, ${skills.shown} on the agent` : ""}
          </dd>
        </div>
        <div>
          <dt>Wallet</dt>
          <dd>{wallet}</dd>
        </div>
        <div>
          <dt>Network</dt>
          <dd>{network}</dd>
        </div>
        {deliverable && (
          <div>
            <dt>Delivers</dt>
            <dd>{deliverable}</dd>
          </div>
        )}
      </dl>
      <p class="visually-hidden" role="status" aria-live="polite">
        {line}
      </p>
    </section>
  );
}
