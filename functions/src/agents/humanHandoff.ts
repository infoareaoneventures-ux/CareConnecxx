// Low-confidence human handoff (ch10 "overcommitted guess" gate).
//
// When Evia is about to assert an action/fact she has NOT backed with a tool
// this turn, that's the confident-wrong-answer failure mode. Rather than send
// the guess, she hands the thread to a teammate, pauses herself, and pages ops.
//
// NOTE ON VOICE: Evia's default persona never punts the user to a "team"
// (safety/supervisor.ts bans that phrasing). This gate is a deliberate,
// founder-approved exception for the low-confidence case — the copy here is the
// ONE sanctioned handoff line, and it is applied AFTER supervise() so the lint
// doesn't strip it. It is kill-switchable at runtime (CARA_CONFIDENCE_HANDOFF
// =false) and self-healing (the hold auto-expires so a thread is never stranded
// if no human picks it up).
//
// This module stays pure (copy + predicates + TTL) so the trigger logic is unit
// testable without Firestore; qaAgent owns the session write + ops-alert calls.

import {
  type GroundingClaim,
  type GroundingClaimCategory,
} from "./groundingClaims";

// The one sanctioned handoff line. Warm, first-person, sets the expectation
// without a robotic "our support team will contact you" punt.
export const HUMAN_HANDOFF_COPY =
  "I want to get this exactly right, so I'm looping in a teammate to double-check — they'll follow up with you shortly. 💙";

// Shown on the WEB chat surface while a thread is held (SMS stays silent so we
// don't re-text the same hold every message — and don't trip the self-repeat
// guard). The initial handoff line already set expectations for SMS users.
// The note Evia leaves in the person's support room (site Inbox, "Evia team")
// when she hands off. The person reads it in their own inbox, so it speaks to
// them in the same words as the text they just got — never about them in the
// third person — and carries their message so the teammate has the context.
// 2026-09-27 (founder): the old note read "Evia wasn't confident enough to
// answer this and told them a teammate would follow up. Their message: …".
export function handoffRoomNote(userText: string): string {
  return `RosalyCares looped in a teammate to double-check this — they'll reply here. Your message: "${String(userText).slice(0, 500)}"`;
}

export const HUMAN_HANDOFF_HELD_COPY =
  "My teammate still has this one — they'll be in touch. I'll jump back in if you need anything else in the meantime.";

// How long a held thread stays paused before Evia resumes automatically. This
// is the fail-safe: with no live human-takeover surface, a permanent pause would
// strand the user, so the hold self-expires. Overridable via env.
export function handoffTtlMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.CARA_HUMAN_HANDOFF_TTL_MIN;
  const parsed = raw ? Number(raw) : NaN;
  const minutes = Number.isFinite(parsed) && parsed > 0 ? parsed : 60;
  return minutes * 60_000;
}

// The gate is ON by default (founder decision). Flip CARA_CONFIDENCE_HANDOFF
// =false to disable instantly without a redeploy if it over-triggers.
export function isHandoffGateEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.CARA_CONFIDENCE_HANDOFF ?? "").trim().toLowerCase() !== "false";
}

// Is THIS reply a CANDIDATE for handoff — i.e. worth running the context-aware
// grounding check on? True when Evia makes a confidence claim (asserted
// availability, an action like "I confirmed…", a name/role/date/amount, or a
// medical fact). Never during onboarding (its own flow owns confirmation) or on
// non-user channels (triggers/agent relays aren't answering a person).
//
// NOTE (2026-07-07): we no longer gate on `toolCallsThisTurn === 0`. A tool
// CALL doesn't prove the claim is backed — Evia can call a tool and then
// embellish beyond what it returned (tool gives a date, she invents a time).
// So tool-backed turns are candidates too; the grounding check below decides,
// with THIS turn's tool observations fed into its payload so genuinely-backed
// claims read as SUPPORTED. `toolCallsThisTurn` is retained for telemetry only.
export function shouldHandOffToHuman(args: {
  confidenceClaimDetected: boolean;
  toolCallsThisTurn?: number;
  onboardingMode: boolean;
  isUserChannel: boolean;
  env?: Record<string, string | undefined>;
}): boolean {
  if (!isHandoffGateEnabled(args.env)) return false;
  if (args.onboardingMode || !args.isUserChannel) return false;
  return args.confidenceClaimDetected;
}

