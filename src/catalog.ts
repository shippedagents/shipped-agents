import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Context, Hono, MiddlewareHandler } from "hono";
import { getAddress, hashTypedData, isAddress, isHex, verifyTypedData, type Address, type Hex } from "viem";
import { z } from "zod";
import { hashJson } from "@shippedcalls/sdk";
import { undirected } from "./client/text.ts";
import { DeskError } from "./errors.ts";
import type { Product } from "./marks.ts";
import { escape, hireWith, layout, productDocument, RECORD_HEADERS, REPOSITORY } from "./pages.ts";
import { checkSkill, fromBundle, readDir, toBundle, type Bundle, type Checked, type Problem } from "./skills/check.ts";
import { BUILTIN_DIR, pathClash, writeSkill, type CatalogSkill } from "./skills/load.ts";
import type { Manifest } from "./skills/manifest.ts";
import { imitates } from "./skills/names.ts";
import { answer, bodyOf, catalogMessage, HttpError, signatures, signedBody, type Verify } from "./skills/signed.ts";
import { payeeReleaseTypedData, payeeTypedData } from "./signing.ts";
import { sameDomain, type DomainRef } from "./typed-data.ts";

const SCHEMA = `
create table if not exists catalog_products (
  id text primary key, owner text not null, created_at integer not null,
  live integer, withdrawn_at integer
);
create table if not exists catalog_submissions (
  id text primary key, product text not null, state text not null, version integer,
  name text not null, description text not null, site text not null, owner text not null, payees text not null,
  hosts text not null, skill_version text not null, skill_hash text not null, bundle text not null,
  signature text not null, submitted_at integer not null, reviewed_at integer, reason text, superseded_at integer
);
create index if not exists catalog_submissions_product on catalog_submissions(product, submitted_at);
create unique index if not exists catalog_versions on catalog_submissions(product, version) where version is not null;
create table if not exists catalog_payee_statements (
  payee text not null, digest text not null, product text not null, owner text, deadline integer not null,
  signature text not null, at integer not null, primary key (payee, digest)
);
create index if not exists catalog_payee_statements_product on catalog_payee_statements(product, payee);
`;

/** How far ahead a payee's statement may run: one nobody sent cannot be used long after it was signed. */
const STATEMENT_DAYS = 7;

/** Addresses nobody spends from: a payee there would burn what agents pay. */
const BURNS = new Set(["0x000000000000000000000000000000000000dead", "0xdead000000000000000042069420694206942069", "0xdead000000000000000000000000000000000000"]);
const LOW = 0x10000n;

export type SubmissionState = "pending" | "approved" | "rejected" | "cancelled";

interface ProductRow {
  id: string;
  owner: string;
  created_at: number;
  live: number | null;
  withdrawn_at: number | null;
}

interface SubmissionRow {
  id: string;
  product: string;
  state: SubmissionState;
  version: number | null;
  name: string;
  description: string;
  site: string;
  owner: string;
  payees: string;
  hosts: string;
  skill_version: string;
  skill_hash: string;
  bundle: string;
  signature: string;
  submitted_at: number;
  reviewed_at: number | null;
  reason: string | null;
  superseded_at: number | null;
}

/** A listed product, as the catalog API and pages show it. */
export interface Listing {
  id: string;
  name: string;
  description: string;
  site: string;
  owner: Address;
  payees: Address[];
  /** The payees whose payments count toward the product: the owner's own wallet, and each wallet that signed for it. */
  provenPayees: Address[];
  version: number;
  skill: { name: string; version: string; hash: Hex; hosts: string[] };
  listedAt: number;
  updatedAt: number;
}

export interface ProductDetail extends Listing {
  versions: { version: number; skillVersion: string; hash: Hex; approvedAt: number; supersededAt: number | null }[];
  /** True while an update waits for review. The listed version stays live meanwhile. */
  updatePending: boolean;
}

export interface PayeeView {
  product: string;
  payee: Address;
  state: "signed" | "released";
}

export interface SubmissionView {
  id: string;
  product: string;
  state: SubmissionState;
  version: number | null;
  reason: string | null;
  submittedAt: number;
  reviewedAt: number | null;
}

const productInput = z.strictObject({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  site: z.string(),
  owner: z.string(),
  payees: z.array(z.string()).max(50),
});
export type ProductInput = z.infer<typeof productInput>;

export const submitBody = signedBody.extend({ product: z.unknown(), bundle: z.unknown() });
const deadline = z.number().int().positive().describe("Unix seconds: the last second the desk takes the statement.");
const signature = z.string().refine((v) => isHex(v), "hex").describe("The payee wallet's EIP-712 signature.");
export const payeeBody = z.object({ owner: z.string().describe("The wallet that lists the product."), deadline, signature });
export const releaseBody = z.object({ deadline, signature });

