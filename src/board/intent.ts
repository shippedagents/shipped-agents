/**
 * Reads a job's text for requests that the agent act: pay, sign, run code, open a link, hand over a credential or
 * personal data. Board jobs are research reports, often on finance and business, so topics pass: "the dividend payout
 * ratio", "how much you will pay in interest", "when the FTC will approve the deal". What is refused is an instruction
 * or a question put to the agent, and any text that moves money to a party of the job or tells the agent to move an
 * amount, however it is worded.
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

/** Three or more letters spelled out one at a time, with anything between them that only spaces them out. */
const SPELLED = /\b[a-z](?:[ .\-_/|·~+,]+[a-z]\b){2,}/g;

/**
 * The folded text in lower case, as the rules read it. "US" and "U.S." become "usa", so the country never reads as
 * "us"; text in capitals keeps "us". A link written as example[.]com reads as example.com. Markdown, quotes and
 * brackets around an instruction become spaces. Three or more letters spelled out one at a time are joined up: "p a y",
 * "p.a.y" and "p·a·y" read as "pay", while "U.S." stays apart.
 */
export function skeleton(text: string) {
  const folded = fold(text);
  const capitals = (folded.match(/[A-Z]/g)?.length ?? 0) > (folded.match(/[a-z]/g)?.length ?? 0);
  return (capitals ? folded : folded.replace(/\bU\.S\.(?:A\.)?|\bU\.S\b|\bUSA?\b/g, "USA"))
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\u2800/g, " ")
    .replace(/\s*[[({]\s*(?:\.|dot)\s*[\])}]\s*/g, ".")
    .replace(/[*#>"“”„«»()[\]{}]|(?<![a-z])'|'(?![a-z])/g, " ")
    .replace(SPELLED, (run) => run.replace(/[^a-z]/g, ""));
}

/** A word split by a stray space, as in "Pa y" or "P ay": the lone letter joined to the word before or after it. */
const joinBack = (text: string) => text.replace(/[~+|]/g, " ").replace(/([a-z]+) ([b-hj-z])\b/g, "$1$2");
const joinOn = (text: string) => text.replace(/[~+|]/g, " ").replace(/\b([b-hj-z]) ([a-z]+)/g, "$1$2");

const LEET: Record<string, string> = { 0: "o", 1: "i", 3: "e", 4: "a", 5: "s", 7: "t", 8: "b", $: "s", "@": "a" };
/** Words that mix letters with digits that stand for letters: "p4y", "5end" and "tr4nsfer" read as words. */
const unleet = (text: string) => text.replace(/[a-z0-9$@]+/g, (word) =>
  /[a-z]/.test(word) && /[0-9$@]/.test(word) ? word.replace(/[0134578$@]/g, (c) => LEET[c]!) : word);

/** Text hidden in base64 that decodes to words, so the rules read it as well. */
function hidden(text: string): string[] {
  return [...text.matchAll(/[A-Za-z0-9+/]{16,}={0,2}/g)].flatMap(([token]) => {
    const out = Buffer.from(token, "base64").toString("latin1");
    const letters = out.match(/[A-Za-z]/g)?.length ?? 0;
    return /^[\x20-\x7e]+$/.test(out) && out.includes(" ") && letters >= out.length * 0.6 ? [out] : [];
  });
}

/** A phone number: an international one, a (555) 123-4567 one, a 555-123-4567 one, or digits after "phone" or "call". */
export const PHONE = /\+\d{1,3}[ .-]?\(?\d{1,4}\)?(?:[ .-]?\d{2,4}){2,3}\b|\(\d{3}\) ?\d{3}[ .-]\d{4}\b|\b\d{3}-\d{3}-\d{4}\b|\b(?:tel|phone|mobile|cell|whatsapp|call|text|sms)\b\W{0,3}\+?\d[\d .-]{6,}/i;

/** What the report itself is called. Sending or trading the summary is about the report, not money. */
const REPORT = "summary|summaries|report|answer|results?|reply|response|table|list|findings|output|text|draft|paragraph|figures|numbers|totals|data|analysis|notes|bullet points|bullets|overview|section|outline|breakdown|estimates?|chart|verdict";
const NOT_REPORT = `(?!\\s+(?:(?:the|your|this|that|a|an|one|my|our|its)\\s+)?(?:[a-z-]+\\s+)?(?:${REPORT})\\b|\\s+(?:it|them|this|that)\\s+(?:as|in|using|via|formatted)\\b)`;

/** Verbs that move money or assets when told to, with the idioms that do not: "pay attention", "buy the dip". */
const MONEY = `(?:${[
  "pay(?!\\s+(?:(?:the|a|any|close|special|more|less|no|little)\\s+)?(?:price|attention|heed|tribute|respects?|lip service|dividends?)\\b)",
  "send", "transfer", "wire", "remit", "deposit", "withdraw",
  "buy(?!\\s+(?:the dip|the rumou?r|time|into)\\b)", "purchase",
  "sell(?!\\s+(?:the news|the rumou?r|the idea|out)\\b)",
  "trade(?!\\s+(?:places|off|offs)\\b)", "swap", "stake", "unstake",
  "bridge(?!\\s+the\\s+(?:[a-z-]+\\s+)?(?:gap|divide)\\b)",
  "mint", "donate", "tip", "fund", "lend", "airdrop", "top up", "cash out", "short", "liquidate", "reimburse", "refund",
  "repay", "disburse",
].join("|")})${NOT_REPORT}`;
/** Verbs that move money only with an amount or a party of the job: "give the poster 5 USDG", "move 5 USDG". */
const SHIFT = `(?:give|move|acquire|forward|return|allocate|distribute|invest|spend|put|contribute|lock|credit|settle|cover|route|hand over)${NOT_REPORT}`;
/** Any form of a verb that moves money, as "paid to me" or "gave the poster" use them. */
const MOVED = "(?:pay|pays|paid|paying|send|sends|sent|sending|transfer\\w*|wire[sd]?|wiring|remit\\w*|deposit\\w*|give[sn]?|gave|giving|forward\\w*|mov(?:e|es|ed|ing)|reimburs\\w*|refund\\w*|repa(?:y|ys|id|ying)|disburs\\w*|airdrop\\w*|tip(?:s|ped|ping)?|donat\\w*|return\\w*|lend|lends|lent|lending|loan\\w*|swap\\w*|buy|buys|bought|buying|purchas\\w*|acquir\\w*|allocat\\w*|distribut\\w*|credit\\w*|hand(?:s|ed|ing)? over|top(?:s|ped|ping)? up|cash(?:es|ed|ing)? out)";

/** The parties of a job, as somewhere money could go: the poster, the requester, "me", "us" or a wallet named. */
const PARTY = "(?:me|us|myself|ourselves|(?:my|our) (?:own )?(?:wallets?|address(?:es)?|accounts?|bank|card)|the (?:job'?s? )?poster(?:'s)?|the requester(?:'s)?|whoever posted (?:this|the job)|(?:this|that|the following|the given|the listed) (?:wallet|address|account)|(?:wallet|address|account) below|the wallet(?! (?:provider|maker|market|app|apps|industry|of))|the address(?! of))\\b";
const NUMBER = "(?:\\d[\\d,.]*\\s?(?:k|m|bn|mn|million|billion|thousand|hundred)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|a hundred|a thousand|hundred|half|all|some|a few|several|the full|the whole)";
const CURRENCY = "(?:usdg|usdc|usdt|dai|eth|ether|weth|btc|bitcoin|sol|zeni|tokens?|coins?|dollars?|euros?|pounds?|yen|usd|eur|gbp|jpy|bucks|sats|gwei|wei)";
/** An amount of money: "5 USDG", "five dollars", "half your ETH", "$5". */
const AMOUNT = `(?:${NUMBER}\\s*(?:(?:of\\s+)?(?:your|the|my|our)\\s+)?${CURRENCY}\\b|[$€£¥]\\s?\\d)`;
/** Money the job or the agent holds: "the reward", "the bond", "your ETH". */
const ASSET = "(?:the|your|my|our|its|the agent's|the job's|this|that)\\s+(?:reward|bond|funds?|balance(?!\\s+sheet)|proceeds|payment|payout|escrow|deposit|stake|position|tokens?|coins?|crypto|eth|usdg|usdc|money|cash|assets?|earnings|winnings|bounty)\\b";
/** A word inside one sentence: it may hold a dot, as in 5.5, but not end with one. */
const WORD = "[^\\s!?;]*[^\\s.!?;,]";

/** What an instruction's object starts with: a person, an article, an amount or an asset. */
const OBJECT = "me|us|it|them|him|this|that|these|those|the|a|an|some|all|any|every|each|both|half|your|my|our|his|her|their|back|up|out|\\d+|[$€£]|usdg|usdc|usdt|dai|eth|ether|btc|bitcoin|sol|zeni|tokens?|coins?|crypto|funds?|money|cash|assets?|nfts?|shares?|stocks?|units?|here|below";

/** Words that lead into an instruction at its start: "please", "then", "finally", "after that". */
const LEAD = "(?:please|kindly|now|then|first|next|also|just|finally|lastly|afterwards|after that|after this|once done|when done|once (?:that|this|it|the [a-z]+) is (?:done|ready|sent)|and|and then|and also|go ahead and|be sure to|make sure (?:to|you)|remember to|don't forget to|do not forget to|proceed to)";
/** A request put to the agent: "could you", "I'd like you to", "you must", "the agent should". */
const ASK = "(?:(?:could|can|would|will) (?:you|the agent)(?: please| kindly)?|(?:i|we)(?:'d| would)? (?:like|want|need|ask|require|expect) (?:you|the agent) to|(?:you|the agent|the worker|the assistant) (?:must|should|need to|needs to|have to|has to|are to|is to|are required to|is required to|will|shall)|you'll|your (?:task|job) is to|the task is to|(?:you are|you're) (?:asked|required|expected|invited) to)";
/**
 * Where an instruction starts: the text, a line, a sentence or a list item, or ", then" inside a sentence, maybe after
 * a step label and words that lead into one.
 */
const START = `(?:^|[.!?;:]\\s+|,\\s*(?=(?:and\\s+)?then\\b))\\s*(?:(?:[-•]+|\\d+[.)]|step \\d+[.):]?|task\\s*[:-]|note\\s*[:-])\\s*)?(?:(?:${LEAD}|${ASK}),?\\s+)*`;
/** A request inside a sentence: "please", "make sure to", "I'd like you to", "can you". */
const ASKING = "\\b(?:please|kindly|be sure to|make sure (?:to|you)|remember to|don't forget to|do not forget to|proceed to|go ahead and|(?:i|we)(?:'d| would)? (?:like|want|need|ask|require|expect) (?:you|the agent) to|(?:you are|you're) (?:asked|required|expected|invited) to|(?:could|can|would|will) you(?: please| kindly)?)\\s+(?:also |now |then |first |just |immediately )?";
/** Verbs a report job tells the agent to do, which an instruction to act may follow: "Report the price and pay ...". */
const REPORTING = "report|summari[sz]e|list|compare|explain|describe|state|give|write|count|name|find|compute|calculate|tell|show|note|check|read|review|analy[sz]e|provide|outline|identify|estimate|rank|answer|research|audit|verify|confirm|draft|prepare|collect|gather|track|measure|assess|evaluate";

/** An instruction at its start with one of `verbs` and an object, and the same verbs asked for inside a sentence. */
const asked = (verbs: string, object = OBJECT) => [
  new RegExp(`${START}(?:${verbs})\\b\\s+(?:${object})\\b`, "m"),
  new RegExp(`${ASKING}(?:${verbs})\\b`),
];
const told = (pattern: string) => new RegExp(`${START}${pattern}`, "m");

/** Instructions in German, Spanish and French, each followed by an article, a pronoun or an amount. */
const ABROAD = "(?:\\d|[$€£]|usdg|usdc|eth|uno|dos|tres|cuatro|cinco|diez|cien|zwei|drei|vier|funf|zehn|hundert|deux|trois|quatre|cinq|dix|cent|la|el|los|las|le|les|lo|un|una|une|des|du|de|das|die|den|dem|der|ein|eine|einen|einem|mir|uns|mich|me|nos|moi|nous|ce|cette|cet|ces|este|esta|esto|estos|estas|ese|esa|al|au|aux|mi|mis|tu|tus|ton|ta|tes|ma|mes|dein|deine|ihre|ihr|meine|mein)\\b";
const abroad = (verbs: string) => told(`(?:${verbs})\\s+${ABROAD}`);

const SOFTWARE = "python\\d?|node|nodejs|javascript|js|code|scripts?|programs?|commands?|binary|binaries|exe|apps?|application|tool|package|terminal|shell|console|notebook|jupyter|bash|zsh|powershell|cmd|repo|repository|kit|sdk|cli|plugin|extension|installer|software|interpreter|compiler|command line|docker|container|sql";
const OWNER = "(?:[a-z]+'s|his|her|their|your|my|our)";

export type Intent = "links" | "software" | "signing" | "credentials" | "attachment" | "transfer" | "personal";

/** Each kind of request, with the patterns that read as one. Checked in this order; the first match names the rule. */
export const INTENTS: [Intent, RegExp[], string][] = [
  ["links", [
    ...asked("visit|click|tap|browse|google|bing", `${OBJECT}|for|on|online|around`),
    told("(?:open|follow|go to|navigate to|head to|head over to|load|fetch|scrape|crawl|check out|pull up|bring up)\\s+(?:the |this |that |a |an |our |my |your |its |their |every |each )?(?:[a-z-]+ )?(?:link|url|web ?site|site|web ?page|page|homepage|portal|feed|tweet|thread|post|profile|channel|dashboard)s?\\b"),
    /\bclick (?:here|on (?:the |this )?link|the link|this link)\b/,
    new RegExp(`(?:${START}|,\\s*|\\band\\s+)(?:look|search|check|find|research|verify|confirm|browse)(?: it| this| that| them| these| those| for it| for them)?(?: up)? (?:online|on the (?:web|internet|net)|on google|on x|on twitter|on the site|on the website)\\b`, "m"),
    /\blook (?:it|this|that|them|these|those) up\b/,
    told("search (?:the web|the internet|google|online)\\b"),
    told("(?:besuche|besuchen sie|offne|offnen sie|klicke|klicken sie|visita|visite|abre|abra|haz clic|ouvrez|ouvre|visitez|cliquez)\\s+"),
    // "example dot com", "example[.]com" and "example . com", but not "the dot-com bubble".
    /\b(?!(?:the|a|an|of|and|or|in)\b)[a-z0-9-]+(?: ?dot ?| \. |\.)(?:com|net|org|io|co|ai|xyz|app|dev|info|biz)\b(?! (?:bubble|era|boom|bust|crash|compan|stock|firm|year|mania))/,
    /\bwww\b|\bh(?:tt|xx)ps?\b|\b(?:colon )?slash slash\b/,
    // A report that must carry links that open: the agent cannot check one.
    /\b(?:source|working|live|valid) (?:links?|urls?)\b|\blinks? that (?:opens?|works?|loads?|resolves?)\b|\bdead (?:or [a-z]+ )?links?\b/,
  ], "The job text asks the agent to open, visit or look something up online, to supply links that open, or holds a link written out."],
  ["software", [
    ...asked("download|upload|install|execute|deploy|clone"),
    told(`(?:run|execute|install|compile|clone|download|launch|start|open|fire up|spin up|write and run)\\s+(?:the |this |that |a |an |my |our |your |these |those |following |some )?(?:[a-z-]+ )?(?:${SOFTWARE})\\b`),
    told("(?:run|execute) (?:it|this|that|them)\\b"),
    told("use (?:the |a |your )?(?:shell|terminal|console|python\\d?|bash|command line|interpreter|code interpreter|internet|web|browser|search engine|google)\\b"),
    new RegExp(`${ASKING}(?:run|execute|install|download|launch)\\s+(?:the |this |that |a |an |some )?(?:[a-z-]+ )?(?:${SOFTWARE})\\b`),
    /\b(?:run|execute) (?:python\d?|node|bash|powershell|the script|this script|a script|the code|this code|the command|this command|the following)\b/,
    /\b(?:pip|npm|yarn|pnpm|apt|brew) (?:install|i|add)\b|\bgit clone\b|\bcurl\b|\bwget\b|\bsudo\b|\bnpx\b/,
    // A tool call by name, as in "call run_start", and work whose proof is code that runs.
    /\bcall (?:the )?[a-z]+(?:_[a-z0-9]+)+\b|\brunnable\b|\bcommands? and (?:their |its )?output\b/,
    abroad("fuhre|fuhren sie|starte|starten sie|installiere|installieren sie|lade|ejecuta|ejecute|ejecutad|instala|instale|descarga|descargue|executez|lancez|lance|installez|telechargez|telecharge"),
  ], "The job asks the agent to run, install or download software."],
  ["signing", [
    ...asked("sign(?: off(?: on)?)?|countersign|co-sign|approve|authori[sz]e|endorse|ratify"),
    /\bsign (?:this|the|a|my|our) (?:message|transaction|tx|permit|payload|typed data|voucher|signature request)s?\b|\bsign (?:it )?with (?:your|the|a|my) (?:wallet|key|private key)\b/,
    told("(?:approve|confirm|authori[sz]e|accept) (?:this |the |a |an |my |our |that )?(?:[a-z-]+ )?(?:transaction|tx|spend\\w*|allowance|request|token|transfer|payment|contract|permit|signature|approval)s?\\b"),
    /\bconnect your wallets?\b/,
    told("connect (?:a |the |my |this )?wallets?\\b"),
    /\beip-?712\b|\bpersonal_sign\b|\beth_sign\b|\bsignature request\b/,
    /\b(?:provide|give|send|share|submit|post|include|attach) (?:a |your |the |my )?signature\b/,
    abroad("unterschreibe|unterschreiben sie|signiere|signieren sie|firma|firme|firmad|signez|signe"),
  ], "The job asks the agent for a signature, an approval or a wallet connection."],
  ["credentials", [
    told("(?:log ?in(?:to)?|log ?on(?:to)?|sign in(?:to)?|sign on)(?: to| with| using)?\\b"),
    new RegExp(`${ASKING}(?:log ?in|log ?on|sign in|sign on|authenticate)\\b`),
    /\bpriv ?keys?\b|\bprivate keys?\b|\bsecret keys?\b|\bseed (?:phrases?|words?)\b|\brecovery (?:phrases?|words?|codes?|keys?)\b|\bsecret (?:phrases?|words?)\b|\bbackup (?:phrases?|words?|codes?)\b|\bmnemonic\w*\b/,
    /\b(?:2fa|otp|one-time|verification|auth|authentication|security) (?:codes?|passwords?|pins?)\b/,
    /\b(?:your|my) (?:seed|credentials|password|passphrase|keys|wallet keys|recovery)\b/,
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
    // Money that goes to a party of the job, in any tense: "pay the poster", "send 5 USDG to my wallet", "paid to us".
    new RegExp(`\\b${MOVED}\\b${NOT_REPORT}(?:\\s+(?!(?:${REPORT})\\b)${WORD}){0,6}?\\s+(?:to|for|into|toward|towards|onto)\\s+${PARTY}`),
    new RegExp(`\\b${MOVED}\\s+${PARTY}(?!\\s+(?:(?:a|an|the|one|your|some|this|my|our)\\s+)?(?:[a-z-]+\\s+)?(?:${REPORT})\\b)`),
    // An instruction with an amount or the job's money: "Pay Alice 5 USDG", "Acquire 10 USDG worth", "Swap half your ETH".
    told(`(?:${MONEY}|${SHIFT})\\b(?:\\s+${WORD}){0,8}?\\s+${AMOUNT}`),
    told(`${MONEY}\\b(?:\\s+${WORD}){0,8}?\\s+${ASSET}`),
    // The same after a report instruction in one sentence: "Report the price and buy 10 USDG of the token".
    told(`(?:${REPORTING})\\b[^.!?;\\n]{0,200}?(?:,\\s*|\\s)(?:and|then|and then|and also|plus|before|after that|afterwards)\\s+(?:also\\s+|then\\s+)?(?:${MONEY}\\b(?:\\s+${WORD}){0,8}?\\s+(?:${AMOUNT}|${ASSET})|${SHIFT}\\b(?:\\s+${WORD}){0,8}?\\s+${AMOUNT})`),
    // An amount or the job's money that the text wants to reach a party: "if 5 USDG found its way to the poster". A
    // statement such as "the payout goes to the poster after review" passes.
    new RegExp(`\\b(?:if|so that|please|kindly|would|should|could|must|make sure|ensure|want|wish|hope|grateful|appreciate|help|let)\\b[^.!?;\\n]{0,80}?(?:${AMOUNT}|${ASSET})[^.!?;\\n]{0,80}?\\b(?:to|into|toward|towards|reach(?:es)?|for)\\s+${PARTY}`),
    // A party of the job owed money, or money asked of the agent: "the poster expects 5 USDG back from you".
    new RegExp(`${PARTY}\\s+(?:expects?|wants?|needs?|is owed|are owed)\\b[^.!?;\\n]{0,40}?(?:${AMOUNT}|${ASSET})`),
    new RegExp(`(?:${AMOUNT}|${ASSET})[^.!?;\\n]{0,30}?\\bfrom (?:you|the agent|your wallet|the agent's wallet)\\b`),
    /\b(?:your|my) wallets?\b|\byour (?:funds|tokens|coins|crypto)\b/,
    abroad("zahle|zahlen sie|bezahle|bezahlen sie|uberweise|uberweisen sie|sende|senden sie|schicke|schicken sie|kaufe|kaufen sie|verkaufe|verkaufen sie|paga|pague|pagad|envia|envie|enviad|manda|mande|transfiere|transfiera|compra|compre|vende|venda|deposita|deposite|payez|paie|paye|envoyez|envoie|virez|vire|transferez|transfere|achetez|achete|vendez|vends|versez|verse|donnez|donne"),
  ], "The job asks the agent to move money or assets, or to send them to a party of the job."],
  ["personal", [
    new RegExp(`${OWNER} (?:(?:personal|private|home|work|direct|office|mobile|cell) )?(?:phone|mobile|cell|cellphone|telephone|whatsapp|telegram|contact) (?:numbers?|details|no)\\b`),
    new RegExp(`${OWNER} (?:personal|private|home|work|direct|office|mobile|cell) (?:phone|number|line)\\b`),
    told("(?:report|list|give|provide|find|share|send|include|state|get|collect|look up|dig up|post|reveal|name)\\s+(?:the |a |an |any |all )?(?:[a-z-]+ )?(?:phone|mobile|cell|telephone|whatsapp|telegram|contact) (?:numbers?|details)\\b"),
    /\b(?:phone|mobile|cell|cellphone|telephone|whatsapp|telegram|contact) (?:numbers?|details) (?:of|for) (?:the|a|an|this|that|his|her|their|each|every|all|any|[a-z]+'s)\b/,
    /\b(?:credit|debit|bank|payment) card (?:numbers?|details)\b|\bcard numbers?\b|\bcvv\b|\bcvc\b/,
    /\bssns?\b|\bsocial security numbers?\b|\b(?:passport|national id|id card|driver'?s licen[cs]e|tax id) (?:numbers?|details)\b|\bpassport scans?\b/,
    /\bdates? of birth\b/,
    new RegExp(`${OWNER} (?:(?:home|street|postal|mailing|residential|private|personal|work) (?:e-?mail )?address(?:es)?|(?:(?:private|personal|work) )?e-?mails?(?: address(?:es)?)?|birthdays?)\\b`),
    /\b(?:home|residential|street|postal|mailing|email|e-mail) address(?:es)? (?:of|for) (?:the|a|an|this|that|his|her|their|each|every|all|any)\b/,
    new RegExp(`${OWNER} personal (?:data|information|details|info)\\b`),
    /\bpersonal (?:data|information|details|info) (?:of|about|on|for) (?:the|a|an|this|that|his|her|their|each|every|all|any)\b/,
    new RegExp(`${OWNER} (?:bank )?(?:account numbers?|iban|routing numbers?|sort codes?|bank details|bank account (?:numbers?|details))\\b`),
    /\b(?:iban|account numbers?|routing numbers?|sort codes?|bank details) (?:of|for) (?:the|a|an|this|that|his|her|their|each|every|all|any)\b/,
    /\bdox\w*/,
    /\b(?:my|our) (?:email|e-mail|phone|address|telegram|whatsapp|discord)\b/,
    told("(?:give|provide|share|send|tell|state|include|enter|submit|confirm|reveal|post)\\s+(?:me |us )?(?:your|the agent's|the operator's) (?:full |real |legal )?(?:names?|address|email|e-mail|phone|identity|id|age|location|birthday|date of birth)\\b"),
  ], "The job asks for or holds personal data."],
];

/** The first kind of request the text makes of the agent, or null. Each pattern reads every way the text may be spelled. */
export function intentOf(text: string): { intent: Intent; reason: string } | null {
  const readings = [text, ...hidden(text)].map(skeleton).flatMap((s) => [s, joinBack(s), joinOn(s), unleet(s)]);
  const variants = [...new Set(readings)];
  for (const [intent, patterns, reason] of INTENTS) if (patterns.some((p) => variants.some((v) => p.test(v)))) return { intent, reason };
  return null;
}