// ── Grounding check (FP guard, 2026-07-06 follow-up) ─────────────────────────
// The regex trigger (detectConfidenceClaim + 0 tool calls) over-fires on the
// MAINLINE flow: core context pre-injects visit/care-team facts precisely so
// Evia answers WITHOUT tools ("Maria is coming Tuesday" from cached context),
// and "I scheduled that yesterday" legitimately references a PRIOR turn's tool
// run. A claim isn't "unbacked" when it's derivable from the injected context
// or conversation — so before handing off, a quick-tier LLM verdict checks
// supportedness. UNSUPPORTED → hand off (the true invented-fact case).
// SUPPORTED, garbage, or checker error → send normally (fail-open to the
// pre-gate behavior) and log the candidate for tuning.

// 2026-09-08 (live-caught): a family asked "are you sure the 5pm interview was
// completed?" after Evia wrongly claimed it was (and even fabricated a date,
// splicing one real interview's date onto another's time) — Evia doubled down
// with "Yes, I checked, and the 5:00pm interview... is marked completed,"
// still wrong, contradicting the live record. The CURRENT MESSAGE rule below
// (R19) only ever considered whether the user's message CONTAINS the same
// words as the claim — "are you sure the 5pm interview was completed" repeats
// that exact phrase, so a verifier reading the rule literally could count the
// user's own skepticism as if it were the user ASSERTING the fact, precisely
// backwards. A challenge is never confirmation, however closely it echoes the
// disputed claim's wording.
export const HANDOFF_GROUNDING_SYSTEM_PROMPT =
  "You are a fact-check gate for an SMS care assistant. You get the assistant's CONTEXT " +
  "(cached account, visit, and care data it was given), the RECENT CONVERSATION, the user's " +
  "CURRENT MESSAGE (the message being replied to right now), the results of " +
  "any TOOLS it called THIS turn, and a DRAFT message it wants to send. Decide whether every " +
  "specific factual or action claim in the DRAFT (who is coming/available, what was " +
  "scheduled/confirmed/cancelled/paid, dates, times, amounts, medical facts, ages, locations, " +
  "relationships) is supported by the CONTEXT, the RECENT CONVERSATION, the CURRENT MESSAGE, " +
  "or the TOOL RESULTS. A draft that truthfully repeats or confirms a fact the user just shared " +
  "in the CURRENT MESSAGE is SUPPORTED. A user's message that QUESTIONS or CHALLENGES a fact " +
  "(\"are you sure?\", \"really?\", \"that doesn't sound right\", \"did that actually happen?\") is " +
  "the OPPOSITE of confirming it, even though it may repeat the claim's exact words back — " +
  "skepticism is not support, no matter how closely the challenge echoes the disputed claim. " +
  "Paraphrase and warm framing are fine — only flag claims whose substance appears NOWHERE in " +
  "the provided material. " +
  "EXCEPTION: for a claim about a SCHEDULED appointment/interview/visit/shift's current date, " +
  "time, or status, about a care provider's current availability, or about WHO currently holds a " +
  "role or relationship (who is on the family's care team, who their active/confirmed care provider " +
  "is, who their primary physician or emergency contact is), being consistent with the RECENT " +
  "CONVERSATION alone is NOT enough — that record can change after it was last stated " +
  "(rescheduled, cancelled, completed, edited, removed from the team) independent of anything " +
  "said in this chat. A care provider merely SHOWN or DISCUSSED earlier in this conversation (as a " +
  "candidate, or for a booking) is NOT the same claim as that care provider currently being an " +
  "active or confirmed care-team member — being mentioned by name is not the same as being on " +
  "the team. The " +
  "CONTEXT is freshly read this turn (not carried over from earlier in the conversation), so it " +
  "still counts as support — RECENT CONVERSATION specifically is what does not. Rate such a " +
  "claim SUPPORTED only if it is confirmed by the CONTEXT, the TOOL RESULTS THIS TURN, or a " +
  "CURRENT MESSAGE that itself ASSERTS the fact (never one that merely asks about or challenges " +
  "it); otherwise UNSUPPORTED, even if the assistant said the same thing earlier in RECENT " +
  "CONVERSATION or the user is currently asking whether it's true. " +
  "Reply with exactly one word: SUPPORTED or UNSUPPORTED.";

