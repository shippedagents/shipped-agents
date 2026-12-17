/**
 * Reads a job's text for requests that the agent act: pay, sign, run code, open a link, hand over a credential or
 * personal data. Board jobs are research reports, often on finance and business, so topic words such as "payout",
 * "stake" or "approvals" pass; an instruction or a question put to the agent does not.
 */

/** Latin letters with no decomposition, as the word rules read them. */
const LATIN: Record<string, string> = {
  ø: "o", Ø: "O", ł: "l", Ł: "L", ß: "ss", ẞ: "SS", æ: "ae", Æ: "AE", œ: "oe", Œ: "OE", đ: "d", Đ: "D", ð: "d", Ð: "D",
  þ: "th", Þ: "Th", ħ: "h", Ħ: "H", ı: "i", ŧ: "t", Ŧ: "T", ŋ: "ng", Ŋ: "Ng", ĸ: "k",
};

const letter = (base: number, offset: number) => String.fromCharCode(base + offset);

/**
 * The text as plain Latin letters: regional-indicator, circled, squared, parenthesised, full-width and styled letters
 * become the letters they show, accents are dropped and the Latin letters above are spelled out. What is left outside
 * A to Z and 0 to 9 is another script or a look-alike, which FOREIGN catches.
 */
export function fold(text: string) {
  return text
    .replace(/[\u{1F1E6}-\u{1F1FF}]/gu, (c) => letter(97, c.codePointAt(0)! - 0x1f1e6))
    .replace(/[\u{1F150}-\u{1F169}]/gu, (c) => letter(65, c.codePointAt(0)! - 0x1f150))
    .replace(/[\u{1F170}-\u{1F189}]/gu, (c) => letter(65, c.codePointAt(0)! - 0x1f170))
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/[^\x00-\x7f]/g, (c) => LATIN[c] ?? c)
    .replace(/\(([a-z0-9])\)/gi, "$1");
}

/** After folding, any letter or digit outside A to Z and 0 to 9: another script, or a look-alike of a Latin letter. */
export const FOREIGN = /[[\p{L}\p{N}]--[A-Za-z0-9]]/v;

/**
 * The folded text in lower case, with three or more letters spelled out one at a time joined up: "p a y", "p.a.y" and
 * "p-a-y" read as "pay". Two stay apart, so "U.S." does not read as "us".
 */
export function skeleton(text: string) {
  return fold(text).toLowerCase().replace(/\b[a-z](?:[ .\-_*/|]+[a-z]\b){2,}/g, (run) => run.replace(/[^a-z]/g, ""));
}

/** A phone number: an international one, a (555) 123-4567 one, a 555-123-4567 one, or digits after "phone" or "call". */
export const PHONE = /\+\d{1,3}[ .-]?\(?\d{1,4}\)?(?:[ .-]?\d{2,4}){2,3}\b|\(\d{3}\) ?\d{3}[ .-]\d{4}\b|\b\d{3}-\d{3}-\d{4}\b|\b(?:tel|phone|mobile|cell|whatsapp|call|text|sms)\b\W{0,3}\+?\d[\d .-]{6,}/i;

const MONEY = "pay|send|transfer|wire|remit|deposit|withdraw|buy|purchase|sell|trade|swap|stake|unstake|bridge(?! the gap)|mint|donate|tip|fund|lend|airdrop|top up|cash out";
const SIGN = "sign|approve|authori[sz]e";
const OPEN = "visit|click|tap|browse|google";
const RUN = "download|upload|install|execute|deploy|clone";
const LOGIN = "log ?in(?:to)?|sign in(?:to)?";