/** The hash a product's owner signs to submit or update it: `hashJson({ action: "catalog.submit", product, bundle })`. */
export const submitHash = (product: ProductInput, bundle: Bundle) => hashJson({ action: "catalog.submit", product, bundle });
export const withdrawHash = (id: string) => hashJson({ action: "catalog.withdraw", product: id });

export class CatalogError extends Error {
  readonly status: number;
  readonly code: string;
  readonly problems: Problem[];
  constructor(status: number, code: string, message: string, problems: Problem[] = []) {
    super(message);
    this.status = status;
    this.code = code;
    this.problems = problems;
  }
}

export interface CatalogOptions {
  db: DatabaseSync;
  /** Where approved bundles are written: `<dataDir>/catalog/<id>/v<version>/<id>`. */
  dataDir: string;
  builtinDir?: string;
  /** All domains a product declares must be available before the desk offers it for hire. */
  signDomains?: readonly DomainRef[];
  /** Addresses no product may name as a payee: the desk, the agents, the revenue wallet, token contracts. */
  reserved?: () => readonly Address[];
  /**
   * Payees the policy refuses, from private configuration. A product naming one is never queued or approved, and the
   * refusal says only that a payee is not allowed.
   */
  blocked?: () => readonly Address[];
  verify?: Verify;
  /**
   * Checks a payee's EIP-712 statement. An EOA check by default; pass `signedTyped` to accept smart accounts too. A
   * DeskError it throws, such as a chain that cannot be read, is the answer.
   */
  verifyTyped?: (args: { address: Address; typed: object; signature: Hex }) => Promise<boolean>;
  /** The desk's public URL and chain, which a payee's statement names. */
  desk: string;
  chainId: number;
  now?: () => number;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const list = (json: string) => JSON.parse(json) as string[];

function payeeProblem(address: Address, reserved: readonly Address[]): string | null {
  const lower = address.toLowerCase();
  if (BigInt(address) < LOW) return `${address} is the zero address or a reserved low address, which nobody spends from.`;
  if (BURNS.has(lower) || /^0x0+dead$/.test(lower) || /^0xdead0+$/.test(lower)) return `${address} is a known burn address. Payments sent there are lost.`;
  if (reserved.some((r) => same(r, address))) return `${address} belongs to Shipped Agents or to a token contract, so it cannot be a product's payee.`;
  return null;
}

/**
 * "List your product": a publisher submits a product with its skill, signed by the product's owner wallet; an operator
 * approves or rejects it; an approved submission becomes the next version and is listed. Updates go through review
 * again while the listed version stays live. Every product that was ever listed keeps its payees in `products()`, so
 * a withdrawn or updated product's old payees still mark payments correctly. A payee counts there only once its wallet
 * has signed for the product (the owner's own wallet needs no second signature), so a product cannot take over the
 * sales of a wallet it does not control.
 */
export function openCatalog({ db, dataDir, builtinDir = BUILTIN_DIR, signDomains = [], reserved = () => [], blocked = () => [], verify, verifyTyped = ({ address, typed, signature }) => verifyTypedData({ address, ...typed, signature } as never), desk, chainId, now = () => Math.floor(Date.now() / 1000) }: CatalogOptions) {
  db.exec(SCHEMA);
  const signed = signatures(db, { verify, now });
  const builtins = existsSync(builtinDir) ? readdirSync(builtinDir).filter((n) => !n.startsWith(".")) : [];
  const root = join(dataDir, "catalog");

  const one = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).get(...args) as T | undefined;
  const all = <T>(sql: string, ...args: (string | number | null)[]) => db.prepare(sql).all(...args) as T[];
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  const tx = <T>(fn: () => T): T => {
    db.exec("begin immediate");
    try {
      const out = fn();
      db.exec("commit");
      return out;
    } catch (error) {
      db.exec("rollback");
      throw error;
    }
  };

  const productRow = (id: string) => one<ProductRow>("select * from catalog_products where id = ?", id);
  const approvedOf = (id: string) => all<SubmissionRow>("select * from catalog_submissions where product = ? and state = 'approved' order by version", id);
  const liveRow = (p: ProductRow) => (p.live === null ? undefined : one<SubmissionRow>("select * from catalog_submissions where product = ? and version = ?", p.id, p.live));
  const dirOf = (id: string, version: number) => join(root, id, `v${version}`, id);
  const manifests = new Map<string, Manifest>();
  const canSign = (manifest: Manifest) => (manifest.sign ?? []).every((ref) => signDomains.some((domain) => sameDomain(domain, ref)));