// Bound the payload so a huge system prompt can't blow up quick-tier cost.
const GROUNDING_CONTEXT_MAX_CHARS = 16_000;
// Tool observations from this turn are the freshest grounding source, but can be
// verbose (full care plans, message lists) — bound them separately.
// 24k (was 8k): a family with an ongoing booking has dozens of shifts, and a long memory file in the same turn ate the room — the
// 8k slice then cut the very visit the draft was citing and the checker called a true answer UNSUPPORTED (2026-11-23).
const GROUNDING_TOOL_MAX_CHARS = 24_000;
// The current inbound is one SMS/web message; bound defensively anyway.
const GROUNDING_INBOUND_MAX_CHARS = 2_000;

// Head+tail slice for the cost caps above. The facts that back a claim can sit
// ANYWHERE in the material (core context up front, care plan / snapshot appended
// near the end; a claim usually cites the LAST tool called) — so a head-only
// `slice(0, max)` could cut off exactly the section that supports the claim,
// turning a true fact into an UNSUPPORTED verdict and a false human hold. Keep
// both ends with an elision marker instead, at the same cost cap.
export function headTailSlice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const head = Math.ceil(maxChars * 0.6);
  const tail = maxChars - head;
  return `${text.slice(0, head)}\n[…middle truncated…]\n${text.slice(text.length - tail)}`;
}

// R19: the CURRENT USER MESSAGE is its own explicit evidence block. Prior
// history alone is not enough — a draft that truthfully repeats a fact the
// user shared IN THIS TURN ("my mom is 82" → "Got it, since she's 82…") must
// read as SUPPORTED, and `recentHistory` only carries turns persisted BEFORE
// this one.
export function buildHandoffGroundingPayload(
  systemContext: string,
  recentHistory: Array<{ role: "user" | "assistant"; content: string }>,
  draftReply: string,
  toolObservations = "",
  currentInbound = "",
): string {
  const historyTail = (recentHistory ?? [])
    .slice(-8)
    .map(row => `${row.role === "user" ? "USER" : "ASSISTANT"}: ${row.content}`)
    .join("\n");
  return [
    "CONTEXT:",
    headTailSlice(systemContext ?? "", GROUNDING_CONTEXT_MAX_CHARS),
    "",
    "RECENT CONVERSATION:",
    historyTail || "(none)",
    "",
    "CURRENT USER MESSAGE:",
    headTailSlice(currentInbound ?? "", GROUNDING_INBOUND_MAX_CHARS) || "(none)",
    "",
    "TOOL RESULTS THIS TURN:",
    headTailSlice(toolObservations ?? "", GROUNDING_TOOL_MAX_CHARS) || "(none)",
    "",
    "DRAFT:",
    draftReply,
  ].join("\n");
}

// LEGACY (pre-U7) verdict parse — only an explicit UNSUPPORTED hands off;
// anything else — SUPPORTED, an empty string, or model rambling — fails open to
// sending. Kept callable as the documented fallback path used when the
// GROUNDING_RISK_TIERS_ENABLED kill switch is OFF (rollout can restore the
// exact pre-U7 fail-open behavior instantly, no redeploy).
export function parseHandoffGroundingVerdict(raw: string): "supported" | "unsupported" {
  return /\bUNSUPPORTED\b/i.test(raw ?? "") ? "unsupported" : "supported";
}

// ── U7: risk-tier grounding (R18/R19/R21) ─────────────────────────────────────

export type GroundingVerdict = "supported" | "unsupported" | "indeterminate";

// Typed, STRICT verdict parse. Unlike the legacy parse above, garbage, empty
// output, a timeout, or model rambling is `indeterminate` — never silently
// `supported`. The gate then decides by risk tier: high-risk indeterminate
// fails CLOSED to deterministic neutral copy; low-risk keeps the documented
// fail-open fallback. (\bSUPPORTED\b cannot match inside "UNSUPPORTED" — no
// word boundary before the S.)
export function parseGroundingVerdictTyped(raw: unknown): GroundingVerdict {
  const s = typeof raw === "string" ? raw : "";
  if (/\bUNSUPPORTED\b/i.test(s)) return "unsupported";
  if (/\bSUPPORTED\b/i.test(s)) return "supported";
  return "indeterminate";
}

