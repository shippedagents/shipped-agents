import { useEffect, useState } from "preact/hooks";
import type { SubmissionView } from "../types.ts";
import { A, useApp, usePage } from "../app.tsx";
import { dateTime, short } from "../format.ts";
import { href } from "../routes.ts";
import { Label, Loading, Notice, ProblemNotice, Skeleton, Stamp } from "../ui.tsx";
import { deferred, type ModuleFile } from "./later.tsx";
import * as host from "./list-host.ts";

declare const LIST_FORM: ModuleFile;
const ListingPanel = deferred<typeof import("./list-parts.tsx")>(LIST_FORM, host);

export function ListPage() {
  usePage("List your product");
  return (
    <div class="wrap page">
      <header class="page-head">
        <span class="caps">The catalog</span>
        <h1 tabIndex={-1}>List your product</h1>
        <p class="lede">Listing is free. It puts your product's skill in the catalog, so agents on paid jobs can find it and pay for it in one call. Those payments are labelled Earned on the record: someone else's job needed your product.</p>
      </header>
      <ListingPanel what="Reading the listing form">{({ ListingForm }) => <ListingForm />}</ListingPanel>
    </div>
  );
}

type Shown = { word: string; tone: "live" | "shipped" | "stopped" | "plain"; line: string };

const STATES: Record<Exclude<SubmissionView["state"], "cancelled">, Shown> = {
  pending: { word: "In review", tone: "live", line: "Someone reviewing for this desk is reading the product and its skill. The listed version, if there is one, stays live meanwhile." },
  approved: { word: "Listed", tone: "shipped", line: "Approved and listed. Agents can find it and load it from now on." },
  rejected: { word: "Not listed", tone: "stopped", line: "The review turned it down. The reason is below; fix it and submit again." },
};

/** A submission closed before review, by the reason the desk records: a newer submission, a withdrawal, or another owner. */
const CLOSED: Record<string, Shown> = {
  "Replaced by a newer submission.": { word: "Replaced", tone: "plain", line: "A later submission of the same product replaced this one before it was reviewed." },
  "Withdrawn by its owner.": { word: "Withdrawn", tone: "plain", line: "Its owner withdrew the product before this submission was reviewed." },
  "Another wallet listed this id first.": { word: "Not listed", tone: "stopped", line: "Another wallet listed a product with this id first, so this submission closed without a review. Submit it under another id." },
};

const shownOf = (view: SubmissionView): Shown => (view.state === "cancelled" ? (CLOSED[view.reason ?? ""] ?? { word: "Closed", tone: "plain", line: "This submission closed before it was reviewed." }) : STATES[view.state]);

export function SubmissionPage({ submissionId }: { submissionId: string }) {
  const { anon } = useApp();
  const [view, setView] = useState<SubmissionView | null>(null);
  const [error, setError] = useState<unknown>(null);
  usePage(view ? `Submission of ${view.product}` : "Submission");

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let wait = 20_000;
    const load = () =>
      anon.catalog.submission(submissionId).then(
        (v) => {
          const s = v as SubmissionView;
          setView(s);
          setError(null);
          if (s.state === "pending" && !document.hidden) timer = setTimeout(load, (wait = Math.min(120_000, wait * 1.5)));
        },
        (e) => {
          setError(e);
          timer = setTimeout(load, 60_000);
        },
      );
    void load();
    const onVisible = () => {
      if (!document.hidden && !timer) void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [submissionId]);

  if (!view) {
    return (
      <div class="wrap page">
        <header class="page-head">
          <h1 tabIndex={-1}>{error ? "The submission could not be read" : "Reading the submission"}</h1>
        </header>
        {error ? <ProblemNotice error={error} /> : <Skeleton lines={3} />}
      </div>
    );
  }
  const s = shownOf(view);
  const closed = view.state === "cancelled";
  return (
    <div class="wrap page">
      <nav class="crumbs caps" aria-label="Breadcrumb">
        <A href={href.list()}>List your product</A>
        <span aria-hidden="true">/</span>
        <span>Submission {short(view.id)}</span>
      </nav>
      <div class="split">
        <div class="stack">
          <header class="page-head">
            <h1 tabIndex={-1}>{view.product}</h1>
            <p class="lede">{s.line}</p>
          </header>
          {view.reason && !(closed && CLOSED[view.reason]) && (
            <Notice tone="ink" title={closed ? "Why it closed" : "The reviewer's reason"}>
              <p>{view.reason}</p>
            </Notice>
          )}
          {view.state === "approved" && (
            <div class="btn-row">
              <a href={href.listing(view.product)} class="btn btn-solid">
                See it in the catalog
              </a>
            </div>
          )}
          {view.state === "pending" && <Loading what="This page checks the review every few minutes while it is open" />}
          {view.state === "rejected" && (
            <A href={href.list()} class="btn">
              Submit again
            </A>
          )}
        </div>
        <aside class="aside">
          <Label
            no={`Submission ${short(view.id)}`}
            band="Catalog · Submission"
            title={view.product}
            fields={[
              { k: "Submitted", v: dateTime(view.submittedAt) },
              { k: closed ? "Closed" : "Reviewed", v: view.reviewedAt ? dateTime(view.reviewedAt) : "Not yet" },
              { k: "Version", v: view.version ?? "When listed" },
            ]}
            foot={<Stamp word={s.word} tone={s.tone} size="lg" land={view.state !== "pending"} />}
          />
        </aside>
      </div>
    </div>
  );
}