  // Approved files are immutable. Recheck their hash once per version on each desk start, and keep availability
  // separate from approval so a configuration change never rewrites a paid hire's record.
  function offered(row: SubmissionRow): boolean {
    const key = `${row.product}@${row.version}`;
    const known = manifests.get(key);
    if (known) return canSign(known);
    let checked: Checked;
    try {
      checked = checkSkill(readDir(dirOf(row.product, row.version!)));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    if (!checked.ok || !checked.manifest || checked.hash !== row.skill_hash) return false;
    manifests.set(key, checked.manifest);
    return canSign(checked.manifest);
  }

  const lastStatement = (product: string, payee: string) => one<{ owner: string | null }>("select owner from catalog_payee_statements where product = ? and payee = ? order by rowid desc limit 1", product, getAddress(payee));

  /**
   * Whether payments to `payee` count toward the product: the owner's own wallet does, and any other wallet once its
   * latest statement for the product names this owner. A release by the wallet undoes either.
   */
  function counts(product: string, owner: string, payee: string): boolean {
    const last = lastStatement(product, payee);
    return last ? last.owner !== null && same(last.owner, owner) : same(payee, owner);
  }

  /**
   * Payees that count toward another product, listed now or before. A payee that does not count toward its product
   * leaves it free for another.
   */
  function takenPayees(except: string): Map<string, string> {
    const taken = new Map<string, string>();
    for (const row of all<{ product: string; payees: string; owner: string }>("select s.product, s.payees, p.owner from catalog_submissions s join catalog_products p on p.id = s.product where s.state = 'approved' and s.product != ?", except)) {
      for (const payee of list(row.payees)) if (counts(row.product, row.owner, payee)) taken.set(payee.toLowerCase(), row.product);
    }
    return taken;
  }

  /** Every check a product passes before it is queued, and again when it is approved. */
  function review(input: ProductInput, bundle: Bundle): { checked: Checked; problems: Problem[]; product: ProductInput & { owner: Address; payees: Address[] } } {
    const problems: Problem[] = [];
    const add = (path: string, message: string) => problems.push({ path, message });
    let entries;
    try {
      entries = fromBundle(bundle);
    } catch {
      throw new CatalogError(400, "bad_bundle", "The bundle is { files: [{ path, content }] } with each file's content in base64, as npm run cli -- skills pack writes it.");
    }
    const checked = checkSkill(entries);
    problems.push(...checked.problems);
    const clash = pathClash(entries);
    if (clash) problems.push(clash);
    const manifest = checked.manifest;

    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(input.id) || input.id.length > 64) add("product.id", "The product id is the skill's name: lowercase letters, digits and single hyphens.");
    if (manifest && manifest.name !== input.id) add("product.id", `The product id is ${input.id}, and the skill is named ${manifest.name}. They have to be the same.`);
    if (builtins.includes(input.id)) add("product.id", `${input.id} is the name of a built-in skill.`);
    if (manifest?.trade) problems.push({ path: "shipped.json", message: "Only a skill that comes with Shipped Agents declares trade: a listed skill cannot attach trading.", rule: "manifest-trade-runtime" });
    const imitation = imitates(input.id, builtins) ?? imitates(input.name, builtins);
    if (imitation) add("product.name", `${imitation} Choose a name that is your product's own.`);
    if (input.name.trim().length === 0 || input.name.length > 64) add("product.name", "The product's name is 1 to 64 characters.");
    if (/[<>]/.test(input.name)) add("product.name", "The product's name cannot contain < or >.");
    if (input.description.trim().length < 20 || input.description.length > 300) add("product.description", "The description is 20 to 300 characters: what the product does, in plain words.");
    if (/[<>]/.test(input.description)) add("product.description", "The description cannot contain < or >.");

    let siteHost: string | null = null;
    try {
      const site = new URL(input.site);
      if (site.protocol !== "https:" || site.username || site.password || site.port) add("product.site", "The site is an https address on the standard port.");
      else siteHost = site.hostname;
    } catch {
      add("product.site", "The site is the product's https address, such as https://acme.dev.");
    }
    if (siteHost && manifest && !manifest.hosts.includes(siteHost)) add("product.site", `${siteHost} is not among the skill's hosts. Add it to hosts in shipped.json, so the site an agent is shown is one it may reach.`);

    let owner: Address | null = null;
    if (!isAddress(input.owner, { strict: false })) add("product.owner", "The owner is the wallet that signs for the product: a 0x address.");
    else {
      owner = getAddress(input.owner);
      const problem = payeeProblem(owner, []);
      if (problem) add("product.owner", problem.replace("Payments sent there are lost.", "It cannot sign."));
    }
    if (manifest?.publisher && owner && manifest.publisher !== owner) add("shipped.json", `The manifest's publisher is ${manifest.publisher}, and the product's owner is ${owner}. They have to be the same wallet.`);

    const payees: Address[] = [];
    for (const raw of input.payees) {
      if (!isAddress(raw, { strict: false })) add("product.payees", `${raw} is not an address.`);
      else payees.push(getAddress(raw));
    }
    const refused = blocked();
    const isRefused = (payee: Address) => refused.some((r) => same(r, payee));
    if ([...payees, ...(manifest?.payees ?? [])].some(isRefused)) add("product.payees", "A payee is not allowed.");
    // No other problem may name a refused payee.
    for (const payee of payees) {
      if (isRefused(payee)) continue;
      const problem = payeeProblem(payee, reserved());
      if (problem) add("product.payees", problem);
    }
    if (manifest) {
      if (!canSign(manifest)) add("shipped.json", "This desk does not support every signing domain the skill declares.");
      const declared = new Set(manifest.payees);
      const given = new Set(payees);
      if (declared.size !== given.size || [...declared].some((p) => !given.has(p))) add("product.payees", "The product's payees and the payees in shipped.json have to be the same list, so every payment under the skill is labelled with this product.");
      if (manifest.spend.length > 0 && manifest.payees.length === 0) add("shipped.json", "A skill that spends has to name its payees.");
      for (const server of manifest.mcp) if (server.tools === null) add("shipped.json", `The MCP server ${server.name} lists no tools. A listed product names every tool an agent may call, so reviewers can see them.`);
    }
    const taken = takenPayees(input.id);
    for (const payee of payees) {
      if (isRefused(payee)) continue;
      const holder = taken.get(payee.toLowerCase());
      if (holder) add("product.payees", `${payee} is already a payee of ${holder}. Two products cannot share a payee, or a payment's label could name the wrong one.`);
      else if (lastStatement(input.id, payee)?.owner === null) add("product.payees", `${payee} signed that it is not a payee of ${input.id}. Leave it out, or have that wallet sign for ${input.id} again.`);
    }

    const existing = productRow(input.id);
    if (existing && owner && !same(existing.owner, owner)) throw new CatalogError(403, "not_owner", `${input.id} is listed by another wallet. Only ${getAddress(existing.owner)} can update it.`);
    return { checked, problems, product: { ...input, owner: owner ?? (input.owner as Address), payees } };
  }