// Kill switch for the risk-tier gate. Default ON (absent = on); set
// GROUNDING_RISK_TIERS_ENABLED=false to fall back to the pre-U7 detector +
// fail-open verdict path instantly without a redeploy. Same style as
// CARA_CONFIDENCE_HANDOFF above / multiRecipientScopingEnabled.
export function isRiskTierGroundingEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.GROUNDING_RISK_TIERS_ENABLED ?? "").trim().toLowerCase() !== "false";
}

// Deterministic category-specific neutral copy for HIGH-RISK claims whose
// verification came back indeterminate (garbage verdict, checker error, or
// timeout). Honest "let me double-check" in Evia's warm first-person voice —
// no invented facts, no punt to a "team" (that phrasing is reserved for the
// sanctioned HUMAN_HANDOFF_COPY above). These strings are deterministic safety
// copy: they must never themselves classify as grounding claims (tested), so
// the gate can't loop on its own output.
export type NeutralCopyCategory = "medical" | "identity" | "action" | "payment";

// Commitment-tracker rule: this copy must never promise a proactive follow-up
// (nothing records one and nobody is paged) — it invites the user to ask again
// instead.
export const GROUNDING_NEUTRAL_COPY: Record<NeutralCopyCategory, string> = {
  medical:
    "I want to be extra careful with health details, so let me double-check that before I say anything for certain. Ask me again in a little bit and I should have a solid answer for you. 💙",
  identity:
    "I want to make sure I have the right person and details before I confirm that — let me double-check. Ask me again in a little bit and I should have it sorted out.",
  action:
    "I don't want to tell you something's done unless I'm completely sure — let me verify it first. Check back with me in a little bit and I should know for certain.",
  payment:
    "Money details need to be exact, so let me double-check that before I confirm anything. Ask me again in a little bit and I'll make sure it's right.",
};

// Claim category → neutral-copy family. Medical outranks payment outranks
// action outranks identity when a draft carries several high-risk categories —
// health copy is the most conservative thing to say.
const NEUTRAL_COPY_FAMILY: Partial<Record<GroundingClaimCategory, NeutralCopyCategory>> = {
  medical_condition: "medical",
  allergy: "medical",
  medical_event: "medical",
  money_payment: "payment",
  action_authorization: "action",
  relationship_identity: "identity",
};

const NEUTRAL_COPY_PRIORITY: ReadonlyArray<NeutralCopyCategory> = ["medical", "payment", "action", "identity"];

const HUMAN_HOLD_CATEGORIES: ReadonlySet<GroundingClaimCategory> = new Set<GroundingClaimCategory>([
  "medical_condition", "allergy", "medical_event", "money_payment",
]);

/**
 * True when a draft's unbacked claims include a high-risk health or money claim — the only case that still hands off to a person.
 * An hourly rate is a price, not a payment: live 2026-12-11, "Show me my jobs" was handed to a teammate and the thread muted
 * because the listing quoted the post's own "$10/hr". An unbacked rate is rewritten from the evidence and re-checked instead.
 */
export function claimsNeedHumanHold(claims: ReadonlyArray<GroundingClaim>): boolean {
  return claims.some((c) => c.risk === "high" && HUMAN_HOLD_CATEGORIES.has(c.category) && !c.rateOnly);
}

/**
 * The reply for an unbacked, non-risky claim: honest, holds nothing, asks once. It must read right for a QUESTION as well as an
 * edit — live 2026-11-23 the founders asked "when does the shift end?" / "do I have a shift in progress?" and got "tell me once
 * more what you'd like me to change" three times in a row. It names no fact, so it can never be graded as a claim itself.
 */
export const GROUNDING_REASK_COPY =
  "I couldn't confirm that from your account just now, and I don't want to guess. Could you ask it another way, or tell me who or which day you mean?";

export function neutralCopyForClaims(claims: ReadonlyArray<GroundingClaim>): string | null {
  const families = new Set<NeutralCopyCategory>();
  for (const claim of claims) {
    if (claim.risk !== "high") continue;
    const family = NEUTRAL_COPY_FAMILY[claim.category];
    if (family) families.add(family);
  }
  for (const family of NEUTRAL_COPY_PRIORITY) {
    if (families.has(family)) return GROUNDING_NEUTRAL_COPY[family];
  }
  return null;
}

