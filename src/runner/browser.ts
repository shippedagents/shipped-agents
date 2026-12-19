import { z } from "zod";
import { SECRET_NAME } from "./wire.ts";

/**
 * A runner workroom's browser actions and their results, as the desk's browser tool sends them and the browser service
 * in the VM (workroom/browser/) takes them. One session is one browser context the agent names; its first action is
 * `open`. Every action ends with a full-page screenshot, kept as evidence, and a result the agent reads.
 */

export const VIEWPORTS = {
  desktop: { width: 1440, height: 900, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
  phone: { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true },
} as const;

/** The most screenshots one workroom keeps, the most one may weigh, and the most a session's video may. */
export const SCREENSHOTS_MAX = 400;
export const SCREENSHOT_BYTES_MAX = 4 << 20;
export const VIDEO_BYTES_MAX = 64 << 20;
/** All of a workroom's evidence, as its archive: the same bound as the delivered files. */
export const EVIDENCE_BYTES_MAX = 256 << 20;
/** How much of a page's accessibility snapshot one result carries. */
export const SNAPSHOT_CHARS = 24_000;
/** The most console lines, and failed or blocked requests, one result lists: the newest since the last step. */
export const LISTED_MAX = 20;
/** Sessions open at once in one workroom. */
export const SESSIONS_MAX = 4;

const session = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/, "A session's name is 1 to 32 lowercase letters, digits and dashes, starting with a letter.");
const url = z.string().url().max(2_000);

export const targetSchema = z.union([
  z.strictObject({ role: z.string().min(1).max(40), name: z.string().max(200).optional() }),
  z.strictObject({ label: z.string().min(1).max(200) }),
  z.strictObject({ text: z.string().min(1).max(200) }),
  z.strictObject({ selector: z.string().min(1).max(500) }),
]);
export type Target = z.infer<typeof targetSchema>;

export const browserActionSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("open"),
    session,
    viewport: z.enum(["desktop", "phone"]),
    visit: z.enum(["first", "returning"]).default("first"),
    wallet: z.boolean().default(false),
    url,
  }),
  z.strictObject({ action: z.literal("goto"), session, url }),
  z.strictObject({ action: z.literal("click"), session, target: targetSchema }),
  z
    .strictObject({ action: z.literal("fill"), session, target: targetSchema, text: z.string().max(2_000).optional(), secret: z.string().regex(SECRET_NAME).optional() })
    .refine((a) => (a.text === undefined) !== (a.secret === undefined), "Give text or secret, not both."),
  z.strictObject({ action: z.literal("select"), session, target: targetSchema, option: z.string().min(1).max(200) }),
  z.strictObject({ action: z.literal("press"), session, key: z.string().min(1).max(40) }),
  z.strictObject({ action: z.literal("scroll"), session, to: z.union([z.enum(["top", "bottom"]), z.number().int().min(0).max(1_000_000)]) }),
  z
    .strictObject({ action: z.literal("wait"), session, text: z.string().min(1).max(200).optional(), seconds: z.number().int().min(1).max(30).optional() })
    .refine((a) => a.text !== undefined || a.seconds !== undefined, "Give text to wait for, or seconds."),
  z.strictObject({ action: z.literal("look"), session }),
  z.strictObject({ action: z.literal("back"), session }),
  z.strictObject({ action: z.literal("close"), session }),
  /** The desk's alone, before it collects the evidence: closes every session and finishes their videos. */
  z.strictObject({ action: z.literal("finish") }),
]);
export type BrowserAction = z.infer<typeof browserActionSchema>;

const file = z.strictObject({ name: z.string().max(100), bytes: z.number().int().nonnegative(), sha256: z.string().regex(/^[0-9a-f]{64}$/) });

export const BROWSER_ERRORS = ["no_session", "session_open", "sessions_full", "not_found", "timeout", "blocked", "refused", "navigation", "steps_used", "browser_failed"] as const;

export const browserResultSchema = z.strictObject({
  step: z.number().int().nonnegative(),
  session: z.string().nullable(),
  url: z.string().max(2_000).nullable(),
  title: z.string().max(500).nullable(),
  /** The HTTP status of the last navigation in this step, when there was one. */
  status: z.number().int().nullable(),
  snapshot: z.string().max(SNAPSHOT_CHARS + 200),
  checks: z.strictObject({
    /** The page is wider than its viewport. */
    overflowX: z.boolean(),
    brokenImages: z.number().int().nonnegative(),
    /** Tap targets under 44 by 44 CSS pixels, on a phone session; null on desktop. */
    smallTargets: z.number().int().nonnegative().nullable(),
    captcha: z.boolean(),
  }),
  console: z.array(z.strictObject({ level: z.enum(["error", "warning"]), text: z.string().max(1_000) })).max(LISTED_MAX),
  failed: z.array(z.strictObject({ url: z.string().max(500), reason: z.string().max(200) })).max(LISTED_MAX),
  blocked: z.array(z.strictObject({ url: z.string().max(500), reason: z.string().max(200) })).max(LISTED_MAX),
  wallet: z.array(z.strictObject({ method: z.string().max(60), decision: z.enum(["signed", "refused", "answered"]), detail: z.string().max(500) })).max(LISTED_MAX),
  screenshot: file.nullable(),
  video: file.nullable(),
  /** The test wallet's address, on a session opened with one. */
  address: z.string().regex(/^0x[0-9a-fA-F]{40}$/).nullable(),
  error: z.strictObject({ code: z.enum(BROWSER_ERRORS), message: z.string().max(500) }).nullable(),
});
export type BrowserResult = z.infer<typeof browserResultSchema>;

/** What the browser service writes as /evidence/manifest.json, and the desk reads back out of the evidence archive. */
export const manifestSchema = z.strictObject({
  wallet: z.string().regex(/^0x[0-9a-fA-F]{40}$/).nullable(),
  files: z.array(file.extend({ kind: z.enum(["screenshot", "video", "log"]), session: z.string().nullable(), step: z.number().int().nonnegative().nullable() })).max(SCREENSHOTS_MAX + 20),
  /** Files left out at a limit, by kind. */
  dropped: z.strictObject({ screenshots: z.number().int().nonnegative(), videos: z.number().int().nonnegative() }),
});
export type Manifest = z.infer<typeof manifestSchema>;
