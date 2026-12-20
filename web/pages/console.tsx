import { Fragment, type ComponentChildren } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { COUNCIL_MIN_FEE } from "@shippedcalls/sdk";
import type { Hire } from "../../src/client.ts";
import type { RosterEntry } from "../../src/roster.ts";
import { formatUnits, type Address } from "viem";
import { LEGEND } from "../../src/marks.ts";
import { A, useApp, usePage } from "../app.tsx";
import { adviceOf, arrival, capsOf, seatCapsOf, changedOf, chosenAt, pinnedElsewhere, roomy, openBuild, takesSkills, declinedAtSigning, draftOf, linkFor, dueNow, emptyBuild, withFixedPrice, hasContent, nextStep, problemsOf, progressLine, progressOf, readyToQuote, requestOf, sameRequest, spendLater, statusOf, STEPS, stepOf, SKILL_LIMIT, draftFigureOf, unitsOf, withFigure, withLink, type Build, type Cap, type Change, type Progress, type Status, type StepKey } from "../console.ts";
import { drafts, twinOf } from "../drafts.ts";
import type { Advice } from "../../src/screen.ts";
import { DeskRefusal } from "../../src/client/errors.ts";
import { chainName, dateTime, jobMinimum, jobPrice, plural, relative, short, usdg } from "../format.ts";
import { bondLine, councilShort, fromLocalInput, LIMITS, openFor, partsAllowed, presetDeadline, saved as savedIn, spread, together, toLocalInput, withParts, type Errors, type PartForm, type Store } from "../hire.ts";
import type { Capacity } from "../../src/shapes.ts";
import { href, type Product } from "../routes.ts";
import { Button, Copy, described, Field, Notice, ProblemNotice, Stamp, useNow } from "../ui.tsx";
import { useQuote } from "./hire.tsx";
import { conflictsOf, noFilters, reachOf, type Conflict, type Filters, type Reach } from "../catalog.ts";
import { Loadout, ReachSheet, SkillPicker, SkillSheet, useCatalog, useWide, type Catalog } from "./skills.tsx";
import { AfterSign, filesOf, forgetFiles, keepFiles, UploadPanel, WhatBecomesPublic } from "./uploads.tsx";
import { poseOf, seedOf } from "../figure.ts";
import { Figure3D } from "../figure3d.tsx";
import { problemOf, type Problem } from "../errors.ts";
import { bundleOf, type Report } from "../skills.ts";
import { replaceStaged, secretsNeeded, stageOf, uploadConflicts, type Staged } from "../uploads.ts";
import { shown, type Listing, type Terms } from "../types.ts";
import type { HireResult } from "./hire-flow.tsx";
import { HireFlowBody, PausedNotice, termsFields, useHireFlow, type Phase } from "./hire-flow.tsx";
import { InviteNotice, RedeemInvite, useInviteGate } from "../invite.tsx";
import { WorkroomFields } from "./workroom.tsx";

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
  return terms?.figure ? draftFigureOf({ id: terms.figure.seed, version: terms.figure.version }) : null;
}

/** The step whose answer brings each piece of the agent: its light lifts off the field answered there. */

