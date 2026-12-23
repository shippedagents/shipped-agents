// A workroom on Shipped's test machine in the page: the sites and other hosts as typed, the browser, the names of the
// client's test secrets, what stops any of them before a quote, and the request's runner object. A secret's value is
// never part of the build: it stays in this page, by name, until it is sent after signing, so a draft, a kept build or
// a reload never holds it.

import type { DeskConfig } from "../src/client/checks.ts";
import { hostRefusal, hostsOutside, RESERVED_NAMES, SECRET_BYTES_MAX, SECRET_NAME, SECRETS_MAX } from "../src/runner/names.ts";
import type { Errors } from "./hire.ts";
import { listOf } from "./verdict.ts";

export interface RunnerForm {
  on: boolean;
  /** Hosts as typed, one a line. */
  sites: string;
  hosts: string;
  browser: boolean;
  /** Each test secret's name, in the order added; its value is held apart (`holdSecret`). */
  secrets: string[];
}

export type RunnerOffer = NonNullable<DeskConfig["runner"]>;

export const emptyRunner = (): RunnerForm => ({ on: false, sites: "", hosts: "", browser: false, secrets: [] });

/** The hosts typed in a box, one a line or apart by spaces or commas, in lowercase as the desk takes them. */
export const hostsOf = (typed: string) => typed.split(/[\s,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean);

/** The request's runner object for a build that runs on the test machine. */
export const runnerOf = (form: RunnerForm) => ({ sites: hostsOf(form.sites), hosts: hostsOf(form.hosts), browser: form.browser, secrets: [...form.secrets] });

/**
 * Whether a workroom build runs on the test machine: always on a desk that runs its workrooms there (`runner` in its
 * config), whose quotes need runner, and elsewhere only when a build kept from such a desk still asks for it.
 */
export const onMachine = (form: RunnerForm, offer: RunnerOffer | undefined) => form.on || offer !== undefined;

/** The form a request's runner object came from, so "Ask again" reopens the build with it. */
export function runnerFormOf(raw: unknown): RunnerForm {
  const r = raw as Partial<Record<"sites" | "hosts" | "secrets", unknown>> & { browser?: unknown } | null | undefined;
  if (!r || typeof r !== "object") return emptyRunner();
  const names = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return { on: true, sites: names(r.sites).join("\n"), hosts: names(r.hosts).join("\n"), browser: r.browser === true, secrets: names(r.secrets) };
}

/** A kept build's test machine, held to what the page can show; anything out of shape is dropped. */
export function restoreRunner(raw: unknown): RunnerForm {
  const r = raw as Partial<RunnerForm> | null;
  if (!r || typeof r !== "object") return emptyRunner();
  const text = (v: unknown) => (typeof v === "string" ? v.slice(0, 2_000) : "");
  const secrets = Array.isArray(r.secrets) ? r.secrets.filter((s): s is string => typeof s === "string" && s.length <= 64).slice(0, SECRETS_MAX * 2) : [];
  return { on: r.on === true, sites: text(r.sites), hosts: text(r.hosts), browser: r.browser === true, secrets };
}

/**
 * What stops the test machine from going into a quote, by field: a desk that does not offer a part, a host the desk
 * would refuse or one outside the sites, a secret's name it would refuse, or a value over its limit. A machine that is
 * offline stops the workroom itself (`roomProblems`). A secret with no value yet does not stop the quote: the page asks
 * for it before anything is signed, as for a file it no longer holds.
 */
export function runnerProblems(form: RunnerForm, offer: RunnerOffer | undefined): Errors {
  if (!onMachine(form, offer)) return {};
  if (!offer) return { runner: "This desk runs no workroom on a test machine. Turn it off to ask for a quote." };
  if (!offer.live) return {};
  const errors: Errors = {};
  const sites = hostsOf(form.sites);
  const hosts = hostsOf(form.hosts);
  const listed = (names: string[], max: number, what: string) => {
    if (names.length > max) return `List at most ${max} ${what}. Remove ${names.length - max}.`;
    const bad = names.map(hostRefusal).find(Boolean);
    return bad ? `${bad} List each as a host name alone, such as app.example.com.` : null;
  };
  const site = listed(sites, offer.sitesMax, "sites");
  if (site) errors.runnerSites = site;
  const host = listed(hosts, offer.hostsMax, "hosts");
  if (host) errors.runnerHosts = host;
  const twice = [...sites, ...hosts].find((name, i, all) => all.indexOf(name) !== i);
  if (twice && !errors.runnerSites && !errors.runnerHosts) errors.runnerHosts = `${twice} is listed twice. List each host once, as a site or as another host.`;
  const outside = errors.runnerSites || errors.runnerHosts ? undefined : hostsOutside({ sites, hosts })[0];
  if (outside) errors.runnerHosts = `${outside} is not one of your sites or a host under one. List only hosts your sites need under them, such as api.app.example.com for app.example.com, or add it as a site with its own proof file.`;
  if ((sites.length || hosts.length) && !offer.network) errors.runnerSites = "The test machine reaches only the public code hosts now. Remove your sites and hosts to ask for a quote.";
  if (form.browser && !offer.browser) errors.runnerBrowser = "The test machine offers no browser now. Turn it off to ask for a quote.";
  else if (form.browser && !sites.length) errors.runnerBrowser = "The browser opens only your own sites. List at least one site, or turn the browser off.";
  const secrets = secretsProblem(form.secrets, offer);
  if (secrets) errors.runnerSecrets = secrets;
  return errors;
}

function secretsProblem(names: readonly string[], offer: RunnerOffer): string | null {
  if (!names.length) return null;
  if (!offer.secrets) return "The test machine takes no test secrets now. Remove them to ask for a quote.";
  const max = offer.secretsMax;
  if (names.length > max) return `Add at most ${max} test secrets. Remove ${names.length - max}.`;
  for (const name of names) {
    if (!name) return "Give each test secret a name, or remove it.";
    if (!SECRET_NAME.test(name)) return `${name.slice(0, 64)} is not a name a test secret can take. Use capital letters, digits and underscores, starting with a letter, such as DEPLOYER_KEY.`;
    if (RESERVED_NAMES.has(name)) return `${name} is a name the workroom keeps for itself. Name the secret something else.`;
  }
  const twice = names.find((name, i) => names.indexOf(name) !== i);
  if (twice) return `${twice} is named twice. Give each test secret a name of its own.`;
  const long = names.find((name) => utf8.encode(values.get(name) ?? "").byteLength > SECRET_BYTES_MAX);
  if (long) return `The value of ${long} is over the ${SECRET_BYTES_MAX.toLocaleString("en-GB")} bytes a test secret may be.`;
  return null;
}

const utf8 = new TextEncoder();

/** Test secrets' values typed in this page, by name: never written anywhere, gone when the page closes. */
const values = new Map<string, string>();

export const holdSecret = (name: string, value: string) => void (value ? values.set(name, value) : values.delete(name));
export const secretValue = (name: string) => values.get(name) ?? "";

/** A secret renamed in the form keeps the value typed for it. */
export function renameSecret(from: string, to: string) {
  const value = values.get(from);
  values.delete(from);
  if (value !== undefined && to) values.set(to, value);
}

/** The named secrets this page holds no value for. */
export const unheldSecrets = (names: readonly string[]) => names.filter((name) => !values.has(name));

/** The values the client sends, by the names the terms list them under. */
export const secretsFor = (names: readonly string[]): Record<string, string> => Object.fromEntries(names.flatMap((name) => (values.has(name) ? [[name, values.get(name)!]] : [])));

/** Forgets the values once the desk holds them, or the secret is removed. */
export const forgetSecrets = (names: readonly string[]) => names.forEach((name) => values.delete(name));

export const secretNames = (names: readonly string[]) => listOf([...names]);
