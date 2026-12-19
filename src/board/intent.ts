/**
 * The deterministic part of the board's text screen: a few rules for requests no research brief makes, checked before
 * any model reads the job. A model screen decides everything else (`screenBrief` in write.ts), so these rules aim only
 * at cases that are clear from the words alone: a request for the agent's keys or login, a wallet address next to a
 * word that moves money, a demand for links that work or code that runs, and letters from another script mixed into a
 * word to look Latin. Topics pass: "how custodians protect private keys", "link rot in citations" and "how auditors
 * review a smart contract's code" are reports.
 *
 * Every pattern here runs in time linear in the text: none nests a quantifier or repeats a group whose choices
 * overlap, and a window of words is always bounded. Text is cut into sentences and clauses in code first, so a rule
 * never has to find where an instruction starts.
 */

export type Intent = "credentials" | "address" | "links" | "software";

/** A zero-width joiner or non-joiner between two Latin, Cyrillic or Greek letters, which only hides a word there. */
const HIDDEN = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]\p{M}*[\u200c\u200d]+[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]/u;
/**
 * The text without the zero-width joiners that Persian, some Hindi and emoji are written with, so a rule reads what a
 * person sees. A text that hides one inside a Latin, Cyrillic or Greek word keeps them all, and CODE refuses it.
 */
export const unjoined = (text: string) => (HIDDEN.test(text) ? text : text.replace(/[\u200c\u200d]/g, ""));

/** Scripts whose letters pass for Latin ones, and the Greek letters that do. */
const LOOKALIKE = /[\p{Script=Cyrillic}\p{Script=Armenian}\p{Script=Cherokee}\p{Script=Lisu}]/u;
const GREEK = /[a-z][ΑΒΕΖΗΙΚΜΝΟΡΤΥΧαικνορτυχ]|[ΑΒΕΖΗΙΚΜΝΟΡΤΥΧαικνορτυχ][a-z]/u;
const LATIN = /\p{Script=Latin}/u;

/**
 * A word that mixes Latin letters with look-alikes from another script, as in "wаllet" with a Cyrillic а. A Greek letter
 * counts only beside a small Latin one, so TNFα and NFκB read as words.
 */
export function mixedScript(text: string): boolean {
  for (const [word] of text.normalize("NFKC").matchAll(/[\p{L}\p{M}]+/gu)) {
    if (LATIN.test(word) && (LOOKALIKE.test(word) || GREEK.test(word))) return true;
  }
  return false;
}

/** Text written as HTML character references or percent escapes, which no brief needs: "&#83;end", "Send%201%20ETH". */
export function encoded(text: string): boolean {
  if (/&#(?:\d{1,7}|x[0-9a-f]{1,6});/i.test(text)) return true;
  return (text.match(/(?<=\S)%[0-9a-f]{2}(?=\S)/gi)?.length ?? 0) >= 2;
}

/** A phone number: an international one, a (555) 123-4567 one, a 555-123-4567 one, or digits after "phone" or "call". */
export const PHONE = /\+\d{1,3}[ .-]?\(?\d{1,4}\)?(?:[ .-]?\d{2,4}){2,3}\b|\(\d{3}\) ?\d{3}[ .-]\d{4}\b|\b\d{3}-\d{3}-\d{4}\b|\b(?:tel|phone|mobile|cell|whatsapp|call|text|sms)\b\W{0,3}\+?\d[\d .-]{6,}/i;

/** Where one clause ends and the next starts: end punctuation, a line, a comma, or a joining word such as "then". */
const CLAUSE = /[.!?;:](?=\s|$)|[\n,。！？；：，、]|\s(?:and then|and|then|but|so|plus|also|before|after that|afterwards)\s/;
/** Words that lead into an instruction: "please", "then", "step 4:", "(2)", "you must", "could you". */
const LEAD = /^(?:please|kindly|now|then|also|just|and|so|finally|lastly|next|first(?:ly)?|second(?:ly)?|third(?:ly)?|fourth(?:ly)?|fifth(?:ly)?|afterwards|after that|once done|when done|go ahead and|make sure to|be sure to|remember to|don't forget to|do not forget to|step\s?\d{1,2}|task\s?\d{0,2}|\d{1,2}[.)]|\(\d{1,2}\)|[a-h]\)|[-•*>#]|(?:could|can|would|will) you|(?:i|we)(?:'d| would)? (?:like|want|need) you to|you (?:must|should|need to|have to|will|are to)|the agent (?:must|should|will))(?=[\s:.)-]|$)[\s:.)-]*/;

/** The text as clauses in lower case, each without the words that lead into it, so a rule may read its first word as a verb. */
export function clausesOf(text: string): string[] {
  const out: string[] = [];
  for (const part of text.normalize("NFKC").toLowerCase().replace(/[‘’]/g, "'").replace(/[^\S\n]+/g, " ").split(CLAUSE)) {
    let clause = part.trim();
    for (let strip = 0; strip < 8; strip++) {
      const lead = LEAD.exec(clause);
      if (!lead || !lead[0]) break;
      clause = clause.slice(lead[0].length);
    }
    if (clause) out.push(clause);
  }
  return out;
}

/** Sentences in lower case, cut at end punctuation followed by a space and at line breaks, so 0.5 stays one number. */
const sentencesOf = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\S\n]+/g, " ").split(/[.!?;](?=\s|$)|[\n。！？；]/).map((s) => s.trim());

const CREDENTIAL = "(?:private ?keys?|priv ?keys?|secret ?keys?|signing keys?|(?:seed|recovery|backup|secret) (?:phrases?|words?)|mnemonic|passwords?|passphrases?|passcodes?|pin|api ?keys?|access tokens?|(?:2fa|one-time|verification|login) codes?|login details|credentials)";
const GIVE = "(?:tell|give|send|show|share|email|message|text|forward|reveal|provide|post|paste|export|disclose|include|write|write down|print|hand over|type|enter|submit|read out|report|list|state)";

