import { useEffect, useState } from "preact/hooks";
import { getAddress } from "viem";
import type { Listing, SubmissionView } from "../types.ts";
import { A, useApp, usePage } from "../app.tsx";
import { problemOf } from "../errors.ts";
import { dateTime, short } from "../format.ts";
import { href } from "../routes.ts";
import { bundleOf, type Report } from "../skills.ts";
import { Addr, Button, described, Field, Label, Loading, Notice, ProblemNotice, Skeleton, Stamp } from "../ui.tsx";
import { Findings, FolderPick } from "./seat-tools.tsx";

const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/;

interface Product {
  name: string;
  description: string;
  site: string;
}

function checkProduct(p: Product, hosts: readonly string[]) {
  const errors: Partial<Record<keyof Product, string>> = {};
  if (!p.name.trim() || p.name.length > 64) errors.name = "Write the product's name in 1 to 64 characters.";
  else if (/[<>]/.test(p.name)) errors.name = "The name cannot contain < or >.";
  const d = p.description.trim();
  if (d.length < 20 || d.length > 300) errors.description = `Describe it in 20 to 300 characters: ${d.length} now.`;
  else if (/[<>]/.test(d)) errors.description = "The description cannot contain < or >.";
  try {
    const url = new URL(p.site);
    if (url.protocol !== "https:" || url.port || url.username) errors.site = "The site is an https address on the standard port.";
    else if (hosts.length && !hosts.includes(url.hostname)) errors.site = `${url.hostname} is not among the skill's hosts (${hosts.join(", ")}). Add it to hosts in shipped.json, or use one of those.`;
  } catch {
    errors.site = "The site is the product's https address, such as https://acme.dev.";
  }
  return errors;
}