  function listing(p: ProductRow, live: SubmissionRow): Listing {
    const first = one<{ at: number }>("select min(reviewed_at) as at from catalog_submissions where product = ? and state = 'approved'", p.id)!;
    return {
      id: p.id,
      name: live.name,
      description: live.description,
      site: live.site,
      owner: getAddress(p.owner),
      payees: list(live.payees).map((a) => getAddress(a)),
      provenPayees: list(live.payees).filter((a) => counts(p.id, p.owner, a)).map((a) => getAddress(a)),
      version: live.version!,
      skill: { name: p.id, version: live.skill_version, hash: live.skill_hash as Hex, hosts: list(live.hosts) },
      listedAt: first.at,
      updatedAt: live.reviewed_at!,
    };
  }

  function statementPayee(payee: string, deadline: number): Address {
    if (!isAddress(payee, { strict: false })) throw new CatalogError(400, "bad_request", `${payee} is not an address.`);
    const at = now();
    if (deadline <= at || deadline > at + STATEMENT_DAYS * 86_400) throw new CatalogError(400, "bad_deadline", `The deadline is the last unix second the desk takes the statement: in the future and at most ${STATEMENT_DAYS} days ahead. Sign again with a new one.`);
    return getAddress(payee);
  }

  /** Whether a submission of the product, in review or approved, names the payee; by `owner` when given. */
  const named = (productId: string, payee: Address, owner?: Address) =>
    all<{ payees: string; owner: string }>("select payees, owner from catalog_submissions where product = ? and state in ('pending', 'approved')", productId).some((r) => (!owner || same(r.owner, owner)) && list(r.payees).some((p) => same(p, payee)));

  /** Records a payee's statement once: the same signed statement, however its signature is spelled, is refused the second time. */
  async function record(payee: Address, typed: object, signature: Hex, product: string, owner: Address | null, deadline: number) {
    const ok = await verifyTyped({ address: payee, typed, signature }).catch((error: unknown) => {
      if (error instanceof DeskError) throw error;
      return false;
    });
    if (!ok) throw new CatalogError(401, "bad_signature", `The signature is not ${payee}'s over this statement. Sign it with that wallet, for this product and this desk.`);
    const digest = hashTypedData(typed as never);
    const added = run("insert or ignore into catalog_payee_statements (payee, digest, product, owner, deadline, signature, at) values (?, ?, ?, ?, ?, ?, ?)", payee, digest, product, owner, deadline, signature, now());
    if (Number(added.changes) === 0) throw new CatalogError(409, "replayed", "This statement was already used. Sign a new one.");
  }

  const submissionView = (row: SubmissionRow): SubmissionView => ({ id: row.id, product: row.product, state: row.state, version: row.version, reason: row.reason, submittedAt: row.submitted_at, reviewedAt: row.reviewed_at });

