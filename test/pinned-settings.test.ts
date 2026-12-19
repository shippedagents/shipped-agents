import { test } from "node:test";
import { zeniJob } from "../src/board/contract.ts";
import assert from "node:assert/strict";
import { getAddress, zeroAddress, type Address } from "viem";
import { USDG } from "../src/chain.ts";
import { DEV_PRICES, loadConfig, publicView, sealedHash } from "../src/config.ts";
import { startRefusal } from "../src/server.ts";
import { BUY_ATTEMPTS, holdingPins, holdingsCap, MAX_GAS, MAX_IN, MAX_PINS, poolIdOf, signingPins } from "../src/pinned/settings.ts";
import { FIELDS, holding, HOOKS, PAYER, POOL, QUOTER, ROUTER, sealed, signing, TOKEN, WALLET } from "./pinned-world.ts";

const holdings = (...entries: unknown[]) => holdingPins(JSON.stringify(entries));
const signings = (...entries: unknown[]) => signingPins(JSON.stringify(entries));

test("unset, both settings pin nothing, and the desk's config is as it was", () => {
  assert.deepEqual(holdingPins(undefined), []);
  assert.deepEqual(signingPins(""), []);
  const config = loadConfig({ ...DEV_PRICES });
  assert.deepEqual([config.pinnedHoldings, config.pinnedSigning], [[], []]);
});

test("a pinned holding takes exactly its fields, a pool of ETH and the token whose id matches, and caps that hold", () => {
  const [pin] = holdings(holding());
  assert.deepEqual([pin!.agentId, pin!.wallet, pin!.token, pin!.maxIn, pin!.minHold, pin!.maxGas, pin!.slippageBps, pin!.holdUntil], ["7", WALLET, getAddress(TOKEN), 70_000_000_000_000_000n, 6n * 10n ** 18n, 20_000_000_000_000n, 99, 1_800_000_000]);
  assert.equal(pin!.route.poolId, poolIdOf(POOL));
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ extra: 1 }, /has no field "extra"/],
    [{ maxIn: (MAX_IN + 1n).toString() }, /maxIn is a whole number of wei/],
    [{ maxIn: 70_000_000_000_000_000 }, /maxIn is a whole number of wei as a string/],
    [{ maxIn: "0" }, /maxIn/],
    [{ maxGas: "1000000000000001" }, /maxGas/],
    [{ slippageBps: 0 }, /slippageBps is a whole number from 1 to 100/],
    [{ slippageBps: 101 }, /slippageBps/],
    [{ minHold: "0" }, /minHold is a whole number of the token's base units/],
    [{ minHold: 6 }, /minHold/],
    [{ minHold: undefined }, /has no minHold/],
    [{ holdUntil: "soon" }, /holdUntil/],
    [{ agentId: 7 }, /agentId is the agent's id as a string/],
    [{ token: zeroAddress }, /token is the zero address/],
    [{ route: { router: ROUTER, quoter: QUOTER, pool: POOL, poolId: `0x${"1".repeat(64)}` } }, /is not the id of route.pool/],
    [{ route: { router: ROUTER, quoter: QUOTER, pool: { ...POOL, currency0: QUOTER }, poolId: poolIdOf(POOL) } }, /a pool of native ETH \(currency0, the zero address\) and the token/],
    [{ route: { router: ROUTER, quoter: QUOTER, pool: { ...POOL, fee: 0x1000000 }, poolId: poolIdOf(POOL) } }, /fee is a whole number/],
    [{ route: { router: TOKEN, quoter: QUOTER, pool: POOL, poolId: poolIdOf(POOL) } }, /four different contracts/],
    [{ route: { router: ROUTER, quoter: QUOTER, pool: POOL } }, /route has no poolId/],
  ];
  for (const [change, message] of refused) assert.throws(() => holdings(holding(change)), message, JSON.stringify(change));
  assert.throws(() => holdings(holding(), holding({ wallet: PAYER })), /names an agent twice/);
  assert.throws(() => holdings(holding(), holding({ agentId: "8" })), /names a wallet twice/);
  assert.throws(() => holdingPins("[]"), /1 to 10 entries/);
  assert.throws(() => holdingPins("{"), /is not JSON/);
});

