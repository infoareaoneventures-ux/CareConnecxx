// Canonical step-handler framework for Evia's conversational flows.
//
// The mandatory Evia checklist (CLAUDE.md) — isQuestionOrOther guard → parse →
// acknowledge → ask — was reimplemented ~10 times across handlers
// (onboardingConversation, availabilityHandler, jobPostingFlow,
// caregiverProfileHandler, ...), each a hand-rolled copy.
// This module is the single source of truth so the checklist is STRUCTURALLY
// enforced rather than remembered per-handler. New handlers should use runStep;
// existing handlers migrate to it incrementally (one per commit, behind
// characterization tests, since they touch paid/regulated flows).

import { parseWithClaude } from "../utils/parseWithClaude";
import { answerHumanMidFlow } from "./humanReply";

// True when the user's reply is a general question or off-topic comment rather
// than a direct answer to the current step's question — so the handler can
// answer it and re-ask instead of misparsing it as the answer.
export async function isQuestionOrOther(text: string, currentQuestion?: string): Promise<boolean> {
  const context = currentQuestion
    ? `The user is in a guided flow. Current step's question: "${currentQuestion}". `
    : "The user is in a guided conversational flow with RosalyCares, a care coordinator. ";
  const result = await parseWithClaude(
    context +
      "Reply YES if their message is a general question or off-topic comment unrelated to that question. " +
      "Reply YES as well when the message objects to, corrects, or complains about something from EARLIER in the flow " +
      "(\"you never asked me the rate\", \"I didn't give you the days\", \"that's not what I said\") — that is not an answer to this question " +
      "(live 2026-10-26: \"I didn't give you the rate\" was saved as a job's details). " +
      "Reply NO if it is a direct answer to the question. Only reply YES or NO.",
    text,
    5,
  ).catch(() => "NO"); // fail toward treating it as an answer; the parse step validates
  return result.trim().toUpperCase().startsWith("Y");
}

// True when the user's reply is a genuine request to abandon the flow
// entirely right now — "never mind", "cancel this", "stop", "forget it" —
// as opposed to an off-topic question/comment (isQuestionOrOther's job) or a
// request to change something ABOUT the flow (an edit, not a cancellation).
// 2026-09-13: every scripted flow used to only recognize a cancel at its own
// FINAL confirm step — anywhere earlier, "never mind" fell through
// isQuestionOrOther as "off-topic," got a brief reply, and the SAME question
// just got re-asked next turn with no way to actually leave. Live-caught the
// worst version of this: a family got misrouted into jobPostingFlow.ts
// mid-interview-scheduling and, with no early exit there either, "cancel
// this request" / "cancel the job post" just re-asked the flow's own
// question every time — a genuine dead end. This is the shared fix, meant
// to be checked FIRST in every step handler, ahead of isQuestionOrOther.
//
// 2026-09-13 (same-day live incident, caught right after shipping): this
// function originally took ONLY the reply text, with no idea what question
// was just asked — unlike isQuestionOrOther above, which has always taken
// currentQuestion for exactly this reason. A bare "yes" answering "Reply YES
// to send it, or tell me what to change" got misclassified as a cancel in
// BOTH interviewFlow.ts's and jobPostingFlow.ts's final confirm step
// (confirmed live: the family got "Got it, we didn't send anything" /
// "Totally understand, no rush at all" instead of the thing actually
// sending), silently clearing the flow one question away from completion —
// the worst possible place for this ambiguity to bite. currentQuestion is
// now REQUIRED (not optional) specifically so no call site can accidentally
// omit it the way this one originally did.
// Duplicated from approvalHandler.ts's TRIVIAL_YES (kept as a separate,
// locally-owned copy rather than an import — approvalHandler.ts pulls in
// mcp/server.ts, which pulls back in every *Flow.ts module that calls
// isBackOutRequest, forming an import cycle that breaks under test mocking
// (firebase-admin's storage() export goes missing). Same canonical word
// list; keep both in sync if either changes.
export const TRIVIAL_CONFIRM_WORDS = new Set([
  "YES", "Y", "YEAH", "YEP", "YUP", "OK", "OKAY", "SURE", "CONFIRM", "CONFIRMED",
  "GO AHEAD", "DO IT", "GO", "PROCEED", "APPROVED",
]);

// A bare "no" / "skip" to a question that itself says "just say no" IS the answer (no note, no extra) — the system
// offered the word, so this is the strict binary protocol, not intent parsing. It must never reach the back-out
// classifier: live 2026-11-23 a bare "No" to "Want to include a note…? …or just say no." was read as STOP and the whole
// booking request was dropped ("no booking request went through").
const BARE_DECLINE_WORDS = new Set([
  "NO", "N", "NOPE", "NAH", "NONE", "SKIP", "NOTHING", "NO THANKS", "NO THANK YOU", "NOT NEEDED", "NO NEED", "NO NOTE", "NO NOTES",
]);
export function isBareDecline(text: string): boolean {
  const norm = text.trim().toUpperCase().replace(/[.!?,]+$/g, "").replace(/\s+/g, " ");
  return BARE_DECLINE_WORDS.has(norm);
}