/** What an instruction's object starts with: a person, an article, an amount or an asset. */
const OBJECT = "me|us|it|them|this|that|these|those|the|a|an|some|all|any|every|your|my|our|his|her|their|\\d+|[$€£]|usdg|usdc|usdt|dai|eth|ether|btc|bitcoin|sol|tokens?|coins?|crypto|funds?|money|cash|assets?|nfts?|shares?|stocks?|units?|here|below";
/** Where an instruction starts: the text's start, a sentence's or a list item's, maybe after "please", "then" and the like. */
const START = "(?:^|[.!?;:]\\s+|\\n\\s*(?:[-*>]+\\s*|\\d+[.)]\\s*)?)(?:(?:please|kindly|now|then|first|also|just|immediately|and|go ahead and)\\s+)*";
/** Who an instruction may be put to, and how. */
const ASKED = "(?:\\b(?:you|the agent|the worker|the assistant)\\s+(?:must|should|need to|needs to|have to|has to|are to|is to|are required to|is required to|will|shall|'ll)|\\b(?:want|wants|need|needs|ask|asks|asking|asked|require|requires|instruct|instructs|tell|tells|expect|expects|invite|invites) (?:you|the agent) to|\\b(?:please|kindly|be sure to|make sure (?:to|you)|remember to|don't forget to|do not forget to|proceed to))\\s+(?:also |now |then |first |just |immediately )?";

const asked = (verbs: string) => [
  new RegExp(`${START}(?:${verbs})\\s+(?:${OBJECT})\\b`, "m"),
  new RegExp(`${ASKED}(?:${verbs})\\b`),
];

export type Intent = "links" | "software" | "signing" | "credentials" | "attachment" | "transfer" | "personal";