test("the desk refuses a pinned token agents pay in, ETH in the caps, or a holding on another chain", () => {
  const base = { ...DEV_PRICES, SA_CHAIN_ID: "4663" };
  const pinned = (settings: Record<string, string>) => ({ ...base, ...sealed({ SA_PINNED_HOLDINGS_CAP: "70020000000000000", ...settings }) });
  const one = JSON.stringify([holding()]);
  assert.equal(loadConfig(pinned({ SA_PINNED_HOLDINGS: one })).pinnedHoldingsCap, 70_020_000_000_000_000n);
  assert.throws(() => loadConfig({ ...base, ...sealed({ SA_PINNED_HOLDINGS: one }) }), /SA_PINNED_HOLDINGS_CAP is not/);
  assert.throws(() => loadConfig({ ...base, ...sealed({ SA_PINNED_HOLDINGS_CAP: "1" }) }), /SA_PINNED_HOLDINGS_CAP goes with SA_PINNED_HOLDINGS/);
  for (const token of [USDG, zeniJob.token]) {
    const pool = { ...POOL, currency1: token };
    const route = { router: ROUTER, quoter: QUOTER, pool, poolId: poolIdOf(pool) };
    assert.throws(() => loadConfig(pinned({ SA_PINNED_HOLDINGS: JSON.stringify([holding({ token, route })]) })), /is one agents pay in/);
  }
  const caps = (asset: Address) => JSON.stringify([{ chainId: 4663, asset, symbol: "X", decimals: 18, perPayment: "1", perJob: "1", perDay: "1" }]);
  assert.throws(() => loadConfig({ ...pinned({ SA_PINNED_HOLDINGS: one }), SA_CAPS: caps(TOKEN) }), /is one agents pay in/);
  assert.throws(() => loadConfig({ ...pinned({ SA_PINNED_HOLDINGS: one }), SA_CAPS: caps(zeroAddress) }), /SA_CAPS lets agents pay in ETH on the desk's chain/);
  assert.throws(() => loadConfig(pinned({ SA_PINNED_HOLDINGS: JSON.stringify([holding({ chainId: 8453 })]) })), /the desk runs on 4663/);
  // A holding agent may also do automatic board work: only rotation and retirement wait for its holding.
  assert.equal(loadConfig({ ...pinned({ SA_PINNED_HOLDINGS: one }), SA_BOARD_AUTO: JSON.stringify({ agents: [{ agentId: 7, wallet: WALLET, name: "Reader" }] }) }).pinnedHoldings.length, 1);
});

test("the desk-wide cap leaves room for the gas of failed buys, up to what ten pins could spend", () => {
  const pins = holdingPins(JSON.stringify([holding()]));
  const sum = 70_020_000_000_000_000n;
  assert.equal(holdingsCap(String(sum + 3n * 20_000_000_000_000n), pins), sum + 60_000_000_000_000n, "above the pins' own buys and gas");
  const most = BigInt(MAX_PINS) * (MAX_IN + BigInt(BUY_ATTEMPTS) * MAX_GAS);
  assert.equal(holdingsCap(String(most), pins), most);
  assert.throws(() => holdingsCap(String(most + 1n), pins), new RegExp(`from 1 to ${most}`));
  assert.throws(() => holdingsCap("0", pins), /from 1 to/);
});

test("the pinned settings travel sealed: only their hash is measured, and the desk takes no other value", () => {
  const hires = { ...DEV_PRICES, SA_CHAIN_ID: "4663", SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100" };
  const settings = { SA_PINNED_HOLDINGS: JSON.stringify([holding()]), SA_PINNED_HOLDINGS_CAP: "70020000000000000", SA_PINNED_SIGNING: JSON.stringify([signing()]), SA_INVITED_SINGLE_JOBS: "1" };
  const env = { ...hires, ...sealed(settings) };
  const config = loadConfig(env);
  assert.deepEqual([config.pinnedHoldings.length, config.pinnedSigning.length, config.invitedSingleJobs, config.pinnedSealed], [1, 1, true, true]);
  assert.equal(startRefusal({ ...config, dev: true }), null);
  // Nothing the desk publishes names what the sealed settings pin; /v1/config says only that the invited route is on.
  const published = JSON.stringify(publicView(config));
  for (const secret of [TOKEN, WALLET, PAYER, ROUTER, HOOKS, "SA_PINNED", "Example Ballot", "api.example.test"]) assert.equal(published.toLowerCase().includes(secret.toLowerCase()), false, secret);
  assert.equal((publicView(config) as { hire?: { invited?: true } }).hire?.invited, true);

  assert.throws(() => loadConfig({ ...env, SA_PINNED_SHA256: sealedHash(`${env.SA_PINNED} `) }), /does not hash to SA_PINNED_SHA256/);
  assert.throws(() => loadConfig({ ...env, SA_PINNED_SHA256: undefined } as never), /SA_PINNED_SHA256 is not/);
  assert.throws(() => loadConfig({ ...env, SA_PINNED_SHA256: env.SA_PINNED_SHA256.toUpperCase() }), /64 lowercase hex/);
  assert.throws(() => loadConfig({ ...env, SA_INVITED_SINGLE_JOBS: "1" }), /SA_INVITED_SINGLE_JOBS go inside SA_PINNED/);
  assert.throws(() => loadConfig({ ...hires, ...sealed({ ...settings, SA_PINNED_EXTRA: "1" }) }), /holds "SA_PINNED_EXTRA"/);
  const array = JSON.stringify([settings]);
  assert.throws(() => loadConfig({ ...hires, SA_PINNED: array, SA_PINNED_SHA256: sealedHash(array) }), /is an object of/);
  // Outside development mode the four come sealed or not at all; a development desk may set them on their own.
  assert.throws(() => loadConfig({ ...hires, ...settings }), /travel sealed in SA_PINNED/);
  assert.equal(loadConfig({ ...hires, ...settings, SA_DEV: "1" }).pinnedSealed, false);
  // A measured hash whose sealed settings did not arrive stops the desk, development or not.
  const unsent = loadConfig({ ...hires, SA_PINNED_SHA256: env.SA_PINNED_SHA256 });
  assert.equal(unsent.pinnedHoldings.length, 0);
  assert.match(startRefusal(unsent) ?? "", /SA_PINNED, the sealed settings it measures, did not arrive/);
  assert.match(startRefusal({ ...unsent, dev: true }) ?? "", /did not arrive/);
});

test("a pinned message names its domain exactly, its type string, a rule for every field and where its signature may go", () => {
  const [pin] = signings(signing());
  assert.equal(pin!.primaryType, "Ballot");
  assert.deepEqual(pin!.domain, { name: "Example Ballot", version: "1" });
  assert.deepEqual(pin!.fields.map((f) => [f.path, f.type, f.inList, f.rule.kind]), [
    ["voter", "address", false, "signer"],
    ["round", "string", false, "utcWeek"],
    ["choices", "Choice[]", false, "items"],
    ["choices[].item", "uint32", true, "range"],
    ["choices[].label", "string", true, "length"],
    ["choices[].note", "string", true, "length"],
    ["choices[].weight", "uint16", true, "range"],
    ["time", "uint64", false, "now"],
    ["nonce", "uint64", false, "fresh"],
  ]);
  const bound = signings(signing({ domain: { name: "Example", version: "2", chainId: 4663, verifyingContract: TOKEN } }))[0]!;
  assert.deepEqual(bound.domain, { name: "Example", version: "2", chainId: 4663, verifyingContract: getAddress(TOKEN) });
  const { voter: _voter, ...noVoter } = FIELDS;
  const refused: [Record<string, unknown>, RegExp][] = [
    [{ domain: { name: "Example", version: "1", verifier: TOKEN } }, /has no field "verifier"/],
    [{ domain: { name: "Example" } }, /domain has no version/],
    [{ type: "Ballot(address voter" }, /is not an EIP-712 type string/],
    [{ type: "Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)", fields: { owner: { is: "signer" }, spender: { oneOf: [PAYER] }, value: { range: ["0", "1"] }, nonce: { is: "fresh" }, deadline: { is: "now", within: 60 } } }, /is a token permit/],
    [{ type: "Note(address voter,bytes data)", fields: { voter: { is: "signer" }, data: {} } }, /no bytes/],
    [{ type: "Note(address voter,string[][] rows)", fields: { voter: { is: "signer" }, rows: { items: [1, 2] } } }, /one level deep/],
    [{ type: "Note(address voter,string[2] rows)", fields: { voter: { is: "signer" }, rows: { items: [1, 2] } } }, /one level deep/],
    [{ fields: noVoter }, /has no rule for voter/],
    [{ fields: { ...FIELDS, extra: { is: "signer" } } }, /names "extra", which the message does not have/],
    [{ fields: { ...FIELDS, voter: {} } }, /an address is \{"is":"signer"\}/],
    [{ fields: { ...FIELDS, "choices[].weight": { range: ["0", "70000"] } } }, /within uint16/],
    [{ fields: { ...FIELDS, "choices[].weight": { range: ["900", "100"] } } }, /least first/],
    [{ fields: { ...FIELDS, "choices[].weight": { range: [100, 9900] } } }, /as decimal strings/],
    [{ fields: { ...FIELDS, voter: { is: "signer", distinct: true } } }, /distinct applies to a field inside a list/],
    [{ fields: { ...FIELDS, choices: { items: [0, 101] } } }, /the most items/],
    [{ fields: { ...FIELDS, "choices[].weight": { is: "now", within: 60 } } }, /"now" is for a uint of 32 bits or more outside a list/],
    [{ fields: { ...FIELDS, "choices[].item": { is: "fresh" } } }, /"fresh" is for a field outside a list/],
    [{ fields: { ...FIELDS, time: { is: "now", within: 7_200 } } }, /within, in seconds/],
    [{ payers: [] }, /payers lists 1 to 10/],
    [{ payers: [WALLET] }, /own wallet is not a payer/],
    [{ hosts: ["https://api.example.test"] }, /lists 1 to 5 host names/],
    [{ skill: { hash: `0x${"ab".repeat(32)}`, hosts: ["other.example.test"] } }, /skill.hosts shares no host with hosts/],
    [{ skill: { hash: "0x12", hosts: ["api.example.test"] } }, /skill: hash is the skill's hash/],
    [{ skill: { hash: `0x${"ab".repeat(32)}` } }, /skill has no hosts/],
    [{ skill: { hash: `0x${"ab".repeat(32)}`, hosts: [], extra: 1 } }, /has no field "extra"/],
    [{ perWeek: 0 }, /perWeek/],
  ];
  for (const [change, message] of refused) assert.throws(() => signings(signing(change)), message, JSON.stringify(change));
  assert.throws(() => signings(signing(), signing({ wallet: PAYER, payers: [WALLET] })), /names an agent twice/);
});

test("a pinned message may name the one skill whose calls reach its hosts in the payers' jobs", () => {
  const [pin] = signings(signing({ skill: { hash: `0x${"AB".repeat(32)}`, hosts: ["api.example.test", "data.example.test"] } }));
  assert.deepEqual(pin!.skill, { hash: `0x${"ab".repeat(32)}`, hosts: ["api.example.test", "data.example.test"] });
  assert.equal(signings(signing())[0]!.skill, undefined);
});

test("an invited wallet's single private job below the hire minimum is off until set, and goes with the minimum", () => {
  assert.equal(loadConfig({ ...DEV_PRICES }).invitedSingleJobs, false);
  const hires = { ...DEV_PRICES, SA_PRICE_JOB_MIN: "5", SA_PRICE_JOB_MAX: "1000", SA_HIRE_MIN: "100" };
  assert.equal(loadConfig({ ...hires, ...sealed({ SA_INVITED_SINGLE_JOBS: "1" }) }).invitedSingleJobs, true);
  assert.throws(() => loadConfig({ ...DEV_PRICES, ...sealed({ SA_INVITED_SINGLE_JOBS: "1" }) }), /goes with SA_HIRE_MIN/);
  assert.throws(() => loadConfig({ ...hires, ...sealed({ SA_INVITED_SINGLE_JOBS: "yes" }) }), /SA_INVITED_SINGLE_JOBS is 1/);
});

test("a pinned domain may not also be one sign_typed_data signs under", () => {
  const salt = `0x${"11".repeat(32)}`;
  const domains = JSON.stringify([{ name: "Example Ballot", version: "1", salt, types: { Mail: "Mail(address to,string body)" } }]);
  const pinned = JSON.stringify([signing({ domain: { name: "Example Ballot", version: "1", salt } })]);
  assert.throws(() => loadConfig({ ...DEV_PRICES, SA_SIGN_DOMAINS: domains, ...sealed({ SA_PINNED_SIGNING: pinned }) }), /its domain is listed in SA_SIGN_DOMAINS too/);
  assert.equal(loadConfig({ ...DEV_PRICES, SA_SIGN_DOMAINS: domains, ...sealed({ SA_PINNED_SIGNING: JSON.stringify([signing()]) }) }).pinnedSigning.length, 1);
});