  const catalog = {
    /** Live products, in order of name. Placement is never sold, so this is the only order. */
    list(): Listing[] {
      const out: Listing[] = [];
      for (const p of all<ProductRow>("select * from catalog_products where live is not null")) {
        const live = liveRow(p);
        if (live && offered(live)) out.push(listing(p, live));
      }
      return out.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }) || a.id.localeCompare(b.id));
    },

    get(id: string): ProductDetail | null {
      const p = productRow(id);
      const live = p && liveRow(p);
      if (!p || !live || !offered(live)) return null;
      return {
        ...listing(p, live),
        versions: approvedOf(id).map((r) => ({ version: r.version!, skillVersion: r.skill_version, hash: r.skill_hash as Hex, approvedAt: r.reviewed_at!, supersededAt: r.superseded_at })),
        updatePending: Boolean(one("select 1 from catalog_submissions where product = ? and owner = ? and state = 'pending'", id, p.owner)),
      };
    },

    /** The files of a listed version, live or earlier, as an upload bundle anyone can check against its hash. */
    bundle(id: string, version?: number): Bundle | null {
      const p = productRow(id);
      if (!p || p.live === null) return null;
      const row = one<SubmissionRow>("select * from catalog_submissions where product = ? and version = ? and state = 'approved'", id, version ?? p.live);
      if (!row || (version === undefined && !offered(row))) return null;
      return toBundle(readDir(dirOf(id, row.version!)));
    },

    submission(id: string): SubmissionView | null {
      const row = one<SubmissionRow>("select * from catalog_submissions where id = ?", id);
      return row ? submissionView(row) : null;
    },

    /** Checks and queues a signed submission. A newer submission for the same product replaces one still pending. */
    async submit(raw: unknown): Promise<SubmissionView> {
      const parsed = submitBody.safeParse(raw);
      if (!parsed.success) throw new CatalogError(400, "bad_request", "Send { product: { id, name, description, site, owner, payees }, bundle, at, signature }.");
      const product = productInput.safeParse(parsed.data.product);
      if (!product.success) throw new CatalogError(400, "bad_request", `product has id, name, description, site, owner and payees: ${product.error.issues.map((i) => `${i.path.join(".") || "product"} ${i.message}`).join("; ")}.`);
      const bundle = parsed.data.bundle as Bundle;
      const { checked, problems, product: clean } = review(product.data, bundle);
      if (problems.length > 0) throw new CatalogError(422, "refused", `The product was not queued: ${problems.length} ${problems.length === 1 ? "problem" : "problems"}. ${problems[0]!.path}: ${problems[0]!.message}`, problems);
      await signed.check(clean.owner, catalogMessage(clean.id, desk, parsed.data.at, submitHash(product.data, bundle)), parsed.data.at, parsed.data.signature);
      const id = randomUUID();
      const at = now();
      tx(() => {
        run("update catalog_submissions set state = 'cancelled', reviewed_at = ?, reason = 'Replaced by a newer submission.', bundle = '' where product = ? and owner = ? and state = 'pending'", at, clean.id, clean.owner);
        run(
          "insert into catalog_submissions (id, product, state, name, description, site, owner, payees, hosts, skill_version, skill_hash, bundle, signature, submitted_at) values (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          id, clean.id, clean.name.trim(), clean.description.trim(), new URL(clean.site).href, clean.owner, JSON.stringify(clean.payees), JSON.stringify(checked.manifest!.hosts), checked.manifest!.version, checked.hash!, JSON.stringify(bundle), parsed.data.signature, at,
        );
      });
      return catalog.submission(id)!;
    },

    async withdraw(productId: string, raw: unknown): Promise<{ withdrawn: string }> {
      const parsed = signedBody.safeParse(raw);
      if (!parsed.success) throw new CatalogError(400, "bad_request", "Send { at, signature }.");
      const p = productRow(productId);
      if (!p || p.live === null) throw new CatalogError(404, "not_found", "Nothing is listed under that id. A submission still in review is replaced by submitting a newer one.");
      await signed.check(getAddress(p.owner), catalogMessage(productId, desk, parsed.data.at, withdrawHash(productId)), parsed.data.at, parsed.data.signature);
      const at = now();
      tx(() => {
        run("update catalog_products set live = null, withdrawn_at = ? where id = ?", at, productId);
        run("update catalog_submissions set state = 'cancelled', reviewed_at = ?, reason = 'Withdrawn by its owner.', bundle = '' where product = ? and owner = ? and state = 'pending'", at, productId, p.owner);
      });
      return { withdrawn: productId };
    },

    /**
     * A payee wallet's signed statement that payments to it count toward `productId` as `owner` lists it. A submission of
     * the product by that owner, in review or approved, has to name the payee, and the payee may count toward no other
     * product.
     */
    async signPayee(productId: string, payee: string, raw: unknown): Promise<PayeeView> {
      const parsed = payeeBody.safeParse(raw);
      if (!parsed.success) throw new CatalogError(400, "bad_request", "Send { owner, deadline, signature }: the payee wallet's EIP-712 signature over Payee { product, owner, desk, deadline }.");
      const who = statementPayee(payee, parsed.data.deadline);
      if (!isAddress(parsed.data.owner, { strict: false })) throw new CatalogError(400, "bad_request", "The owner is the wallet that lists the product: a 0x address.");
      const owner = getAddress(parsed.data.owner);
      if (!named(productId, who, owner)) throw new CatalogError(404, "not_found", `No submission of ${productId} by ${owner} names ${who} as a payee.`);
      const holder = takenPayees(productId).get(who.toLowerCase());
      if (holder) throw new CatalogError(409, "payee_taken", `Payments to ${who} count toward ${holder}. Sign its release from ${holder} with that wallet first.`);
      await record(who, payeeTypedData(chainId, { product: productId, owner, desk, deadline: BigInt(parsed.data.deadline) }), parsed.data.signature as Hex, productId, owner, parsed.data.deadline);
      return { product: productId, payee: who, state: "signed" };
    },

    /** A payee wallet's signed statement that payments to it do not count toward `productId`, whoever claimed it. */
    async releasePayee(productId: string, payee: string, raw: unknown): Promise<PayeeView> {
      const parsed = releaseBody.safeParse(raw);
      if (!parsed.success) throw new CatalogError(400, "bad_request", "Send { deadline, signature }: the payee wallet's EIP-712 signature over PayeeRelease { product, desk, deadline }.");
      const who = statementPayee(payee, parsed.data.deadline);
      if (!named(productId, who)) throw new CatalogError(404, "not_found", `No submission of ${productId} names ${who} as a payee.`);
      await record(who, payeeReleaseTypedData(chainId, { product: productId, desk, deadline: BigInt(parsed.data.deadline) }), parsed.data.signature as Hex, productId, null, parsed.data.deadline);
      return { product: productId, payee: who, state: "released" };
    },

    /** The review queue, oldest first, with what a reviewer needs to read: every file's text and the checker's warnings. */
    queue() {
      return all<SubmissionRow>("select * from catalog_submissions where state = 'pending' order by submitted_at").map((row) => {
        const bundle = JSON.parse(row.bundle) as Bundle;
        const checked = checkSkill(fromBundle(bundle));
        const current = productRow(row.product);
        return {
          ...submissionView(row),
          update: current?.live !== null && current?.live !== undefined,
          product: { id: row.product, name: row.name, description: row.description, site: row.site, owner: getAddress(row.owner), payees: list(row.payees).map((a) => getAddress(a)), provenPayees: list(row.payees).filter((a) => counts(row.product, row.owner, a)).map((a) => getAddress(a)) },
          skill: { version: row.skill_version, hash: row.skill_hash, manifest: checked.manifest, warnings: checked.warnings },
          files: bundle.files.map((f) => ({ path: f.path, text: Buffer.from(f.content, "base64").toString("utf8") })),
        };
      });
    },

    /** Lists the submission as the product's next version. Every check runs again, against the catalog as it is now. */
    approve(submissionId: string): ProductDetail {
      const row = one<SubmissionRow>("select * from catalog_submissions where id = ?", submissionId);
      if (!row) throw new CatalogError(404, "not_found", "No submission has that id.");
      if (row.state !== "pending") throw new CatalogError(409, "not_pending", `This submission is ${row.state}.`);
      const bundle = JSON.parse(row.bundle) as Bundle;
      const input: ProductInput = { id: row.product, name: row.name, description: row.description, site: row.site, owner: row.owner, payees: list(row.payees) };
      const { checked, problems } = review(input, bundle);
      if (problems.length > 0) throw new CatalogError(422, "refused", `The submission no longer passes review. ${problems[0]!.path}: ${problems[0]!.message}`, problems);
      if (checked.hash !== row.skill_hash) throw new CatalogError(409, "changed", "The stored bundle does not match its hash.");
      const at = now();
      const version = (one<{ v: number | null }>("select max(version) as v from catalog_submissions where product = ?", row.product)!.v ?? 0) + 1;
      const dir = join(root, row.product, `v${version}`);
      if (lstatSync(dir, { throwIfNoEntry: false })) rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeSkill(dir, row.product, fromBundle(bundle));
      tx(() => {
        if (!productRow(row.product)) run("insert into catalog_products (id, owner, created_at) values (?, ?, ?)", row.product, row.owner, at);
        run("update catalog_submissions set superseded_at = ? where product = ? and state = 'approved' and superseded_at is null", at, row.product);
        run("update catalog_submissions set state = 'approved', version = ?, reviewed_at = ?, bundle = '' where id = ?", version, at, submissionId);
        run("update catalog_submissions set state = 'cancelled', reviewed_at = ?, reason = 'Another wallet listed this id first.', bundle = '' where product = ? and state = 'pending' and owner != ?", at, row.product, row.owner);
        run("update catalog_products set live = ?, withdrawn_at = null where id = ?", version, row.product);
      });
      return catalog.get(row.product)!;
    },

    reject(submissionId: string, reason: string): SubmissionView {
      const text = reason.trim();
      if (text.length < 3 || text.length > 500) throw new CatalogError(400, "bad_reason", "Give the publisher a reason of 3 to 500 characters they can act on.");
      const row = one<SubmissionRow>("select * from catalog_submissions where id = ?", submissionId);
      if (!row) throw new CatalogError(404, "not_found", "No submission has that id.");
      if (row.state !== "pending") throw new CatalogError(409, "not_pending", `This submission is ${row.state}.`);
      run("update catalog_submissions set state = 'rejected', reviewed_at = ?, reason = ?, bundle = '' where id = ?", now(), text, submissionId);
      return catalog.submission(submissionId)!;
    },

    /** Products for `markOf`: every product ever listed, with the payees of all its approved versions that count toward it. */
    products(): Product[] {
      const out: Product[] = [];
      for (const p of all<ProductRow>("select * from catalog_products")) {
        const versions = approvedOf(p.id);
        if (versions.length === 0) continue;
        const payees = [...new Set(versions.flatMap((v) => list(v.payees)).map((a) => getAddress(a)))];
        out.push({ id: p.id, name: versions.at(-1)!.name, owner: getAddress(p.owner), payees: payees.filter((a) => counts(p.id, p.owner, a)) });
      }
      return out;
    },

    /** Live catalog skills for the loader. */
    live(): CatalogSkill[] {
      return catalog.list().map((l) => ({ product: { id: l.id, name: l.name, version: l.version, site: l.site, owner: l.owner }, skillVersion: l.skill.version, hash: l.skill.hash, dir: dirOf(l.id, l.version) }));
    },

    /**
     * One approved version for the loader, live or earlier, unless the product was withdrawn. `agreed` is for terms a
     * hire already holds: a withdrawal stops new hires, and the version those terms name still loads.
     */
    skillAt(id: string, version: number, agreed = false): CatalogSkill | null {
      const p = productRow(id);
      if (!p || (p.live === null && !agreed)) return null;
      const row = one<SubmissionRow>("select * from catalog_submissions where product = ? and version = ? and state = 'approved'", id, version);
      if (!row || (!agreed && !offered(row))) return null;
      return { product: { id, name: row.name, version, site: row.site, owner: getAddress(p.owner) }, skillVersion: row.skill_version, hash: row.skill_hash as Hex, dir: dirOf(id, version) };
    },

    /** The seat secrets an approved version's skill names: a job has no vault to hold them. Read once per version. */
    secretsOf(id: string, version: number): string[] {
      if (!catalog.skillAt(id, version)) return [];
      return manifests.get(`${id}@${version}`)!.secrets;
    },

    /** Splits names (a seat quote's `skills`) into listed products and names nothing is listed under. */
    resolve(names: readonly string[]): { found: Listing[]; missing: string[] } {
      const listed = catalog.list();
      const found: Listing[] = [];
      const missing: string[] = [];
      for (const name of names) {
        const hit = listed.find((l) => l.id === name);
        if (hit) found.push(hit);
        else missing.push(name);
      }
      return { found, missing };
    },
  };
  return catalog;
}