const STATUS_WORD: Record<Status | "active", string> = { todo: "To do", done: "Done", problem: "Needs a fix", info: "To read", none: "Not used", pending: "Pending", active: "Active" };
const PRODUCT_WORD: Record<Product, string> = { job: "A job", run: "A commissioned run", seat: "A monthly seat" };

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
  const { config, session, saved, navigate, anon } = useApp();
  const now = useNow(30_000);
  const [arrived] = useState(() => startBuild(renew, fragment));
  const [draftBuild, setBuild] = useState<Build>(arrived.build);
  const build = useMemo(() => withFixedPrice(draftBuild, config), [draftBuild, config]);
  const [offer, setOffer] = useState<Offer>(arrived.offer);
  const [hire, setHire] = useState<Hire | null>(() => (build.quoteId ? saved.hire(build.quoteId) : null));
  const [phase, setPhase] = useState<Phase>("terms");
  // The client's own Anthropic API key, held by this page alone: never in the build, a draft or a saved hire.
  const [modelKey, setModelKey] = useState("");
  const ownKey = config.modelKeys === true && modelKey.trim() !== "" && !openBuild(build);
  // An address for email updates on a job or a run: held by this page alone, like the key, never in a draft or a saved hire.
  const [notifyEmail, setNotifyEmail] = useState("");
  const notify = config.notices === true && (build.product === "job" || build.product === "run") && notifyEmail.trim() !== "";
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
    update({ quoteId: kept.quote.quoteId, ...(build.renew && seat ? { figure: draftFigureOf({ id: seat.seed, version: seat.version }) } : {}) });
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
  // The desk refused the payment because a skill of the client's own did not reach it: the Skills step says what to do.
  const [unsent, setUnsent] = useState(false);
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
    // The effect runs after the page paints, so the build is read as it is now: a field typed since the link opened
    // is the client's and stays.
    setBuild((b) => {
      const next = arrival(b, fragment);
      setOffer(next.offer);
      return next.build;
    });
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
  const stale = Boolean(hire && !hire.signature && (!readyToQuote(problems) || !sameRequest(hire.request, requestOf(build, hire.request.client as Address, config)) || (ownKey && !hire.ownKey)));
  const title = build.renew ? `Renew seat ${build.renew}` : build.product === "job" ? "Hire an agent for a job" : build.product === "run" ? "Commission a run" : build.product === "seat" ? "Take a monthly seat" : "Hire an agent";
  usePage(title);

  function update(patch: Partial<Build>) {
    setBuild((b) => ({ ...withFixedPrice(b, config), ...patch }));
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

  /**
   * Asks the desk about the brief as it stands. Its answer is kept with the draft it read; a later edit sets it aside.
   * A connected wallet's checks go through its reader, which sends the wallet's signature for full
   * reviews once it has one; `sign` asks the wallet for it, after the client chose to.
   */
  const checkBrief = async (sign = false): Promise<Advice | null> => {
    const draft = draftOf(build);
    if (!draft || Object.keys(problems.brief).length || (adviceOf(build) && !sign)) return adviceOf(build);
    const key = JSON.stringify(draft);
    setChecking(key);
    setCheckProblem(null);
    try {
      const request = { ...draft, ...(session ? { client: session.account } : {}) };
      const answer = session ? await session.reader.checkBrief(request, { sign }) : await anon.checkBrief(request);
      setBuild((b) => (JSON.stringify(draftOf(withFixedPrice(b, config))) === key ? { ...b, check: { for: draft, advice: answer } } : b));
      return answer;
    } catch (e) {
      // A signature the client turned down leaves the answer the desk already gave.
      if (sign && adviceOf(build)) return adviceOf(build);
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
  const declined = (h: Hire, detail: string) => {
    saved.forget(h.quote.quoteId);
    setHire(null);
    setPhase("terms");
    setBuild((b) => ({ ...declinedAtSigning(b, detail), quoteId: null }));
    goTo("brief", "brief");
  };

  const askQuote = async (anew = false) => {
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
      const request = requestOf(build, client, config);
      // The same build signed in another tab, or hired before, is never quoted again without the client saying so.
      const same = twinOf(saved.hires(), request);
      if (same && !(same.taskId && anew)) {
        setTwin(same);
        return null;
      }
      if (notify && !EMAIL.test(notifyEmail.trim())) return null;
      return { ...request, ...(ownKey ? { modelKey: modelKey.trim() } : {}), ...(notify ? { notifyEmail: notifyEmail.trim() } : {}) };
    }, () => undefined);
  };

  /**
   * After the engagement is signed and before it is paid, the seat's own skills named in its terms go to the desk,
   * staged against the quote. A skill whose files this tab no longer holds is not sent, and the desk then refuses the
   * payment naming it; anything that fails stops the payment, and Try again sends it again from the signature.
   */
  const stage = async (h: Hire) => {
    for (const u of shown(h.quote.terms as Terms, h.quote.private).uploads ?? []) {
      const bundle = filesOf(u.hash);
      if (bundle) await anon.stageSkill(h.quote.quoteId, bundle);
    }
  };

  /** Clears this tab's build. A signed hire stays in the browser and is listed at the top until it is finished. */
  const startNew = () => {
    book().drop(build);
    if (hire && !hire.signature) saved.forget(hire.quote.quoteId);
    setBuild(withFigure(emptyBuild()));
    setUnsent(false);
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
    setUnsent(false);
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
    engagement: build.renew ? `Renewal of seat ${build.renew}` : build.product ? `${PRODUCT_WORD[build.product]}${build.agent ? `, agent ${build.agent}` : ""}` : "Not chosen yet",
    brief: checking === draftKey ? `${briefSummary(build)} · checking with the desk` : advice?.decision === "declined" ? "Declined by the desk" : advice?.complete ? `${briefSummary(build)} · accepted by the desk` : briefSummary(build),
    skills: skillsSummary(build),
    terms: termsSummary(build, now),
    wallet: build.product === "seat" && Object.keys(seatCapsOf(build)).length ? "Caps of your own on the seat's usage" : walletSummary(capsOf(config)),
    review: !hire ? "Not quoted yet" : seatActive ? `Seat ${build.seat?.agentId ?? ""} is active` : hire.signature ? "Signed, pending until the hire is recorded" : stale ? "Quote out of date: the build changed" : phase === "review" ? "Reviewing what you sign" : `Quoted, agent ${hire.quote.terms.agentId}`,
  };

  const recorded = Boolean(hire?.taskId);
  const paid = build.product === "job" ? Boolean(hire?.funded) : recorded;
  const pose = poseOf({ build, problems, verdict: advice?.decision === "declined" ? "declined" : advice?.complete ? "accepted" : null, recorded, paid });
  const progress = progressOf(build, problems, { signed: Boolean(hire?.signature), recorded, paid, active: seatActive });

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
            <p class="lede">
              Fill in six steps in any order. Review your quote before signing.
              {!build.renew && !locked && (!config.team || config.team.bundleMax >= 2) && (
                <> <A href={href.seats()}>Hire a team</A> for shared limits and one payment.</>
              )}
            </p>
            <p class="field-hint copy">
              <Copy text={`${location.origin}${link}`} label="Copy the link to this build" /> The link holds the engagement, the skills, the terms and the picture of the order. Your brief stays in this browser.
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
          {offer && <LinkOffer offer={offer} short={offer.link.product === "job" ? councilShort(withLink(build, offer.link).job, config) : null} onUse={() => {
            setBuild((b) => withLink(b, offer.link));
            setOffer(null);
          }} onKeep={() => setOffer(null)} />}
          <Waiting hires={saved.hires().filter((h) => h.signature && !h.taskId && h.quote.quoteId !== build.quoteId)} kept={book().elsewhere(build)} onContinue={hasContent(build) ? null : (kept) => {
            setBuild(withFigure(kept));
            setHire(kept.quoteId ? saved.hire(kept.quoteId) : null);
            setOpen("review");
          }} />
          <RedeemInvite />
          <EntryNotice build={build} />
          <OrderNews progress={progress} open={open} />
          <ol class="build-sheet" aria-label="Build sheet">
            {step("engagement", <EngagementStep build={build} update={update} locked={locked} err={err} />)}
            {step("brief", <BriefStep build={build} update={update} locked={locked} err={err} answer={<BriefAnswer advice={advice} earlier={build.check !== null && !advice} checking={checking === draftKey} problem={checkProblem} onCheck={checkNow} onSign={session ? () => void checkBrief(true) : null} locked={locked} />} />)}
            {step("skills", <>{unsent && <Notice tone="ink" role="alert" title="Your skill's files did not reach the desk"><p>Add it again here, then ask for the quote again.</p></Notice>}<SkillsStep build={build} update={update} locked={locked} err={err} catalog={catalog} reach={reach} conflicts={conflicts} filters={filters} onFilters={setFilters} sheet={sheet} onSheet={setSheet} onReread={reread} uploads={<UploadPanel uploads={build.uploads} checked={checked} onChecked={onChecked} onRemove={removeUpload} locked={locked} conflicts={conflicts} />} /></>)}
            {step("terms", <TermsStep build={build} update={update} locked={locked} err={err} now={now} />)}
            {step("wallet", <WalletStep build={build} update={update} locked={locked} err={err} />)}
            {step(
              "review",
              build.seat ? (
                <AfterSign seat={build.seat} holder={(hire?.request.client as Address | undefined) ?? null} staged={hire && shown(hire.quote.terms as Terms, hire.quote.private).uploads?.length ? hire.quote.quoteId : null} uploads={build.uploads} secrets={needed} unread={reach.unread} onUploaded={onUploaded} onLeave={done} onActive={() => setSeatActive(true)} onStartNew={startNew} />
              ) : (
                <ReviewStep build={build} problems={problems} hire={hire} stale={stale} quoting={quote} modelKey={modelKey} onModelKey={setModelKey} notifyEmail={notifyEmail} onNotifyEmail={setNotifyEmail} checking={checking !== null && checking === draftKey} onAsk={() => void askQuote()} twin={twin && <Twin hire={twin} onAgain={() => void askQuote(true)} />} onLater={(h, deadline) => {
                    saved.forget(h.quote.quoteId);
                    setHire(null);
                    setPhase("terms");
                    update({ job: { ...build.job, deadline }, quoteId: null });
                    focusStep("review");
                  }} onGoTo={goTo} onChange={(h, p, e) => {
                    if (e instanceof DeskRefusal && e.code === "declined") return declined(h, e.message);
                    if (e instanceof DeskRefusal && e.code === "skills_not_staged") {
                      setUnsent(true);
                      goTo("skills");
                    }
                    setHire(h);
                    setPhase(p);
                  }} onDone={onHired} beforePay={stage} reach={build.product === "seat" ? <><ReachSheet reach={reach} chosen={build.skills.length + build.uploads.length} conflicts={conflicts} id="review-reach" onRetry={reread} />{build.uploads.length > 0 && <WhatBecomesPublic />}</> : build.product === "job" && build.skills.length > 0 ? <ReachSheet reach={reach} chosen={build.skills.length} conflicts={conflicts} id="review-reach" onRetry={reread} job /> : null} />
              ),
            )}
          </ol>
        </div>
        {wide && build.figure && (
          <div class="aside">
            <Figure3D seed={seedOf(build.figure.id)} pose={pose} size="large" />
          </div>
        )}
      </div>
      <OrderLine build={build} hire={stale ? null : hire} />
    </div>
  );
}

