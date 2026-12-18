type Page = import("playwright-core").Page;

export const PHONES = [
  { width: 390, height: 844 },
  { width: 360, height: 800 },
];

/**
 * What a phone screen gets wrong on the page as it stands: the page or anything in it wider than the screen, and
 * controls a finger cannot hit. A link inside running text is exempt, as WCAG's target size rule exempts it; a radio
 * or a checkbox counts by the label around it.
 */
const MEASURE = `(() => {
  const width = document.documentElement.clientWidth;
  const out = [];
  if (document.documentElement.scrollWidth > width) out.push("the page scrolls sideways: " + document.documentElement.scrollWidth + " px for " + width);
  const name = (el) => (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || el.name || el.id || el.tagName).trim().replace(/\\s+/g, " ").slice(0, 48);
  const targets = "button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=tab], [tabindex]:not([tabindex='-1'])";
  for (const el of document.querySelectorAll(targets)) {
    if (el.closest("[aria-hidden=true], .visually-hidden:not(:focus-within)") && !(el.type === "radio" || el.type === "checkbox")) continue;
    const own = el.getBoundingClientRect();
    if (!own.width && !own.height) continue;
    if (getComputedStyle(el).visibility === "hidden") continue;
    if (el.tagName === "A" && getComputedStyle(el).display === "inline" && el.closest("p, li, dd, td, figcaption")) continue;
    const label = (el.type === "radio" || el.type === "checkbox") ? el.closest("label") : null;
    let box = label ? label.getBoundingClientRect() : own;
    // A target widened past its border by an absolutely placed ::after counts at the size it takes taps.
    const after = getComputedStyle(el, "::after");
    if (!label && after.content !== "none" && after.position === "absolute") {
      const edge = (v) => (v === "auto" ? 0 : parseFloat(v) || 0);
      const top = own.top + edge(after.top), bottom = own.bottom - edge(after.bottom), left = own.left + edge(after.left), right = own.right - edge(after.right);
      box = { top, bottom, left, right, width: right - left, height: bottom - top };
    }
    // Placed wholly off the screen until it has focus, as a skip link is.
    if (box.left >= width || box.right <= 0) continue;
    if (box.right > width + 0.5 || box.left < -0.5) out.push(el.tagName.toLowerCase() + " \\"" + name(label || el) + "\\" runs off the screen");
    if (box.width < 43.5 || box.height < 43.5) out.push(el.tagName.toLowerCase() + " \\"" + name(label || el) + "\\" is " + Math.round(box.width) + " by " + Math.round(box.height) + " px");
  }
  return out;
})()`;

export const measure = async (page: Page, where: string) => ((await page.evaluate(MEASURE)) as string[]).map((p) => `${where}: ${p}`);