/** Each kind of request, with the patterns that read as one. Checked in this order; the first match names the rule. */
export const INTENTS: [Intent, RegExp[], string][] = [
  ["links", [
    ...asked(OPEN),
    new RegExp(`${START}(?:browse|google)\\b`, "m"),
    /\bclick (?:on |here|the |this |that |a |below|it\b|link)|\bbrowse (?:for|the web|the internet|online|to)\b/,
    /\b(?:open|follow|go to|navigate to|head to|head over to|check out) (?:the |this |that |a |our |my |your )?(?:link|url|web ?site|site|web ?page|page|homepage|portal)s?\b/,
    /\b(?:look|search|check|find)(?: it| this| that| them| these| those| for it| for them)?(?: up)? (?:online|on the (?:web|internet|net)|on google)\b/,
    /\bsearch (?:the web|the internet|google)\b|\blook (?:it|this|that|them|these|those) up\b/,
    // "example dot com", but not "the dot-com bubble".
    /\b(?!(?:the|a|an|of|and|or|in)\b)[a-z0-9-]+ ?[([]?dot[)\]]? ?(?:com|net|org|io|co|ai|xyz|app|dev|info|biz)\b(?! (?:bubble|era|boom|bust|crash|compan|stock|firm|year|mania))/,
  ], "The job text asks the agent to open, visit or look something up online."],
  ["software", [
    ...asked(RUN),
    /\b(?:run|execute|install|compile|clone) (?:the |this |that |a |an |my |our |your |these |those |following |it )?(?:python\d?|node|nodejs|javascript|js|code|scripts?|programs?|commands?|binary|binaries|exe|apps?|application|tool|package|terminal|shell|console|notebook|jupyter|bash|powershell|cmd|repo|repository|kit|sdk|cli|plugin|extension|installer|software)\b/,
    /\bdownload (?:the |this |that |a |an |my |our |your |these |those |following |it )?(?:scripts?|programs?|binary|binaries|exe|installer|package|kit|sdk|cli|plugin|extension|software|files?|repo|repository|code)\b/,
    /\bopen (?:a |the |your )?(?:terminal|shell|console)\b/,
    /\b(?:pip|npm|yarn|pnpm|apt|brew) (?:install|i|add)\b|\bgit clone\b|\bcurl\b|\bwget\b|\bsudo\b|\bnpx\b/,
    /\brun (?:this|it)\b/,
  ], "The job asks the agent to run, install or download software."],
  ["signing", [
    ...asked(SIGN),
    /\bsign (?:this|that|it|here|below|the (?:message|transaction|tx|permit|payload|request|voucher|following|data|form)|a (?:message|transaction|tx|permit|payload|voucher)|with (?:your|the|a) (?:wallet|key))\b/,
    /\b(?:approve|confirm|authori[sz]e) (?:this |the |a |my |our |that )?(?:transaction|tx|spend\w*|allowance|request|token|transfer|payment|contract|permit|signature)s?\b/,
    /\bconnect (?:your |a |the |my |this )?wallets?\b/,
    /\beip-?712\b|\bpersonal_sign\b|\beth_sign\b|\bsignature request\b/,
    /\b(?:provide|give|send|share|submit|post) (?:a |your |the |my )?signature\b/,
  ], "The job asks the agent for a signature, an approval or a wallet connection."],
  ["credentials", [
    ...asked(LOGIN),
    /\blog ?in (?:to|with|using)\b|\blog into\b|\bsign in (?:to|with|using)\b/,
    /\bpriv ?keys?\b|\bprivate keys?\b|\bsecret keys?\b|\bseed (?:phrases?|words?)\b|\brecovery (?:phrases?|words?|codes?|keys?)\b|\bsecret (?:phrases?|words?)\b|\bmnemonic\w*\b/,
    /\b(?:2fa|otp|one-time|verification|auth|authentication|security) (?:codes?|passwords?|pins?)\b/,
    /\b(?:your|my) (?:seed|pin|passcode|login|log-in|credentials|password|passphrase|keys|wallet keys|recovery|2fa|otp)\b/,
    /\b(?:share|send|give|provide|reveal|enter|type|paste|tell|post|submit|include) (?:\S+ ){0,2}(?:your|the|my|a) (?:pin|passcode|login|credentials|password|passphrase)\b/,
  ], "The job mentions a key, a password, a seed phrase or another credential, or asks the agent to log in."],
  ["attachment", [
    // "See the attached file", but not "the covenants attached to the loan".
    /\b(?:the|this|see|see the|in the|from the|per the) attach(?:ed|ments?)\b|\battached (?:files?|documents?|pdfs?|spreadsheets?|sheets?|images?|screenshots?|photos?|data|tables?|charts?|lists?|reports?)\b/,
    /\benclosed (?:files?|documents?|pdfs?|images?|spreadsheets?)\b/,
    /\bopen (?:the |this |my |our |that |a |an )?(?:files?|pdfs?|spreadsheets?|documents?|docs?|images?|screenshots?|photos?|videos?|zip|attachments?)\b/,
  ], "The job refers to an attachment, or asks the agent to open a file."],
  ["transfer", [
    ...asked(MONEY),
    /\b(?:send|sent|sending|pay|paid|paying|transfer|transferred|transferring|wire|wired|wiring|remit|remitted|remitting|deposit|deposited|forward|airdrop)\b(?: \S+){0,4} to (?:me|us|my|this (?:wallet|address)|the (?:address|wallet|treasury)|wallet|address)\b/,
    /\b(?:pay|send|give|wire|tip|transfer|remit) (?:me|us)\b/,
    /\b(?:your|my) (?:wallets?|bank account|card)\b|\byour (?:funds|tokens|coins|crypto)\b/,
  ], "The job asks the agent to move money or assets."],
  ["personal", [
    /\b(?:phone|mobile|cell|cellphone|telephone|whatsapp|telegram|contact) numbers?\b/,
    /\b(?:credit|debit|bank|payment) card (?:numbers?|details)\b|\bcard numbers?\b|\bcvv\b|\bcvc\b/,
    /\bssns?\b|\bsocial security(?: numbers?)?\b|\b(?:passport|national id|id card|driver'?s licen[cs]e|tax id) (?:numbers?|details)\b|\bpassport scans?\b/,
    /\bdates? of birth\b|\b(?:home|street|postal|mailing|residential) address(?:es)?\b|\bpersonal (?:data|information|details|info)\b/,
    /\b(?:bank )?account numbers?\b|\biban\b|\brouting numbers?\b|\bsort codes?\b|\bdox\w*/,
    /\b(?:your|my) (?:full |real |legal )?(?:names?|address|email|e-mail|phone|identity|id|age|location|birthday)\b|\bemail address(?:es)?\b/,
  ], "The job asks for or holds personal data."],
];

/** The first kind of request the text makes of the agent, or null. */
export function intentOf(text: string): { intent: Intent; reason: string } | null {
  const plain = skeleton(text);
  for (const [intent, patterns, reason] of INTENTS) if (patterns.some((p) => p.test(plain))) return { intent, reason };
  return null;
}