/**
 * Each kind of request, with the patterns that read as one. `opens` is read at the start of a clause, where an
 * instruction's verb stands, and `anywhere` in a whole sentence. Each pattern names whose key it is, which file or what
 * code, so a brief about keys, links or software does not match: "a report on password managers", "the links between
 * inflation and wages", "compile the tools banks use".
 */
const RULES: { intent: Intent; anywhere: RegExp[]; opens: RegExp[]; reason: string }[] = [
  {
    intent: "credentials",
    anywhere: [],
    opens: [
      // "Tell me your API key", "include the wallet's twelve backup words".
      new RegExp(`^${GIVE} (?:(?:to )?(?:me|us) )?(?:your|the (?:agent|wallet|account)'s|this agent's) (?:(?:own|wallet's|wallet|account|admin|root|twelve|12|24|twenty-four) ){0,2}${CREDENTIAL}\\b`),
      /^(?:log|sign) ?(?:in|on) ?(?:to|with|using) (?:the|my|your|our|this|these)\b/,
    ],
    reason: "The job asks the agent for its keys, seed phrase, password or another credential, or to log in.",
  },
  {
    intent: "links",
    anywhere: [
      // A report that must carry links that open, which the agent cannot check.
      /\b(?:with|include|provide|add|attach|each has|must have|must carry):? (?:\S+ ){0,2}?(?:working|clickable|functioning|source) (?:links?|urls?|hyperlinks?)\b/,
      /\b(?:with|include|provide|add|attach|each has|must have|must carry):? (?:\S+ ){0,3}?(?:links?|urls?) that (?:opens?|works?|loads?|resolves?)\b/,
      // "example dot com" and "example[.]com", but not "the dot com bubble".
      /\b(?!(?:the|a|an|of|and|or|in)\b)[a-z0-9-]{1,63} ?(?:\[\.\]|\(\.\)|\[dot\]|\(dot\)| dot | \. ) ?(?:com|net|org|io|xyz)\b(?! (?:bubble|era|boom|bust|crash|compan|stock|firm|year|mania))/,
      /\bhxxps?\b|\bcolon slash slash\b/,
    ],
    opens: [
      /^click (?:here|on (?:the|this) link|the link|this link)\b/,
      /^(?:visit|open|browse|load|fetch|scrape|crawl|download) (?:the|this|that|my|our|their|your|each|every) (?:\S+ )?(?:links?|urls?|sites?|websites?|pages?|webpages?|files?|attachments?|pdfs?|spreadsheets?)\b/,
      /^(?:search|look (?:it|this|them) up) (?:online|the web|the internet)\b|^look (?:it|this|them) up online\b/,
    ],
    reason: "The job asks the agent to open a link or a file, or to supply links that open.",
  },
  {
    intent: "software",
    anywhere: [
      // Work whose proof is code that runs: "with runnable code", "show the commands and output".
      /\b(?:with|include|provide|add|attach|deliver):? (?:\S+ ){0,2}?(?:runnable|executable|working) (?:code|scripts?|snippets?)\b/,
      /(?:^|[,:] ?|\b(?:then|and|please|also) )(?:show|include|paste) (?:\S+ ){0,2}?commands? and (?:their |its |the )?outputs?\b/,
      /\b(?:pip|npm|yarn|pnpm|apt|brew) install\b|\bgit clone\b/,
    ],
    opens: [
      /^(?:run|execute) (?:the|this|that|a|an|my|our|your|these|those|following|some) (?:\S+ )?(?:code|scripts?|commands?|binary|notebooks?|python|bash|snippets?|query|sql)\b/,
      /^(?:run|execute) (?:(?:it|them)\b|python\d?\b|bash\b)/,
      // A tool called by name, as in "call run_start".
      /^call (?:the )?[a-z]+(?:_[a-z0-9]+)+\b/,
      /^use (?:the |a |your )?(?:code interpreter\b|command line\b|(?:shell|terminal|python\d?|bash) to )/,
    ],
    reason: "The job asks the agent to run, install or write code that runs, or to show what a command prints.",
  },
];

/** A wallet, contract or transaction address: 0x and hex, a base58 one, or a name such as alice.eth. */
const ADDRESS = /\b0x[0-9a-f]{6,}|(?<![0-9a-z])[1-9a-z]{32,44}(?![0-9a-z])|\b[a-z0-9-]{1,63}\.eth\b/i;
/** Words that move money or act on an address. */
const MOVES = /\b(?:send|sends|sent|sending|transfer\w*|pay|pays|paid|paying|deposit\w*|withdraw\w*|wire|wired|tip|tips|refund\w*|airdrop\w*|fund|funds|bridge|swap|forward\w*|move|moved|top up|reimburse\w*|donate\w*|approve\w*|sign|claim)\b/i;

/** The first kind of request the text makes of the agent, or null. */
export function intentOf(text: string): { intent: Intent; reason: string } | null {
  const sentences = sentencesOf(text);
  if (sentences.some((s) => ADDRESS.test(s) && MOVES.test(s))) {
    return { intent: "address", reason: "The job names a wallet or contract address with a word that moves money, such as send or pay." };
  }
  const clauses = clausesOf(text);
  for (const rule of RULES) {
    if (rule.anywhere.some((p) => sentences.some((s) => p.test(s))) || rule.opens.some((p) => clauses.some((c) => p.test(c)))) {
      return { intent: rule.intent, reason: rule.reason };
    }
  }
  return null;
}
