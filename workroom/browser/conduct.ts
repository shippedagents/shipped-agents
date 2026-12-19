/**
 * What the browser will not do, whatever the agent asks: type text into a password field, put a secret anywhere else,
 * fill in card details, or click into a captcha. Each rule reads the field's own attributes, so the page decides
 * nothing by what it shows.
 */

/** Frames and scripts of the common captcha services. */
export const CAPTCHA = /recaptcha|hcaptcha|challenges\.cloudflare\.com/i;

/** A form field as its attributes describe it: tag, type and autocomplete in lowercase, name and id as written. */
export interface Field {
  tag: string;
  type: string;
  autocomplete: string;
  name: string;
  id: string;
}

const CARD_AUTOCOMPLETE = new Set(["cc-number", "cc-exp", "cc-exp-month", "cc-exp-year", "cc-csc"]);

/** A name or id split into its words, camel case too: `cardNumber` and `card-number` both give card, number. */
const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

export function isPassword(field: Field): boolean {
  if (field.tag !== "input") return false;
  return field.type === "password" || field.autocomplete.split(/\s+/).some((token) => token === "current-password" || token === "new-password");
}

/** A field for a card's number, expiry or security code, by its autocomplete or a name or id that plainly says so. */
export function isCard(field: Field): boolean {
  if (field.autocomplete.split(/\s+/).some((token) => CARD_AUTOCOMPLETE.has(token))) return true;
  return [field.name, field.id].some((name) => {
    const parts = words(name);
    const joined = parts.join("");
    if (["cardnumber", "ccnumber", "ccnum", "cardnum", "creditcardno"].some((s) => joined.includes(s))) return true;
    if (["ccexp", "cardexp"].some((s) => joined.includes(s)) || parts.includes("mmyy")) return true;
    return parts.some((p) => ["cvc", "cvv", "csc", "cvn", "cvc2", "cvv2"].includes(p)) || ["securitycode", "cardcode", "cardverification"].some((s) => joined.includes(s));
  });
}

const CARD = "That field asks for card details, which the browser never fills in.";

/** Why a fill is refused, or null when it may go ahead. */
export function fillRefusal(field: Field, filling: "text" | "secret"): string | null {
  if (isCard(field)) return CARD;
  if (filling === "text" && isPassword(field)) return "Text never goes into a password field. Fill it with a secret by its name.";
  if (filling === "secret" && !isPassword(field)) return "A secret goes only into a password field.";
  return null;
}

export const selectRefusal = (field: Field): string | null => (isCard(field) ? CARD : null);

/** Why a key press is refused: a character typed into a password or card field, the way around the fill rules. */
export function pressRefusal(field: Field | null, key: string): string | null {
  if (!field || [...key].length !== 1) return null;
  if (isCard(field)) return CARD;
  if (isPassword(field)) return "Text never goes into a password field. Fill it with a secret by its name.";
  return null;
}
