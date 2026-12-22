import assert from "node:assert/strict";
import { test } from "node:test";
import { grokCommand } from "../src/grok/command.ts";

const internal = ["app.localhost", "printer.local", "db.internal", "wiki.intranet", "nas.lan", "erp.corp", "site.test", "shop.example", "x.invalid", "abc.onion", "router.home.arpa"];
const commands = (site: string) => [`/grok prove ${site}`, `/grok bot visit ${site}`, `/grok build game ${site}`, `/grok build visit ${site} qa-mac`];

test("Grok never proves, visits or builds against a private or reserved host", () => {
  for (const site of internal) {
    for (const text of commands(site)) assert.equal(grokCommand(text), null, text);
  }
});

test("a public host whose labels only look internal is still taken", () => {
  for (const site of ["play.example.com", "shop.local.com", "internal.dev", "test.app"]) {
    assert.deepEqual(commands(site).map(grokCommand), [
      { type: "prove", site },
      { type: "bot", site, flow: "visit" },
      { type: "build", site, flow: "game" },
      { type: "build", site, flow: "visit", environment: "qa-mac" },
    ]);
  }
});