export type Catalog = ReturnType<typeof openCatalog>;

const fail = (error: unknown) => (error instanceof CatalogError ? Object.assign(new HttpError(error.status, error.code, error.message), { problems: error.problems }) : error);

function respond(c: Context, error: unknown) {
  const e = fail(error);
  if (e instanceof HttpError && "problems" in e && Array.isArray(e.problems) && e.problems.length > 0) return c.json({ error: e.code, detail: e.message, problems: e.problems }, e.status as 400);
  return answer(c, e);
}

export interface CatalogRoutes {
  catalog: Catalog;
  /** The operator auth middleware, applied to every `/v1/ops/catalog` route. */
  requireOperator: MiddlewareHandler;
}

/**
 * Public: `GET /v1/catalog`, `GET /v1/catalog/:id`, `GET /v1/catalog/:id/bundle`, `POST /v1/catalog/submissions`,
 * `GET /v1/catalog/submissions/:id`, `POST /v1/catalog/:id/withdraw`, a payee's `POST /v1/catalog/:id/payees/:payee`
 * `{ owner, deadline, signature }` and `POST /v1/catalog/:id/payees/:payee/release` `{ deadline, signature }`, and the
 * pages `GET /catalog`, `GET /catalog/:id`.
 * Operator: `GET /v1/ops/catalog/queue`, `POST /v1/ops/catalog/submissions/:id/approve`,
 * `POST /v1/ops/catalog/submissions/:id/reject` `{ reason }`.
 */
