import { useEffect, useState } from "preact/hooks";
import type { Hire } from "../../src/client.ts";
import { A, useApp, usePage } from "../app.tsx";
import { buildOf } from "../console.ts";
import { short } from "../format.ts";
import { href } from "../routes.ts";
import { Label, Stamp } from "../ui.tsx";
import { keepDraft } from "./console.tsx";
import { HireFlowBody, productWord, termsFields, useHireFlow } from "./hire-flow.tsx";
import { shown } from "../types.ts";

export { termsFields } from "./hire-flow.tsx";

export function QuotePage({ quoteId }: { quoteId: string }) {
  const { saved } = useApp();
  const [hire] = useState<Hire | null>(() => saved.hire(quoteId));
  usePage(hire ? `Quote for ${shown(hire.quote.terms, hire.quote.private).title}` : "Quote");

  if (!hire) {
    return (
      <div class="wrap page">
        <header class="page-head">
          <h1 tabIndex={-1}>This quote is not in this browser</h1>
          <p class="lede">A quote is kept in the browser that asked for it, and this browser has no record of quote {short(quoteId)}. Nothing was signed with it here.</p>
        </header>
        <div class="btn-row">
          <A href={href.console()} class="btn btn-solid">
            Hire an agent
          </A>
        </div>
      </div>
    );
  }
  return <Quote saved={hire} />;
}

function Quote({ saved: initial }: { saved: Hire }) {
  const { saved, navigate } = useApp();
  const flow = useHireFlow(initial);
  const { hire, phase, left, resuming } = flow;
  const { quote } = hire;
  const terms = shown(quote.terms, quote.private);

  useEffect(() => {
    if (hire.taskId && phase === "terms") navigate(href.task(hire.taskId), { replace: true });
  }, [hire, phase]);

  useEffect(() => {
    if (phase !== "review") return;
    scrollTo(0, 0);
    document.querySelector<HTMLElement>("main h1")?.focus({ preventScroll: true });
  }, [phase]);

  // The console reopens filled in with what was asked, so asking again takes one click.
  const askAgain = () => {
    const build = buildOf(hire.request);
    keepDraft(build);
    saved.forget(quote.quoteId);
    navigate(href.console({ renew: build.renew ?? undefined }));
  };

  return (
    <div class="wrap page">
      <nav class="crumbs caps" aria-label="Breadcrumb">
        <A href="/">Hire an agent</A>
        <span aria-hidden="true">/</span>
        <span>Quote {short(quote.quoteId)}</span>
      </nav>
      <header class="page-head">
        <h1 tabIndex={-1}>{phase === "review" ? "Review what you sign" : resuming ? "Finish this hire" : "Your quote"}</h1>
        <p class="lede">
          {phase === "review"
            ? "Every check on the quote passed. This is what your wallet will be asked to sign and pay, in order."
            : resuming
              ? "Your signature is saved. Continue to send it, and the hire picks up where it stopped. Nothing is signed or paid twice."
              : `Agent ${terms.agentId} will take this on these terms. Read them, then review what you sign.`}
        </p>
      </header>

      <div class="split">
        <HireFlowBody flow={flow} onAskAgain={askAgain} />
        <aside class="aside" aria-label="The quote">
          <Label
            no={`Quote ${short(quote.quoteId)}`}
            band={`${terms.mode === "task" ? "One-off task" : productWord(terms.product)} · Agent ${terms.agentId}`}
            bandRight={hire.signature ? "Signed" : left.open ? `${left.words}` : "Expired"}
            title={terms.title}
            sub={terms.brief}
            fields={termsFields(quote)}
            foot={<Stamp word={hire.signature ? "Signed" : left.open ? "Quoted" : "Expired"} tone={hire.signature ? "shipped" : left.open ? "live" : "plain"} />}
          />
        </aside>
      </div>
    </div>
  );
}