export function ListPage() {
  const { session, connect, saved, navigate } = useApp();
  usePage("List your product");
  const [report, setReport] = useState<Report | null>(null);
  const [product, setProduct] = useState<Product>({ name: "", description: "", site: "" });
  const [shown, setShown] = useState<Partial<Record<keyof Product, string>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const manifest = report?.checked.manifest ?? null;
  const id = manifest?.name ?? report?.checked.name ?? "";
  const hosts = manifest?.hosts ?? [];
  const payees = manifest?.payees ?? [];
  const publisher = manifest?.publisher ?? null;
  const wrongOwner = Boolean(session && publisher && getAddress(publisher) !== session.account);

  const pick = (r: Report) => {
    setReport(r);
    setError(null);
    const m = r.checked.manifest;
    if (m && !product.site && m.hosts[0]) setProduct((p) => ({ ...p, site: `https://${m.hosts[0]}` }));
    if (r.checked.skill && !product.name) setProduct((p) => ({ ...p, name: r.checked.skill!.name }));
    if (r.checked.description && !product.description) setProduct((p) => ({ ...p, description: r.checked.description!.slice(0, 300) }));
  };

  const submit = async (event: Event) => {
    event.preventDefault();
    if (!report?.checked.ok) return;
    const found = checkProduct(product, hosts);
    setShown(found);
    if (Object.keys(found).length) return;
    const owner = session?.account ?? (await connect());
    if (!owner || !session) return;
    setBusy(true);
    setError(null);
    try {
      const submission = (await session.client.catalog.submit({ id, name: product.name.trim(), description: product.description.trim(), site: product.site.trim(), owner, payees: [...payees] }, bundleOf(report.entries))) as SubmissionView;
      saved.note({ kind: "submission", id: submission.id, product: "listing", title: product.name.trim(), at: Math.floor(Date.now() / 1000) });
      navigate(href.submission(submission.id));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const err = (k: keyof Product) => shown[k] ?? null;
  return (
    <div class="wrap page">
      <header class="page-head">
        <span class="caps">The catalog</span>
        <h1 tabIndex={-1}>List your product</h1>
        <p class="lede">Listing is free. It puts your product's skill in the catalog, so agents on paid jobs can find it and pay for it in one call. Those payments are labelled Earned on the record: someone else's job needed your product.</p>
      </header>
      <div class="split">
        <form class="form" onSubmit={submit} noValidate>
          <section class="form-section" aria-labelledby="list-skill">
            <header>
              <span class="step-no">1</span>
              <h2 id="list-skill">Your product's skill</h2>
            </header>
            <p>A folder with SKILL.md, which tells an agent how to use your product, and shipped.json, which declares the hosts it may reach, what it may spend and where it pays. The command line in <a href="https://github.com/shippedagents/shipped-agents">the repository</a> writes one: npm run cli -- skills init.</p>
            <FolderPick id="list-folder" onPicked={pick} />
            {report && <Findings report={report} where="in the catalog" />}
          </section>

          <section class="form-section" aria-labelledby="list-product">
            <header>
              <span class="step-no">2</span>
              <h2 id="list-product">How the catalog shows it</h2>
            </header>
            <Field id="list-name" label="Name" hint="Your product's name, as people know it." error={err("name")}>
              <input type="text" {...described("list-name", { hint: true, error: err("name") })} value={product.name} onInput={(e) => setProduct({ ...product, name: e.currentTarget.value })} maxLength={80} />
            </Field>
            <Field id="list-description" label="Description" hint="What the product does, in plain words. It is what an agent reads when it decides whether the work needs it." error={err("description")} count={{ n: product.description.trim().length, max: 300 }}>
              <textarea {...described("list-description", { hint: true, error: err("description") })} rows={3} value={product.description} onInput={(e) => setProduct({ ...product, description: e.currentTarget.value })} />
            </Field>
            <Field id="list-site" label="Site" hint="The product's https address. Its host has to be one the skill declares." error={err("site")}>
              <input type="url" {...described("list-site", { hint: true, error: err("site") })} value={product.site} onInput={(e) => setProduct({ ...product, site: e.currentTarget.value.trim() })} placeholder="https://acme.dev" spellcheck={false} />
            </Field>
          </section>

          <section class="form-section" aria-labelledby="list-sign">
            <header>
              <span class="step-no">3</span>
              <h2 id="list-sign">Sign and submit</h2>
            </header>
            <p>The wallet that signs is the product's owner: it is the only one that can update or withdraw the listing. Every submission is reviewed before it is listed, and you can follow the review here.</p>
            {wrongOwner && (
              <Notice tone="ink" title="This wallet is not the skill's publisher">
                <p>
                  shipped.json names <span class="addr">{publisher}</span> as the publisher. Sign with that wallet, or change the publisher.
                </p>
              </Notice>
            )}
            {error !== null && <ProblemNotice error={error} />}
            <Button kind="solid" size="lg" type="submit" busy={busy} disabled={!report?.checked.ok || wrongOwner} block>
              {session ? "Sign and submit for review" : "Connect the owner's wallet"}
            </Button>
            <p class="field-hint">Signing covers the product and every file in the skill, once. It moves no money.</p>
          </section>
        </form>
        <aside class="aside" aria-label="The listing as drafted">
          <Label
            draft
            no={id || "Draft"}
            band="Catalog · Not submitted"
            title={product.name.trim() || "Your product"}
            titleEmpty={!product.name.trim()}
            sub={product.description.trim() || undefined}
            fields={[
              { k: "Skill", v: id || "Not chosen yet" },
              { k: "Version", v: manifest?.version ?? "Not read yet" },
              { k: "Hosts", v: hosts.length ? hosts.join(", ") : "None", wide: true },
              { k: "Payees", v: payees.length ? <span class="stack-sm">{payees.map((p) => <Addr key={p} value={p} />)}</span> : "None", wide: true },
              { k: "Owner", v: session ? <Addr value={session.account} /> : "The wallet that signs", wide: true },
              { k: "Price", v: "Free to list" },
            ]}
          />
          <p class="field-hint" style={{ marginTop: "12px" }}>
            The payees come from shipped.json. Payments to your own wallet count toward the product from the start; any other payee counts once that wallet signs for the product, below, after it is listed.
          </p>
        </aside>
      </div>
      <Listed />
    </div>
  );
}

function Listed() {
  const { anon, session, connect } = useApp();
  const [id, setId] = useState("");
  const [listing, setListing] = useState<Listing | null>(null);
  const [busy, setBusy] = useState<"withdraw" | "sign" | "release" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [done, setDone] = useState<"withdraw" | "sign" | "release" | null>(null);

  const find = async (event: Event) => {
    event.preventDefault();
    setError(null);
    setListing(null);
    setDone(null);
    try {
      setListing((await anon.catalog.get(id.trim())) as Listing);
    } catch (e) {
      setError(e);
    }
  };
  const act = async (action: "withdraw" | "sign" | "release") => {
    if (!listing) return;
    if (!session) {
      await connect();
      return;
    }
    setBusy(action);
    setError(null);
    setDone(null);
    try {
      if (action === "withdraw") await session.client.catalog.withdraw(listing.id);
      else {
        await (action === "sign" ? session.client.catalog.signPayee(listing.id, listing.owner) : session.client.catalog.releasePayee(listing.id));
        setListing((await anon.catalog.get(listing.id)) as Listing);
      }
      setDone(action);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };
  const owner = listing && session && getAddress(listing.owner) === session.account;
  const payee = listing && session && listing.payees.some((p) => getAddress(p) === session.account);
  const counted = (p: string) => Boolean(listing?.provenPayees.some((q) => getAddress(q) === getAddress(p)));
  return (
    <section class="section stack" aria-labelledby="listed" style={{ maxWidth: "720px" }}>
      <h2 id="listed">A listed product</h2>
      <p>Find a listing by its id to withdraw it as its owner, or to sign for it as one of its payees.</p>
      <form class="row" onSubmit={find} style={{ alignItems: "flex-end" }}>
        <div style={{ flex: "1 1 260px" }}>
          <Field id="listed-id" label="Product id" hint="The skill's name, as the catalog lists it.">
            <input type="text" class="mono" {...described("listed-id", { hint: true })} value={id} onInput={(e) => setId(e.currentTarget.value.trim())} placeholder="acme" />
          </Field>
        </div>
        <Button type="submit" disabled={!ID.test(id)}>
          Find it
        </Button>
      </form>
      {error !== null && (problemOf(error).code === "not_found" && !listing ? <Notice title="Nothing is listed under that id" /> : <ProblemNotice error={error} />)}
      {listing &&
        (done === "withdraw" ? (
          <Notice tone="gold" role="status" title={`${listing.name} is withdrawn`}>
            <p>It is out of the catalog. Seats that picked it stop loading it from their next task. Its payments stay on its record page.</p>
          </Notice>
        ) : (
          <div class="card">
            <div class="row">
              <h3>{listing.name}</h3>
              <span class="pill">Version {listing.version}</span>
            </div>
            <p class="muted">{listing.description}</p>
            <p class="field-hint">
              Owner <span class="addr">{listing.owner}</span>
            </p>
            <h4>Payees</h4>
            {listing.payees.length ? (
              <ul class="stack-sm" style={{ listStyle: "none", padding: 0, margin: 0 }}>
                {listing.payees.map((p) => (
                  <li key={p}>
                    <Addr value={p} />{" "}
                    <span class="field-hint">{!counted(p) ? "Not signed for this product. Payments to it are not counted toward it until this wallet signs." : getAddress(p) === getAddress(listing.owner) ? "The owner's wallet. Payments to it count toward this product." : "Signed for this product. Payments to it count toward it."}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p class="field-hint">It names no payees.</p>
            )}
            {done === "sign" && (
              <Notice tone="gold" role="status" title={`Payments to this wallet count toward ${listing.name}`}>
                <p>The record now counts what agents pay this wallet toward the product. The wallet can release itself at any time.</p>
              </Notice>
            )}
            {done === "release" && (
              <Notice tone="gold" role="status" title={`This wallet is released from ${listing.name}`}>
                <p>Payments to it no longer count toward the product, and the product's next version cannot name it as a payee.</p>
              </Notice>
            )}
            {payee ? (
              <div class="btn-row">
                {!counted(session.account) && (
                  <Button kind="solid" busy={busy === "sign"} onClick={() => act("sign")}>
                    Sign as this product's payee
                  </Button>
                )}
                <Button busy={busy === "release"} onClick={() => act("release")}>
                  Release this wallet
                </Button>
              </div>
            ) : (
              listing.payees.some((p) => !counted(p)) && <p class="field-hint">Each payee wallet signs for itself, which moves no money. Connect that wallet, or switch to it in your wallet, to sign here.</p>
            )}
            {owner ? (
              <>
                <p>Withdrawing takes it out of the catalog. Seats that picked it stop loading it from their next task, and agents can no longer find it. Its payments stay on its record page.</p>
                <div>
                  <Button kind="solid" busy={busy === "withdraw"} onClick={() => act("withdraw")}>
                    Sign and withdraw
                  </Button>
                </div>
              </>
            ) : (
              <p class="field-hint">{session ? "Only the owner's wallet can withdraw it, and this is another wallet." : "Connect the owner's wallet to withdraw it."}</p>
            )}
          </div>
        ))}
    </section>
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