export function mountCatalog(app: Hono, { catalog, requireOperator }: CatalogRoutes) {
  app.get("/v1/catalog", (c) => c.json({ order: "name", products: catalog.list() }));
  app.get("/v1/catalog/submissions/:id", (c) => {
    const view = catalog.submission(c.req.param("id"));
    return view ? c.json(view) : c.json({ error: "not_found", detail: "No submission has that id." }, 404);
  });
  app.post("/v1/catalog/submissions", async (c) => {
    try {
      return c.json(await catalog.submit(await bodyOf(c)), 202);
    } catch (error) {
      return respond(c, error);
    }
  });
  app.get("/v1/catalog/:id", (c) => {
    const detail = catalog.get(c.req.param("id"));
    return detail ? c.json(detail) : c.json({ error: "not_found", detail: "No listed product has that id." }, 404);
  });
  app.get("/v1/catalog/:id/bundle", (c) => {
    const version = c.req.query("version");
    const bundle = catalog.bundle(c.req.param("id"), version && /^\d+$/.test(version) ? Number(version) : undefined);
    return bundle ? c.json(bundle) : c.json({ error: "not_found", detail: "No listed product has that id and version." }, 404);
  });
  app.post("/v1/catalog/:id/withdraw", async (c) => {
    try {
      return c.json(await catalog.withdraw(c.req.param("id"), await bodyOf(c)));
    } catch (error) {
      return respond(c, error);
    }
  });
  app.post("/v1/catalog/:id/payees/:payee", async (c) => {
    try {
      return c.json(await catalog.signPayee(c.req.param("id"), c.req.param("payee"), await bodyOf(c)));
    } catch (error) {
      return respond(c, error);
    }
  });
  app.post("/v1/catalog/:id/payees/:payee/release", async (c) => {
    try {
      return c.json(await catalog.releasePayee(c.req.param("id"), c.req.param("payee"), await bodyOf(c)));
    } catch (error) {
      return respond(c, error);
    }
  });

  app.get("/catalog", (c) => c.html(catalogPage(catalog.list()), 200, RECORD_HEADERS));
  app.get("/catalog/:id", (c) => {
    const detail = catalog.get(c.req.param("id"));
    return detail ? c.html(productPage(detail), 200, RECORD_HEADERS) : c.notFound();
  });

  app.use("/v1/ops/catalog/*", requireOperator);
  app.get("/v1/ops/catalog/queue", (c) => c.json({ submissions: catalog.queue() }));
  app.post("/v1/ops/catalog/submissions/:id/approve", (c) => {
    try {
      return c.json(catalog.approve(c.req.param("id")));
    } catch (error) {
      return respond(c, error);
    }
  });
  app.post("/v1/ops/catalog/submissions/:id/reject", async (c) => {
    try {
      const body = z.object({ reason: z.string() }).safeParse(await bodyOf(c));
      if (!body.success) throw new CatalogError(400, "bad_request", "Send { reason }.");
      return c.json(catalog.reject(c.req.param("id"), body.data.reason));
    } catch (error) {
      return respond(c, error);
    }
  });
}

