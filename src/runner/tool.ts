import { z } from "zod";
import { ToolError, type ToolSpec } from "../tools.ts";
import { roomOf, type ShellContext } from "../workroom/tool.ts";
import { WorkroomLost, WorkroomRefused } from "../workroom/protocol.ts";
import { browserActionSchema, browserResultSchema, LISTED_MAX, type BrowserResult } from "./browser.ts";

/** The longest one browser action may take, the page's own waits included. */
export const BROWSE_MS = 90_000;

/**
 * The actions the agent may send, as one object the model fills: every action but `finish`, which the desk sends
 * itself before it collects the evidence. A tool's input is an object at its top, so each action's own fields are
 * optional here, and the action as a whole is held to `browserActionSchema` before it goes.
 */
const input = z.object({
  action: z.enum(["open", "goto", "click", "fill", "select", "press", "scroll", "wait", "look", "back", "close"]).describe("What to do. open starts a session; close ends one"),
  session: z.string().describe("The session's name: 1 to 32 lowercase letters, digits and dashes, starting with a letter, such as desktop or phone-returning"),
  viewport: z.enum(["desktop", "phone"]).optional().describe("open: desktop 1440x900, or phone 390x844 at 3x with touch"),
  visit: z.enum(["first", "returning"]).optional().describe("open: first, with empty storage (the default), or returning, with what the last closed session of that viewport left"),
  wallet: z.boolean().optional().describe("open: inject the test wallet into the page"),
  url: z.string().optional().describe("open, goto: an https address on one of the client's sites"),
  target: z
    .object({ role: z.string().optional(), name: z.string().optional(), label: z.string().optional(), text: z.string().optional(), selector: z.string().optional() })
    .optional()
    .describe("click, fill, select: the element, by role (with its accessible name), by label, by text or by CSS selector; give one way"),
  text: z.string().optional().describe("fill: the text to type; wait: the text to wait for"),
  secret: z.string().optional().describe("fill: the name of the client's test secret to type, never its value"),
  option: z.string().optional().describe("select: the option to choose"),
  key: z.string().optional().describe("press: a key, such as Enter or Tab"),
  to: z.union([z.enum(["top", "bottom"]), z.number().int().min(0)]).optional().describe("scroll: top, bottom, or a y position in pixels"),
  seconds: z.number().int().optional().describe("wait: seconds to wait, 1 to 30"),
});

/** The action as the browser service takes it, or why it is not one. */
function actionOf(raw: Record<string, unknown>): { action: Record<string, unknown> } | { problem: string } {
  const given = Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined));
  if (given.target && typeof given.target === "object") given.target = Object.fromEntries(Object.entries(given.target).filter(([, value]) => value !== undefined));
  const parsed = browserActionSchema.safeParse(given);
  if (parsed.success) return { action: parsed.data };
  return { problem: parsed.error.issues.map((i) => `${i.path.join(".") || raw.action}: ${i.message}`).join("; ").slice(0, 500) };
}

/**
 * What the agent reads of a step: where the page is, what it shows and what went wrong, without the hashes the record
 * keeps. A result that is not a browser result is shown as it is.
 */
export function browserView(output: unknown): unknown {
  const parsed = browserResultSchema.safeParse(output);
  if (!parsed.success) return output;
  const r = parsed.data;
  return {
    step: r.step,
    session: r.session,
    url: r.url,
    title: r.title,
    status: r.status,
    ...(r.error ? { error: r.error } : {}),
    checks: r.checks,
    ...(r.console.length ? { console: r.console } : {}),
    ...(r.failed.length ? { failed: r.failed } : {}),
    ...(r.blocked.length ? { blocked: r.blocked } : {}),
    ...(r.wallet.length ? { wallet: r.wallet } : {}),
    ...(r.address ? { address: r.address } : {}),
    ...(r.screenshot ? { screenshot: r.screenshot.name } : {}),
    snapshot: r.snapshot,
  };
}

export interface BrowserContext extends ShellContext {
  /** Browser steps this run has taken, its current call included, across restarts. */
  steps: () => number;
  maxSteps: number;
}

/**
 * The browser of a runner hire's workroom: one action a call, run by the browser service on the test machine. It seals
 * the run and opens the workroom on first use, as the shell does. A result the service gives out of its format loses
 * the workroom: the desk never guesses what a page showed.
 */
export function browserTool(ctx: BrowserContext): ToolSpec {
  const now = ctx.now ?? (() => Math.floor(Date.now() / 1000));
  const { workroom, lost } = roomOf(ctx);
  const sites = ctx.machine?.sites ?? [];
  return {
    name: "browser",
    description: `Drive a Chromium browser on the test machine, one action a call. Open a session with open (desktop 1440x900, or phone 390x844 with touch; first visit with empty storage, or returning with what the last closed session of that size left; wallet: true injects a test wallet that signs sign-in messages and refuses every transaction), then goto, click, fill, select, press, scroll, wait, look, back and close. Pages open only on the client's sites: ${sites.join(", ")}. Target an element by role and name, label, text or CSS selector. Fill a password field only with a secret, by name. Every step saves a full-page screenshot for the client and answers with the page's URL, title, HTTP status, an accessibility snapshot, new console errors, failed and blocked requests, wallet requests, and checks for horizontal overflow, broken images, small tap targets on a phone and a captcha. At most ${ctx.maxSteps} steps a run, and ${LISTED_MAX} of each list a step. Using it closes every tool that reaches outside the desk for the rest of the run, as the shell does.`,
    input,
    view: browserView,
    run: async (raw) => {
      const asked = actionOf(raw as Record<string, unknown>);
      if ("problem" in asked) throw new ToolError("bad_action", `That is not a browser action: ${asked.problem}. Nothing was sent.`);
      if (!ctx.state.sealed()) ctx.state.seal();
      if (ctx.steps() > ctx.maxSteps) throw new ToolError("steps_used", `The ${ctx.maxSteps} browser steps of this run are used. Deliver with what you have.`);
      const left = ctx.until() - now();
      if (left <= 0) throw new ToolError("workroom_ended", "The workroom's time is over. Deliver what you have.");
      const room = await workroom();
      let result: Record<string, unknown>;
      try {
        result = await room.browse(asked.action, Math.min(BROWSE_MS, left * 1000));
      } catch (error) {
        if (error instanceof WorkroomRefused) throw new ToolError("workroom_busy", "The workroom refused the browser action for now. Try again.");
        if (!(error instanceof WorkroomLost)) throw error;
        return lost(room);
      }
      const parsed = browserResultSchema.safeParse(result);
      if (!parsed.success) return lost(room);
      return parsed.data satisfies BrowserResult;
    },
  } as ToolSpec;
}