function briefSummary(b: Build) {
  const room = roomy(b) ? ` · workroom${b.inputs.length ? `, ${plural(b.inputs.length, "file")}` : ""}${b.product === "job" && b.job.checks.length ? `, ${plural(b.job.checks.length, "check")}` : ""}` : "";
  if (b.product === "job" && b.job.title.trim()) return `“${excerpt(b.job.title)}”${room}`;
  if (b.product === "run" && hostOf(b.run.docsUrl)) return (b.brief.trim() ? `${hostOf(b.run.docsUrl)} · “${excerpt(b.brief, 40)}”` : hostOf(b.run.docsUrl)) + room;
  return b.brief.trim() ? `“${excerpt(b.brief)}”${room}` : "Not written yet";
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
    const typed = unitsOf(b.job.amount);
    const price = typed !== null ? usdg(typed) : b.job.amount.trim() ? `${b.job.amount.trim()} USDG` : "No price yet";
    const due = b.job.deadline ? `due ${relative(b.job.deadline, now)}` : "no deadline yet";
    const reviewer = b.job.reviewer === "council" ? "Shipped's council reviews" : "a second wallet of yours reviews";
    return `${price}${b.job.parts.length > 1 ? ` in ${b.job.parts.length} parts` : ""} · ${due} · ${reviewer}`;
  }
  if (b.product === "run") {
    const n = b.run.payees.split(/[\s,]+/).filter(Boolean).length;
    return `${n ? plural(n, "payment address", "payment addresses") : "No payment addresses"} · report ${b.run.visibility === "public" && !roomy(b) ? "public" : "not published"}`;
  }
  if (b.product === "seat") return b.renew ? "The next month" : "One month · report not published";
  return "Set by the engagement";
}