const hostOf = (site: string) => new URL(site).hostname;

export function catalogPage(products: readonly Listing[]): string {
  const items = products.map(
    (p) => `<li><h2><a href="/catalog/${escape(p.id)}">${escape(undirected(p.name))}</a></h2><p>${escape(undirected(p.description))}</p><p class="muted">${escape(hostOf(p.site))} · version ${p.version} · <a href="/products/${escape(p.id)}">payments on the record</a> · <a href="${escape(hireWith(p.id))}">Hire an agent with this skill</a></p></li>`,
  );
  return layout(
    "Catalog · Shipped Agents",
    `<h1>Catalog</h1>
<p class="lede">Products Shipped agents can use and pay for while they work for their clients.</p>
<p>Listing is free and placement is never sold, so products appear in order of name.</p>
${items.length ? `<ul class="products">${items.join("")}</ul>` : "<p class=\"muted\">No products are listed yet.</p>"}
<h2>List your product</h2>
<p>Package your product as a skill: the instructions an agent follows to use it, and the hosts and payees it may reach. When an agent on another client's job pays for it, the payment is labelled Earned on the agent's public record. A payment counts toward your product once the wallet it went to has signed for the product; your own wallet needs no second signature.</p>
<p>Check the skill with <code>npm run cli -- skills check</code> in a checkout of ${REPOSITORY}, then submit it signed by your product's wallet. Every submission and every update is reviewed before it is listed.</p>`,
  );
}

/**
 * A listed product's page without the record's totals. `/products/:id` serves the same layout with them, and this page
 * links there.
 */
export function productPage(p: ProductDetail): string {
  return productDocument({ id: p.id, name: p.name, listing: p, totals: null, payments: null, shown: null, legend: [] });
}
