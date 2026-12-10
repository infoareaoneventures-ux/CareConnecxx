// Never add negations ("I cannot"): phrases are deleted, which flips the meaning.
const BANNED_PHRASES: string[] = [
  "as an AI",
  "rest assured",
  "at the end of the day",
  "moving forward",
  "in conclusion",
  "it's important to note",
  "please note that",
  "I want to make sure",
  "I hope this helps",
  "do not hesitate to",
  "feel free to",
  "leverage",
  "utilize",
  "synergy",
  "going forward",
  // Anti-sycophancy: robotic sympathy openers
  "I'm sorry to hear that",
  "I understand your frustration",
  "I understand how difficult",
  "Of course!",
  "Certainly!",
  "Absolutely!",
  "Let me know if you need anything else",
  "Let me know if there's anything else",
  "Is there anything else I can",
  // Bureaucratic / customer-service tone — Evia is a friend, not a clerk
  "Go ahead and share",
  "on file for you",
  "everything on file",
  "AI care assistant",
  "virtual assistant",
  "chatbot",
  "how can I help today",
  "how can I help you today",
  "what can I help you with",
  "anything else I can help with",
  "the support team will respond",
  "our team will follow up",
  "our team will help",
  "our team will review",
  "please contact support",
  "I'll get back to you",
  "get back to you shortly",
];

// Patterns that make text feel robotic or formal
const BANNED_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // Em-dashes → comma
  { pattern: /\s*—\s*/g,                      replacement: ", " },
  // Trailing "Is there anything else I can help you with?"
  { pattern: /is there anything else (?:I can help(?: you)?(?: with)?|you(?:'d like to discuss)?)\??/gi, replacement: "" },
  { pattern: /\bhow can I help(?: you)?(?: today)?\??/gi, replacement: "What should I check first?" },
  { pattern: /\bwhat can I help you with\??/gi, replacement: "What should I check first?" },
  { pattern: /\b(?:an?\s+)?AI care assistant\b/gi, replacement: "care coordinator" },
  { pattern: /\b(?:virtual assistant|chatbot|bot)\b/gi, replacement: "RosalyCares" },
  { pattern: /\b(?:the support team|our team) will respond(?: within [^.?!]+)?[.?!]?/gi, replacement: "I opened this for review." },
  { pattern: /\bour team will follow up(?: within [^.?!]+)?[.?!]?/gi, replacement: "I flagged this for review." },
  { pattern: /\bour team will help resolve it[.?!]?/gi, replacement: "I flagged this for review." },
  { pattern: /\bour team will review(?: [^.?!]+)?[.?!]?/gi, replacement: "I flagged this for review." },
  { pattern: /\bplease contact support[.?!]?/gi, replacement: "Text me what happened and I can handle the next step here." },
  { pattern: /\bcontact support\b/gi, replacement: "text me what happened" },
  // Sycophantic openers: "I understand" as sentence start → nothing (keep the rest)
  { pattern: /^I understand[,.]?\s*/i,         replacement: "" },
];

// Apply the banned-pattern and banned-phrase replacements. Shared by both
// lintMessage (collapses layout) and lintPreservingLayout (keeps layout).
function applyBans(text: string): string {
  let result = text;

  for (const { pattern, replacement } of BANNED_PATTERNS) {
    result = result.replace(pattern, replacement);
  }

  for (const phrase of BANNED_PHRASES) {
    // Case-insensitive, word-boundary-aware replacement. Add \b ONLY where the
    // phrase edge is a word character — so "leverage"/"utilize" won't be stripped
    // out of unrelated words ("leveraging" → "ing"), while phrases that end in
    // punctuation ("Of course!") still match (a trailing \b there would break it).
    const safePhrase = phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const leading  = /^\w/.test(phrase) ? "\\b" : "";
    const trailing = /\w$/.test(phrase) ? "\\b" : "";
    result = result.replace(new RegExp(`${leading}${safePhrase}${trailing}`, "gi"), "");
  }

  return result;
}

// Founder 2026-10-12: Evia says "care provider", never "caregiver". This runs on
// MODEL-WRITTEN text only — supervise() (which returns fixed strings untouched),
// the quick-reply path, generateCaraMessage and the mid-flow answers — never on
// a fixed notice (those were rewritten at the source) and never inside a URL or
// path token (/caregiver/… is a web address, not a word).
const LEGACY_ROLE_TERM = /\b(caregivers?|Caregivers?|CAREGIVERS?)\b/g;
const URL_OR_PATH_TOKEN = /:\/\/|^\/|\.[a-z]{2,}\//i;
export function enforceCareProviderTerm(text: string): string {
  if (!text || !/caregiver/i.test(text)) return text;
  return text
    .split(/(\s+)/)
    .map((tok) => {
      if (/^\s*$/.test(tok) || URL_OR_PATH_TOKEN.test(tok)) return tok;
      return tok.replace(LEGACY_ROLE_TERM, (w) => {
        const plural = /s$/i.test(w) ? "s" : "";
        if (w === w.toUpperCase()) return `CARE PROVIDER${plural.toUpperCase()}`;
        if (w[0] === "C") return `Care provider${plural}`;
        return `care provider${plural}`;
      });
    })
    .join("");
}

/**
 * A model reply as a person would text it: no markdown emphasis (live 2026-11-24: "**2:07:40**" showed with its asterisks)
 * and no ALL-CAPS command words ("You can ACCEPT … or DECLINE" read like a bot; founders 2026-11-25). The keywords still
 * work when typed — only the wording the model writes is softened. Fixed scripted copy does not go through this.
 */
const COMMAND_WORDS = /\b(ACCEPT|DECLINE|REJECT|PROPOSE|COUNTER|SUBMIT|FINISH|DETAILS)\b/g;
export function plainSmsText(text: string): string {
  return text
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(COMMAND_WORDS, (w) => w.toLowerCase());
}

export function lintMessage(text: string): string {
  let result = plainSmsText(applyBans(text));

  // Clean up double spaces and leading/trailing whitespace left by replacements
  result = result.replace(/  +/g, " ").trim();

  // Remove lines that became empty after phrase removal
  result = result
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .join("\n");

  return result;
}

/**
 * Layout-preserving variant of lintMessage. Applies the same em-dash and
 * banned-phrase cleanup, but KEEPS intentional blank lines (\n\n) instead of
 * collapsing them. Use this on multi-line transactional / scripted messages
 * (timesheets, OTP codes, intake summaries) where paragraph breaks carry
 * meaning — collapsing them the way lintMessage does would make those messages
 * cramped and harder to read.
 *
 * This is the function the outbound transport chokepoint uses so scripted /
 * hardcoded sends get the same voice cleanup the QA-agent path already gets via
 * supervise(), without flattening their formatting.
 */
export function lintPreservingLayout(text: string): string {
  let result = applyBans(text);

  // Per-line: collapse runs of spaces and trim trailing whitespace, but DON'T
  // drop blank lines — they separate paragraphs.
  result = result
    .split("\n")
    .map((l) => l.replace(/  +/g, " ").replace(/[ \t]+$/, ""))
    .join("\n");

  // Collapse 3+ consecutive newlines to a single blank line, then trim ends.
  result = result.replace(/\n{3,}/g, "\n\n").trim();

  return result;
}