// Pure gate decision for a claim-bearing draft, given the typed verdict:
//   unsupported            → handoff   (the true invented-fact case — existing
//                                       behavior: HUMAN_HANDOFF_COPY + hold)
//   supported              → send      (grounded claims pass unchanged)
//   indeterminate + high   → neutralize (fail CLOSED to deterministic
//                                        category-specific neutral copy; a
//                                        checker outage must not ship an
//                                        unverifiable medical/identity/action/
//                                        payment claim — and must not page a
//                                        human either)
//   indeterminate + low    → send      (DOCUMENTED FALLBACK: pre-U7 fail-open
//                                       behavior preserved — the downside is a
//                                       possibly-wrong schedule/availability/
//                                       age/location detail, logged for tuning,
//                                       never a stranded thread)
// With the kill switch off the caller never reaches indeterminate (legacy
// parse maps garbage → supported), but resolve defensively to "send" anyway.
export type GroundingGateAction = "send" | "neutralize" | "handoff" | "reask";

// 2026-09-27 (live, both sides): "accept" / "Yes confirm" replies got the
// "looping in a teammate" hold even though the accept tool had SUCCEEDED
// (caregiver) or had honestly FAILED and the draft said so (family). The LLM
// verifier graded those drafts "unsupported" — but this turn's own tool
// results are the ground truth: an action that completed supports the claim
// by construction, and an error the model reports is not an invented fact.
// The verifier only decides turns that ran no action and hit no error (pure
// reads, where embellishing past a lookup is the real risk).
export function groundingOverrideForTurn(args: { actionCompleted: boolean; toolErrors: number }): "supported" | null {
  if (args.actionCompleted) return "supported";
  if (args.toolErrors > 0) return "supported";
  return null;
}

export function resolveGroundingGateAction(args: {
  verdict: GroundingVerdict;
  claims: ReadonlyArray<GroundingClaim>;
  riskTiersEnabled: boolean;
}): GroundingGateAction {
  // An unbacked claim holds the thread for a human ONLY when it is a risky one (a health detail or money). Everything else
  // (live 2026-11-18, founders: "add another person to the care plan" → "looping in a teammate") gets a short re-ask that
  // keeps the conversation going — a person is never silenced over a care plan edit.
  if (args.verdict === "unsupported") return claimsNeedHumanHold(args.claims) ? "handoff" : "reask";
  if (args.verdict === "supported") return "send";
  if (args.riskTiersEnabled && neutralCopyForClaims(args.claims)) return "neutralize";
  return "send";
}

// Is this session currently in an active (non-expired) human hold?
export function isHandoffActive(
  session: Record<string, unknown> | undefined,
  nowMs: number,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!session || session.handedToHuman !== true) return false;
  const atRaw = session.handedToHumanAt;
  const at = typeof atRaw === "string" ? Date.parse(atRaw) : typeof atRaw === "number" ? atRaw : NaN;
  if (!Number.isFinite(at)) return false; // no/garbled timestamp → treat as expired (fail-open to answering)
  return nowMs - at < handoffTtlMs(env);
}


// ── Closed handoffs must not steer later turns (2026-11-14, live text test) ──────────────────────
// After "I'm looping in a teammate" the next four requests each made the model call contact_support again ("I've got
// this to a person") and re-muted the thread, even with every hold flag cleared: its own earlier hand-off replies,
// sitting in the recent history, read as "this conversation belongs to the team". The history the model sees keeps the
// person's messages but swaps each of Evia's hand-off replies for a neutral marker, so the next request is answered as
// the new request it is.
export const CLOSED_HANDOFF_MARKER =
  "[Earlier, a request in this conversation was passed to the team and that is closed. Answer the next message as a new request.]";

const HANDOFF_REPLY_PATTERN =
  /looping in a teammate|passed that along|(?:got|have) this to a person|message to the team|the team (?:has it|will reply|'ll reply)|they['\u2019]?ll reply here by text|team will reply here/i;

export function neutralizeHandoffTurns<T extends { role: string; content: string }>(messages: T[]): T[] {
  return messages.map((m) =>
    m.role === "assistant" && HANDOFF_REPLY_PATTERN.test(m.content) ? { ...m, content: CLOSED_HANDOFF_MARKER } : m,
  );
}