export async function isBackOutRequest(text: string, currentQuestion: string): Promise<boolean> {
  // A 3-way label, not YES/NO: asked "is this a back-out?" the small model flagged "yes send it" as one (live 2026-11-18: a
  // family's "yes send it" to a correction recap was read as a cancel and the correction was dropped). With an explicit
  // AGREE label an affirmation has somewhere to go, so only a genuine request to stop is STOP.
  const result = await parseWithClaude(
    `The user is in the middle of a guided step-by-step flow with RosalyCares (e.g. scheduling an interview, sending a ` +
      `booking, posting a job). RosalyCares just asked: "${currentQuestion}". Classify the user's reply with ONE word: ` +
      "STOP = a clear, genuine request to stop, cancel, or abandon this flow entirely right now (\"never mind\", \"forget it\", " +
      "\"cancel this\", \"cancel the request\", \"stop\", \"I don't want to do this anymore\", \"let's not do this\", \"no, don't send it\"). " +
      "AGREE = agreeing to or confirming what RosalyCares just proposed or asked (\"yes\", \"yes send it\", \"yes, go ahead\", \"sounds good, send it\", " +
      "\"approve it\") — sending or approving it is the opposite of stopping. " +
      "OTHER = anything else: a real answer to the question (even a partial, vague, or one-word one), an off-topic question, an unrelated comment, " +
      "or a request to CHANGE something about this flow (that's an edit, not a cancellation). Reply with exactly STOP, AGREE or OTHER.",
    text,
    5,
  ).catch(() => "OTHER"); // fail toward NOT cancelling — never silently abandon on an ambiguous/failed parse
  return result.trim().toUpperCase().startsWith("STOP");
}

// A bare number answering a numbered list ("1", "2.", "3)") is a strict-protocol
// reply, like YES/NO after "Reply YES or NO" — it can't be a back-out or an
// off-topic question, so pickers resolve it here before any model call.
// 2026-09-14 (live): the router model misread a bare "1" to a 2-option
// interview picker as "didn't catch that" — three model calls for a reply
// that needed zero.
export function bareNumberPick(text: string, count: number): number | null {
  const m = text.trim().match(/^(\d{1,2})[.)]?$/);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return n >= 1 && n <= count ? n : null;
}

// Classify a reply sent while Evia is WAITING on the user to finish an
// out-of-band action (tap a link, finish a Checkr form, complete a payment).
// These steps have no question to answer, so the two-way question/answer split
// above is the wrong shape: a pure "thanks / sounds good" is neither, and
// treating it as "other" made Evia re-explain the step or re-blast the link at
// someone who was just being polite (broken-record behavior).
//   ack      → acknowledgment/thanks/agreement only; reply with ONE brief warm
//              line and do NOT resend the link or re-explain the step
//   question → a question or a reported problem; answer it first
//   other    → anything actionable (wants the link again, status, new info);
//              the step's normal resend/status behavior applies
export type AwaitingReplyKind = "ack" | "question" | "other";

export async function classifyAwaitingReply(text: string, waitingOn: string): Promise<AwaitingReplyKind> {
  const raw = await parseWithClaude(
    "RosalyCares, a care coordinator, just told the user what happens next and is now waiting on them to: " +
      `${waitingOn}. The user texted back. Classify the reply: ` +
      'ONLY an acknowledgment, thanks, or agreement with nothing asked or added ("thanks", "sounds good", "ok great", "got it", "perfect", "will do", "👍") → ack. ' +
      "A question, confusion, or a reported problem (link not working, never got the email, how long does it take) → question. " +
      "Anything actionable — asks for the link again, gives new information, reports the action done → other. " +
      "Reply with exactly one word: ack, question, or other.",
    text,
    5,
  ).catch(() => "other"); // fail toward the step's normal behavior
  const v = raw.trim().toLowerCase();
  return v === "ack" || v === "question" ? v : "other";
}

// Answer a mid-flow question briefly, then append the re-ask so the user can
// still answer the step they were on.
/**
 * A question asked mid-flow is answered FROM what is on the person's screen: the step's own text (the recap /
 * question Evia last sent) is the briefing, plus any facts the flow passes (how a figure is computed). Live
 * 2026-10-11: a caregiver reviewing a counter asked "Is the base correct" and the answerer, briefed with nothing,
 * guessed "the medication dose, the mattress/base type…". The re-ask is appended after the answer as before.
 */
export async function answerMidFlow(
  text: string, reAsk: string, opts: { audience?: "family" | "caregiver" | "admin"; facts?: string } = {},
): Promise<string> {
  const screen = String(reAsk || "").trim();
  return answerHumanMidFlow({
    text,
    reAsk,
    audience: opts.audience,
    situation:
      "the user asked a question mid-conversation in a guided RosalyCares flow. " +
      (screen ? `What RosalyCares last sent them — what is on their screen right now — is:\n"""\n${screen}\n"""\nIf their question is about something in it (a line, a figure, a name, a time, how it was worked out), answer from it; never say you don't have those details. ` : "") +
      (opts.facts ? `Facts: ${opts.facts} ` : ""),
  });
}

export type StepResult<V> =
  | { status: "question"; reply: string }
  | { status: "answered"; value: V; reply: string };

// Run one conversational step with the mandatory shape: guard (answer a
// mid-flow question + re-ask) → parse the answer → acknowledge. The caller owns
// I/O (sending `reply`, and persisting `value` / advancing on "answered"), so
// this stays usable across every flow without coupling to storage.
export async function runStep<V>(opts: {
  text:            string;
  currentQuestion: string;
  /** Re-ask text shown after answering a mid-flow question. Defaults to currentQuestion. */
  reAsk?:          string;
  /** Extract + validate the answer from the user's text. */
  parse:           (text: string) => Promise<V> | V;
  /** Acknowledge the parsed value and (typically) pose the next question. */
  ack:             (value: V) => string;
}): Promise<StepResult<V>> {
  if (await isQuestionOrOther(opts.text, opts.currentQuestion)) {
    const reply = await answerMidFlow(opts.text, opts.reAsk ?? opts.currentQuestion);
    return { status: "question", reply };
  }
  const value = await opts.parse(opts.text);
  return { status: "answered", value, reply: opts.ack(value) };
}