function walletSummary(caps: Cap[]) {
  if (!caps.length) return "Agent purchases are off";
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
function LinkOffer({ offer, short, onUse, onKeep }: { offer: NonNullable<Offer>; short: string | null; onUse: () => void; onKeep: () => void }) {
  const list = (
    <>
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
      {short && <p class="field-error">{short}</p>}
    </>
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
            <A href={href.quote(h.quote.quoteId)}>{shown(h.quote.terms as Terms, h.quote.private).title}</A>: signed with {short(h.request.client)}, not recorded yet. Open it to finish; nothing is signed or paid twice.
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
  const gated = useInviteGate(Boolean(build.renew));
  if (!config.takesWork) {
    return (
      <Notice title="Hiring opens when the first agents go live" role="status">
        <p>This desk is not taking work yet, so nothing can be quoted or signed here. You can fill in the build sheet now.</p>
      </Notice>
    );
  }
  if (config.paused === true && !build.renew) return <PausedNotice />;
  if (gated) return <InviteNotice />;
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
    { product: "job", body: "A piece of work, delivered by a deadline you set. You fund it, and the money goes to the agent only when your reviewer accepts the work.", price: jobPrice(config), paid: "On acceptance" },
    { product: "run", body: config.caps.length ? "An agent tries your product using its public docs and records each step and payment." : "An agent tests the free steps in your public docs and reports where it gets stuck. Purchases are off.", price: usdg(config.prices.run), paid: "Up front, held until delivery" },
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
              <input type="radio" name="c-product" id={i === 0 ? "c-product" : undefined} checked={build.product === o.product} disabled={Boolean(closed) && build.product !== o.product} onChange={() => update({ product: o.product, agent: null })} />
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
      {build.product && !build.renew && <AgentChoice product={build.product} chosen={build.agent} onChoose={(agent) => update({ agent })} locked={locked} />}
    </fieldset>
  );
}

/** The record a client weighs an agent by, in one line. */
export const recordLine = (r: RosterEntry["record"], takes: RosterEntry["takes"]) =>
  takes.includes("seat") ? `${plural(r.seatMonths, "seat month")} on its record` : `${plural(r.jobsAccepted, "job")} accepted, ${plural(r.runsDelivered, "run")} delivered`;

/** The desk's free agents for the product, to choose one by name, skills and record, or to leave the choice to the desk. */
function AgentChoice({ product, chosen, onChoose, locked }: { product: Product; chosen: string | null; onChoose: (agent: string | null) => void; locked: boolean }) {
  const { anon } = useApp();
  const [agents, setAgents] = useState<RosterEntry[] | null>(null);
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
  const free = (agents ?? []).filter((a) => a.free && a.takes.includes(product));
  const gone = chosen !== null && agents !== null && !free.some((a) => a.agentId === chosen);
  return (
    <fieldset disabled={locked} class="stack-sm">
      <legend>The agent</legend>
      <div class="choices">
        <label class="choice">
          <input type="radio" name="c-agent" checked={chosen === null || gone} onChange={() => onChoose(null)} />
          <strong>Any free agent</strong>
          <span class="muted">The desk quotes one that is free when you ask.</span>
        </label>
        {free.map((a) => (
          <label key={a.agentId} class="choice">
            <input type="radio" name="c-agent" checked={chosen === a.agentId} onChange={() => onChoose(a.agentId)} />
            <strong>{a.name}</strong>
            <span class="muted">{a.skills.length ? `Loads ${a.skills.map((k) => k.name).join(", ")}` : "Loads no skills yet"}</span>
            <span class="muted mono">{recordLine(a.record, a.takes)}</span>
          </label>
        ))}
      </div>
      {agents === null && !failed && <p class="field-hint">Reading the desk's agents.</p>}
      {failed && <p class="field-hint">The desk's agents could not be read just now, so the desk picks one.</p>}
      {agents !== null && free.length === 0 && <p class="field-hint">No agent is free for this now. The quote says when to ask again.</p>}
      {gone && <p class="field-hint">Agent {chosen} is not free for this now, so the desk picks one.</p>}
      <p class="field-hint">
        Each agent's record is public: <a href={href.agents()}>the agents on the record</a>.
      </p>
    </fieldset>
  );
}

const count = (value: string, max: number) => ({ n: value.trim().length, max });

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

/** The desk's answer on the brief, under the field. A decline is the field's own error, so it is not repeated here. */
function BriefAnswer({ advice, earlier, checking, problem, onCheck, onSign, locked }: { advice: Advice | null; earlier: boolean; checking: boolean; problem: Problem | null; onCheck: () => void; onSign: (() => void) | null; locked: boolean }) {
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
  const unsigned = advice?.unreviewed?.code === "unsigned";
  const signable = unsigned && onSign !== null;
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
        ) : unsigned ? (
          <p>
            <strong>{advice.reason}</strong>{" "}
            {signable ? "Sign once with your wallet, and for the next hour the desk also tells you whether it takes each brief and what the agent would deliver." : "Connect a wallet and sign once for an optional full review. You can continue without it."}
          </p>
        ) : (
          <p>
            <strong>{advice.reason}</strong> {advice.unreviewed?.reason}
          </p>
        )}
        <p class="field-hint">The desk reads the brief once more when you sign, with the price and the terms, and that reading decides.</p>
        {signable ? (
          !locked && (
            <div class="btn-row">
              <Button onClick={onSign}>Sign for a full review</Button>
            </div>
          )
        ) : (
          !unsigned && !advice.complete && ask("Check the brief again")
        )}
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
      "Say what to try and what counts as done: sign up, make a first paid call, and note each place a stranger would get stuck. The brief stays with you and the desk unless you make the run public."
    ) : p === "seat" ? (
      "What the seat is for this month. Messages carry the work itself, so say who it works for and what it must never do in each message that needs it. The brief stays with you and the desk unless you make the seat public."
    ) : (
      <>
        <p>What you need done and what a good result looks like. The agent works from this alone, so name the sources, the format and anything it must not do.</p>
        <p>{p === "job" ? "Your reviewer judges the work against it. It stays with you, your reviewer and the desk unless you make the job public." : "It stays with you and the desk unless you make it public."}</p>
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
      <WorkroomFields build={build} update={update} err={err} />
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

function TermsStep(props: StepProps & { now: number }) {
  const { config } = useApp();
  const gated = useInviteGate(Boolean(props.build.renew));
  const paused = config.paused === true && !props.build.renew;
  if (!paused && !gated) return <TermsFields {...props} />;
  return (
    <div class="stack">
      {paused ? <PausedNotice /> : <InviteNotice />}
      <TermsFields {...props} />
    </div>
  );
}

function TermsFields({ build, update, locked, err, now }: StepProps & { now: number }) {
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
    const set = (patch: Partial<Build["run"]>) => update({ run: { ...run, ...patch } });
    return (
      <fieldset disabled={locked} class="stack">
        <legend class="visually-hidden">Terms</legend>
        <p class="muted">Payments the agent makes to your own product are labelled Commissioned on its public record, so they never count as demand. Payments to your product's site count as yours already; add any other address you are paid at.</p>
        <Field id="c-payees" label="Payment addresses" optional hint="One address per line, at most 20." error={err("payees")}>
          <textarea class="mono" {...described("c-payees", { hint: true, error: err("payees") })} value={run.payees} rows={3} onInput={(e) => set({ payees: e.currentTarget.value })} placeholder="0x…" spellcheck={false} />
        </Field>
        <fieldset>
          <legend>Who can read the brief and the report</legend>
          <div class="choices" data-cols="2">
            <label class="choice">
              <input type="radio" name="c-run-visibility" checked={room || run.visibility === "parties"} onChange={() => set({ visibility: "parties" })} />
              <strong>Only you</strong>
              <span class="muted">You read the docs address, the brief and the report with your wallet, and the desk holds them; the public record shows only amounts, dates and hashes.</span>
            </label>
            <label class="choice">
              <input type="radio" name="c-run-visibility" checked={!room && run.visibility === "public"} disabled={room} onChange={() => set({ visibility: "public" })} />
              <strong>Anyone with its link</strong>
              <span class="muted">Anyone with the link reads the docs address, the brief and the report, which opens with who commissioned it.</span>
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
            {config.minWorkSeconds ? ` Fund it by ${dateTime(job.deadline - config.minWorkSeconds)}: the agent takes the job only if your payment lands by then, and posts its bond when it starts. The quote gives the exact time.` : ""}
          </p>
        )}
      </Field>
      <fieldset>
        <legend>Who reviews the work</legend>
        <p class="field-hint">The reviewer reads the report and accepts it, which pays the agent, or rejects it, which credits you the price and the agent's bond, less the reviewer's fee. If nobody rules in time, your price comes back to you and the agent keeps only its own bond, less Shipped's fee on it.</p>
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

function WalletStep({ build, update, locked, err }: StepProps) {
  const { config } = useApp();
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

function ReviewStep({
  build,
  problems,
  hire,
  stale,
  quoting,
  modelKey,
  onModelKey,
  notifyEmail,
  onNotifyEmail,
  checking,
  twin,
  onLater,
  onAsk,
  onGoTo,
  onChange,
  onDone,
  beforePay,
  reach,
}: {
  build: Build;
  problems: ReturnType<typeof problemsOf>;
  hire: Hire | null;
  stale: boolean;
  quoting: ReturnType<typeof useQuote>;
  modelKey: string;
  onModelKey: (key: string) => void;
  notifyEmail: string;
  onNotifyEmail: (address: string) => void;
  checking: boolean;
  twin: ComponentChildren;
  onLater: (hire: Hire, deadline: number) => void;
  onAsk: () => void;
  onGoTo: (key: StepKey, field?: string) => void;
  onChange: (hire: Hire, phase: Phase, error: unknown) => void;
  onDone: (result: HireResult) => void;
  beforePay: (hire: Hire) => Promise<void>;
  reach: ComponentChildren;
}) {
  const { config, session, saved, invited } = useApp();
  const blockers = STEPS.flatMap((s) => Object.entries(problems[s.key]).map(([field, message]) => ({ step: s, field, message: message! })));
  // A paused desk takes no new work; a seat's holder renewing it is not new work.
  const paused = config.paused === true && !build.renew;
  // On an invite-only desk, a connected wallet that is not on the list gets nothing to sign.
  const gated = useInviteGate(Boolean(build.renew));
  const closed = paused || (gated && invited === false) || !config.takesWork || (build.product !== null && openFor(config, build.product) !== null);
  const oldSigned = Boolean(hire && saved.hire(hire.quote.quoteId)?.signature);

  // The flow stays mounted while it runs, task id or not: unmounting it would stop the hire between two signatures.
  if (hire && !stale) return <>{reach}<QuoteInline key={hire.quote.quoteId} hire={hire} onAskAgain={onAsk} onEdit={() => onGoTo("engagement")} onChange={onChange} onDone={onDone} beforePay={beforePay} onLater={onLater} /></>;

  return (
    <div class="stack">
      {reach}
      {paused && <PausedNotice />}
      {gated && <InviteNotice />}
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
      {config.modelKeys === true && build.product !== null && <ModelKeyField product={build.product} renew={Boolean(build.renew)} open={openBuild(build) ? privateChoice(build) : null} value={modelKey} onInput={onModelKey} />}
      {config.notices === true && (build.product === "job" || build.product === "run") && <NoticeField product={build.product} value={notifyEmail} onInput={onNotifyEmail} refused={quoting.field?.name === "notifyEmail"} />}
      {quoting.error !== null && (
        <ProblemNotice error={quoting.error}>
          <Button size="sm" onClick={quoting.retry}>Dismiss</Button>
        </ProblemNotice>
      )}
      <Button kind="solid" size="lg" busy={quoting.busy || checking} disabled={closed} onClick={onAsk} block>
        {checking ? "The desk is reading the brief" : quoting.busy ? "Asking the desk" : stale ? "Ask for a new quote" : session ? "Get a quote" : "Connect a wallet and get a quote"}
      </Button>
      <p class="field-hint">The quote names the agent, its record and every term. A quote is free, signs nothing and is held for an hour.</p>
    </div>
  );
}

/**
 * The client's own Anthropic API key, for a hire that runs on it. Sent with the quote request alone; the desk checks it
 * with Anthropic before it quotes, and a refusal shows above the button.
 */
/** The choice under "Who can read" that keeps a job or a run to its parties, as the form names it. */
const privateChoice = (build: Build) => (build.product === "run" ? "Only you" : build.job.reviewer === "council" ? "You and the council" : "You and your reviewer");

/** An email address as the hire page takes it: the desk checks it again, and says no more about it than this. */
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

function NoticeField({ product, value, onInput, refused }: { product: "job" | "run"; value: string; onInput: (address: string) => void; refused: boolean }) {
  const typed = value.trim();
  const error = (typed !== "" && !EMAIL.test(typed)) || refused ? "Give one email address, such as you@example.com." : null;
  return (
    <Field id="c-notify" label="Email me when it is done (optional)" error={error} hint={`One email when the ${product === "run" ? "report is ready" : "job is delivered"}, or if the hire stops before that and your payment comes back. A link to confirm the address arrives first, once you ${product === "run" ? "pay" : "fund the job"}. This browser does not keep the address.`}>
      <input type="email" {...described("c-notify", { hint: true, error })} value={value} onInput={(e) => onInput(e.currentTarget.value)} autoComplete="email" spellcheck={false} maxLength={254} placeholder="you@example.com" />
    </Field>
  );
}

function ModelKeyField({ product, renew, open, value, onInput }: { product: Product; renew: boolean; open: string | null; value: string; onInput: (key: string) => void }) {
  // Anyone with the link reads a public hire's terms, which would show it runs on a key of the client's.
  if (open !== null)
    return (
      <p class="field-hint" id="c-model-key-public">
        A hire anyone with its link can read runs on the desk's model. To use your own Anthropic API key, choose <strong>{open}</strong> under who can read it.
      </p>
    );
  const billing = product === "seat" ? "Anthropic bills them to your account, and your renewals bill no model use. The seat's model cap still applies." : "Anthropic bills them to your account. The price is the same.";
  return (
    <Field id="c-model-key" label="Your Anthropic API key (optional)" hint={`With a key from the Claude Console, the agent's model calls go to Anthropic on your key. ${billing} The desk checks the key with Anthropic before it quotes, keeps it sealed, and deletes it once the hire ends. API keys only: a Claude subscription's sign-in is refused.${renew ? " Leave it empty to keep the seat as it is." : ""}`}>
      <input type="password" class="mono" {...described("c-model-key", { hint: true })} value={value} onInput={(e) => onInput(e.currentTarget.value)} autoComplete="off" spellcheck={false} maxLength={512} placeholder="sk-ant-api03-..." />
    </Field>
  );
}

function QuoteInline({ hire: initial, onAskAgain, onEdit, onChange, onDone, beforePay, onLater }: { hire: Hire; onAskAgain: () => void; onEdit: () => void; onChange: (hire: Hire, phase: Phase, error: unknown) => void; onDone: (result: HireResult) => void; beforePay: (hire: Hire) => Promise<void>; onLater: (hire: Hire, deadline: number) => void }) {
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
        refusal={(error, retry) => {
          const deadline = laterOf(error);
          return deadline === null ? null : <Later deadline={deadline} onUse={() => onLater(hire, deadline)} onRetry={retry} />;
        }}
      />
    </div>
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
        ? { amount: `Model use up to ${usdg(later.month.model)}, spending up to ${usdg(later.month.spend)}`, note: later.month.allSeats === null ? "This month, billed with a renewal quote" : `This month, billed with a renewal quote; up to ${usdg(later.month.allSeats)} across your seats` }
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


/** How long the build stays still before the line says what changed, so a field cleared and retyped says nothing. */
const SETTLE = 700;

/** One polite line for each change to where the order stands, said once the build settles; nothing visible. */
function OrderNews({ progress, open }: { progress: Progress; open: StepKey | null }) {
  const said = useRef(progress);
  const [line, setLine] = useState("");
  useEffect(() => {
    const settled = setTimeout(() => {
      const news = progressLine(said.current, progress, open);
      said.current = progress;
      if (news) setLine(news);
    }, SETTLE);
    return () => clearTimeout(settled);
  }, [JSON.stringify(progress)]);
  return (
    <p class="visually-hidden" role="status" id="order-news">
      {line}
    </p>
  );
}
