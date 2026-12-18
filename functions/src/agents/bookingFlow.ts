// Scripted, step-by-step booking flow — mirrors jobPostingFlow.ts's pattern
// (session-state field machine, one question per turn, isQuestionOrOther
// guard, parseWithClaude extraction with re-ask-never-silently-default,
// ending in a structured recap + explicit YES/NO/edit — see handleBkConfirm).
// Built 2026-09-13 after a live SMS test stalled: request_booking was only
// ever collected ad hoc inside the general qaAgent loop, so a mid-collection
// reply (e.g. "are you there") was exposed to intent-classification
// misfires (FACT_CORRECTION) instead of being captured deterministically,
// and there was no structured recap matching the website's own "Send
// Booking Request" review modal (components/client/PostsPage.tsx,
// handleSendBooking) — including that modal's own Edit affordance, which
// this flow's bk_confirm step mirrors by classifying a correction
// ("actually make it $28/hr") as its own action rather than only YES/NO.
//
// Ask/show order matches the modal's own top-to-bottom section order
// (Caregiver → Rate & Payment → Schedule → Care Recipients → Care Plan
// Details → Lifestyle & Preferences → Care Location → Emergency Contact →
// Message): Care Recipients/Care Plan Details/Lifestyle/Emergency Contact are
// never their own question (pre-filled from the care plan, same as the
// site) — only Rate & Payment, Schedule, and (when ambiguous) Care Location
// are asked, in that order, then the final recap lists every section.
//
// Deliberately requires a real starting schedule (days/times) — the site can
// send with schedule totally unset ("Ongoing"), but over SMS a booking with
// no days/times has nothing for the family to confirm. Fully-open bookings
// are a known, out-of-scope gap for a later pass.
//
// 2026-09-17: the YES commit is the website's own Send Booking write
// (bookingSend.ts) — one booking_requests doc in the site's shape, plus the
// same hire_decisions / job_applications side effects. The former Evia-only
// pipeline (agent_tasks staging → executeBookings → caregiver YES/NO shift
// offer → writeConfirmedShifts) is gone; the caregiver accepts on the site
// and shiftGenerator.ts's onBookingAccepted creates the shifts, exactly as
// for a web-sent request.
import { flowParseCall, flowAnswerCall } from "./flowModelCall";
import { CARE_PROVIDER_TERM_RULE } from "./terminology";
import * as admin from "firebase-admin";
import { hasBlocked, CONTACT_UNAVAILABLE_TEXT } from "../utils/contactBlocks";
import { sendMessage, AgentSession } from "../linq/client";
import { reaskOnce } from "./reask";
import { enforceClientGate } from "./clientAccessGate";
import { generateCaraMessage } from "../utils/caraMessage";
import { caraOutputGuardEnabled } from "../config/featureFlags";
import { guardModelOutput, ANTI_INVENTION_CLAUSE } from "../safety/outputGuard";
import { todayForModel, businessTodayStr, formatHHMMForDisplay as formatTimeForDisplay, formatDateForDisplay, parseScheduledTimeMs, formatInterviewTimeShort } from "../utils/scheduledTime";
import { logAudit } from "../observability/auditLog";
import { normalizeCareNeeds, CANONICAL_CARE_CATEGORIES } from "../utils/careNeedCategories";
import { normDay, nextOccurrenceOnOrAfter } from "../scheduled/shiftGenerator";
import { isBackOutRequest, isBareDecline, TRIVIAL_CONFIRM_WORDS, bareNumberPick } from "./stepHandler";
import {
  bookingTimeToMinutes, resolveInterviewLinkage, resolveBookingCaregiverName,
  resolveCareLocation, formatCareLocationOptions, listCareLocationOptions, resolveRecipientAttribution,
  resolveEmergencyContact, resolveTopLevelCareNeedsAndLifestyle, enrichRecipientAgeRelationship,
  listRecipientOptions, findSendBookingEligibleInterviews, type LocationOption, type RecipientOption,
  type SendBookingEligibleInterview,
} from "./bookingResolution";
import { SERVICE_FEE_PERCENT_LABEL } from "../billing/config";
import { billedHourly } from "./caregiverProfilePage";
import { isMedicationInstruction, MEDICATION_INSTRUCTION_MESSAGE } from "../utils/medicationInstruction";

const db = admin.firestore();

// ── Session data shape ────────────────────────────────────────────────────────

export interface BookingFlowData {
  // Required from bk_ask_rate onward. While bookingFlowStep === "bk_ask_interview"
  // and no caregiver was named yet (options may span several caregivers),
  // these are placeholder "" — always resolved (to the picked option's own
  // caregiverId/caregiverName) before advancing past that step.
  caregiverId: string;
  caregiverName: string;
  interviewId?: string;
  // Populated when start_booking_flow was called with no interviewId and
  // there are 2+ interviews eligible for a fresh booking — scoped to one
  // caregiver if the family named one, or across ALL of the client's
  // caregivers otherwise (matches the site's own per-row "Send Booking" —
  // see findSendBookingEligibleInterviews). Never populated (and
  // bk_ask_interview never reached) when there's exactly 1 eligible
  // interview (auto-links with nothing to ask) — and there is NO path that
  // proceeds with 0 eligible interviews: the site itself never shows a
  // "Send Booking" button without a completed interview behind it, so Evia
  // doesn't invent one either (see startBookingFlow's 0-eligible branch).
  interviewOptions?: SendBookingEligibleInterview[];
  jobId?: string;
  jobTitle?: string;
  applicationId?: string;
  jobPostRate?: number;
  jobPostDays?: string[];
  /** The site's "Ongoing · No schedule set" state: sent with no days/times, added later on Care Requests. */
  noSchedule?: boolean;
  jobPostEndDate?: string;
  hourlyRate?: number;
  // 2026-09-14: unified to match the site's OWN single schedule model
  // exactly (its "Send Booking Request" modal never distinguishes
  // "recurring" from "one-off" — it always just has day-of-week chips, a
  // start date, and an Ongoing checkbox or a set end date; even a single
  // one-time visit is "days=[Fri], startDate=endDate=that Friday,
  // ongoing=false"). Evia previously forked into a separate "one_off" shape
  // (a raw dates[] list, no startDate at all) — that false dichotomy is what
  // caused "recurring weekly" (confirming only the type) to get misread as
  // every day of the week, and the recurring path never asked for a start
  // date at all despite the site always having one.
  days?: string[];
  startDate?: string;
  // EACH day gets its own start/end (matches the site's per-day schedule
  // builder, dayShiftTimes) — never a single shared time silently applied,
  // even when there's only one day.
  dayTimes?: Record<string, { start: string; end: string }>;
  // Whether the arrangement is open-ended or has a set end date (matches
  // the site's own Ongoing checkbox / End date pair) — always asked,
  // regardless of how many days were picked, same as the site.
  ongoing?: boolean;
  scheduleEndDate?: string;
  careLocation?: string;
  careLocationOptions?: LocationOption[];
  recipientName?: string;
  recipientKey?: string;
  recipientResolved?: "named" | "defaulted_all";
  careRecipients?: Array<Record<string, unknown>>;
  recipientOptions?: RecipientOption[];
  topLevelCareNeeds?: string[];
  lifestylePreferences?: string[];
  emergencyContact?: { name: string; phone: string; relationship?: string };
  // Optional note to the caregiver (matches the site's "Message to
  // {caregiver}" textarea) — never asked as its own question, only offered
  // in the recap and set via an edit at bk_confirm, same as the site never
  // forcing it.
  message?: string;
  // Resend (2026-09-16): set when this flow was opened from the site's
  // "Resend" row — the cancelled/declined booking_requests doc being resent.
  // The commit then UPDATES that same doc back to pending (the site's
  // handleSendBooking isResend branch) instead of creating a new one.
  resendBookingRequestId?: string;
  // Set when the family leaves bk_confirm to change ONE thing (rate,
  // schedule, location). The step that would normally move forward returns
  // to the recap instead — the site's Edit button edits a section in place;
  // it never restarts the whole questionnaire (2026-09-17, live-caught:
  // "change the rate" on a resend walked back through days/times/…).
  editingFromConfirm?: boolean;
  // Populated while bookingFlowStep === "bk_ask_resend" and 2+ requests
  // could be resent (each Resend row on the site is one of these).
  resendOptions?: ResendOption[];
}

export interface ResendOption {
  id: string;
  caregiverId: string;
  caregiverName: string;
  jobTitle?: string;
  // "Visit cancelled" / "Caregiver declined" — the site's own row label.
  statusLabel: string;
  // The interview the request followed ("Sun, Sep 13 9:00 AM"), when known.
  whenLabel?: string;
}

const BK_DIDNT_CATCH = "Sorry, I'm not sure I followed.";

async function parseWithClaude(prompt: string, userText: string): Promise<string> {
  try {
    const parsed = await flowParseCall(prompt + "\nReply with ONLY the requested value or format — no explanation, no extra text, no questions. Never invent information the user's message doesn't contain.", userText, 200);
    if (parsed) {
      const guard = caraOutputGuardEnabled() ? guardModelOutput(parsed) : { ok: true as const };
      if (!guard.ok) {
        console.warn("[bookingFlow] parseWithClaude: output guard rejected model response", { rawLength: parsed.length });
        return "__parse_error__";
      }
    }
    return parsed;
  } catch (err) {
    console.error("[bookingFlow] parseWithClaude: Anthropic call threw", err);
    return "__parse_error__";
  }
}

function parseJsonLoose(raw: string, where: string): any | null {
  const stripped = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  try {
    return JSON.parse(stripped);
  } catch {
    console.warn(`[bookingFlow] ${where}: JSON.parse failed on model output`, { raw: raw.slice(0, 300) });
    return null;
  }
}

async function isQuestionOrOther(text: string, currentQuestion: string): Promise<boolean> {
  const result = await parseWithClaude(
    `The question RosalyCares just asked the family was: "${currentQuestion}"\n\n` +
    "Reply NO if the family's message is ANY attempt — even a single word, a bare number, or a short/partial/vague one — " +
    "to address that specific question. A vague or incomplete attempt still counts as a direct answer. " +
    "Reply YES only if the message is a genuine question, or a comment that does not attempt to address what was asked at all. " +
    "Only reply YES or NO.",
    text
  );
  return result.toUpperCase().startsWith("Y");
}

const BK_MIDFLOW_FALLBACK = "Good question — I don't want to guess on that one.";

async function answerQuestionMidFlow(text: string, caregiverName?: string): Promise<string> {
  // 2026-09-08-pattern (same fix already applied to jobPostingFlow.ts/
  // modifyScheduleFlow.ts): this sees ONLY the current message, never the
  // rest of the conversation — including anything Evia herself said earlier.
  // Must never claim something was/wasn't mentioned before, and must not
  // force an out-of-scope question into booking terms.
  const answer = await flowAnswerCall(CARE_PROVIDER_TERM_RULE + " " + "You are Rosaly, a care coordinator helping a family send a booking request" +
      (caregiverName ? ` to a care provider named ${caregiverName}` : "") +
      ". You see ONLY this one message, not the rest of the conversation — including anything " +
      "RosalyCares herself said earlier. NEVER claim something was or wasn't mentioned before; you cannot know that. " +
      "If the message is clearly about something OTHER than finishing this booking — a different topic entirely " +
      "(an interview, a different booking, billing, a job post) — do not try to answer it or guess what it's " +
      "about. Instead say plainly that it'll have to wait, e.g. \"That sounds like something else — let's finish " +
      "this first, and I'll help with that right after.\" Otherwise answer their actual question about this " +
      "booking briefly (1–2 sentences). Be warm and helpful. NEVER write out a URL or web address, and never " +
      "claim you just sent, resent, or will send a link. " + ANTI_INVENTION_CLAUSE, text, 100);
  if (answer && caraOutputGuardEnabled() && !guardModelOutput(answer).ok) return BK_MIDFLOW_FALLBACK;
  return answer;
}

async function getFlowData(phone: string): Promise<BookingFlowData> {
  const snap = await db.collection("agent_sessions").doc(phone).get();
  return (snap.data()?.bookingFlowData ?? {}) as BookingFlowData;
}

async function mergeFlowData(phone: string, data: Partial<BookingFlowData>): Promise<void> {
  const snap = await db.collection("agent_sessions").doc(phone).get();
  const existing = (snap.data()?.bookingFlowData ?? {}) as BookingFlowData;
  await db.collection("agent_sessions").doc(phone).update({
    bookingFlowData: { ...existing, ...data },
  });
}

async function updateStep(phone: string, step: string): Promise<void> {
  await db.collection("agent_sessions").doc(phone).update({ bookingFlowStep: step });
}

async function clearFlow(phone: string): Promise<void> {
  await db.collection("agent_sessions").doc(phone).update({
    bookingFlowStep: admin.firestore.FieldValue.delete(),
    bookingFlowData: admin.firestore.FieldValue.delete(),
    stateExpiresAt:  admin.firestore.FieldValue.delete(),
  });
}

// 2026-09-13: every step below used to only recognize a cancel at the FINAL
// bk_confirm step (its own YES/NO/edit classification) — anywhere earlier,
// "never mind"/"cancel this" fell through isQuestionOrOther as an off-topic
// aside, got a brief reply, and the SAME question just re-asked itself next
// turn, with no way to actually leave. Checked FIRST in every handler below,
// ahead of isQuestionOrOther, using the same shared classifier interviewFlow.
// ts/jobPostingFlow.ts were already given this same fix with.
async function handleBookingBackOut(phone: string, chatId: string, session: AgentSession): Promise<void> {
  await clearFlow(phone);
  await sendMessage(chatId, await generateCaraMessage({
    audience: "family",
    language: (session as any)?.preferredLanguage === "es" ? "es" : "en",
    context: "The family decided not to send the booking request after all. Warmly confirm nothing was sent, and let them know you're here whenever they're ready.",
    fallback: "No problem, I haven't sent anything. Let me know whenever you're ready.",
    maxTokens: 70,
  }));
}

// 2026-09-13 (live-caught): "on the site I can see it and know which one
// I'm clicking to send booking for" — clicking Send Booking on a specific
// interview row makes the context unambiguous there; naming only the
// caregiver here left the family with no equivalent upfront signal for
// WHICH interview/job post this follows. Named in the very first message
// now, not just (as of the fix right below this) the final recap.
function openingLine(caregiverName: string, jobTitle?: string): string {
  return jobTitle
    ? `Let's get a booking request over to ${caregiverName}, following ${jobTitle}!`
    : `Let's get a booking request over to ${caregiverName}!`;
}

// ── Step: which interview (only asked when 2+ eligible) ─────────────────────

function INTERVIEW_PICK_QUESTION(options: SendBookingEligibleInterview[]): string {
  const lines = options.map((o, i) =>
    `${i + 1}. ${o.caregiverName}${o.jobTitle ? ` — ${o.jobTitle}` : ""} (${o.scheduledLabel})`
  );
  return `Which interview is this booking for?\n\n${lines.join("\n")}`;
}

async function handleBkAskInterview(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const data = await getFlowData(phone);
  const options = data.interviewOptions ?? [];
  const question = INTERVIEW_PICK_QUESTION(options);
  let idx = bareNumberPick(text, options.length);
  if (idx === null) {
    if (await isBackOutRequest(text, question)) return handleBookingBackOut(phone, chatId, session);
    if (await isQuestionOrOther(text, question)) {
      await sendMessage(chatId, await answerQuestionMidFlow(text));
      await sendMessage(chatId, question);
      return;
    }
    const raw = await parseWithClaude(
      `The family is picking which of ${options.length} interviews this booking follows. Return ONLY the number ` +
      "(1-based) they picked, or \"0\" if the message doesn't clearly pick one. Never guess.",
      text
    );
    idx = parseInt(raw.trim(), 10);
    if (isNaN(idx) || idx < 1 || idx > options.length) {
      await reaskOnce(chatId, BK_DIDNT_CATCH, question);
      return;
    }
  }
  const chosen = options[idx - 1];
  const clientId = session.userId as string | undefined;
  const linkage = clientId ? await resolveInterviewLinkage(clientId, chosen.caregiverId, chosen.id) : {};
  await mergeFlowData(phone, {
    caregiverId:   chosen.caregiverId,
    caregiverName: chosen.caregiverName,
    interviewId:   chosen.id,
    ...(linkage.jobId ? { jobId: linkage.jobId } : {}),
    ...(linkage.jobTitle ? { jobTitle: linkage.jobTitle } : {}),
    ...(linkage.applicationId ? { applicationId: linkage.applicationId } : {}),
    ...(linkage.jobPostRate !== undefined ? { jobPostRate: linkage.jobPostRate } : {}),
    ...(linkage.jobPostSchedule?.daysOfWeek?.length ? { jobPostDays: linkage.jobPostSchedule.daysOfWeek } : {}),
    ...(linkage.jobPostSchedule?.endDate ? { jobPostEndDate: linkage.jobPostSchedule.endDate } : {}),
  });
  const updated = await getFlowData(phone);
  // Same recipients-ambiguity check every other path into rate goes through
  // (2026-09-14 fix: this used to skip straight to advanceToRate, bypassing
  // bk_confirm_recipients entirely for the one path that resolves the
  // caregiver from a pick instead of from an already-known caregiverId).
  if (clientId) return resolveRecipientsAndAdvance(phone, chatId, session, clientId, updated);
  await advanceToRate(phone, chatId, updated);
}

// Resolves recipients/emergency contact for a caregiver+interview that's
// already settled (either passed in directly, auto-linked from exactly one
// eligible interview, or just picked from 2+), then either asks the upfront
// recipients-confirm question (when the default is genuinely ambiguous) or
// goes straight to the rate question — same branch, one shared home, so
// every entry path into the flow gets identical treatment.
async function resolveRecipientsAndAdvance(
  phone: string, chatId: string, session: AgentSession, clientId: string, base: BookingFlowData,
): Promise<void> {
  const recipientAttribution = await resolveRecipientAttribution(clientId, undefined, undefined);
  const emergencyContact = await resolveEmergencyContact(clientId);
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const data: BookingFlowData = {
    ...base,
    ...(recipientAttribution.recipientName ? { recipientName: recipientAttribution.recipientName } : {}),
    ...(recipientAttribution.recipientKey ? { recipientKey: recipientAttribution.recipientKey } : {}),
    ...(recipientAttribution.recipientResolved ? { recipientResolved: recipientAttribution.recipientResolved } : {}),
    ...(recipientAttribution.careRecipients ? { careRecipients: recipientAttribution.careRecipients } : {}),
    ...(emergencyContact ? { emergencyContact } : {}),
  };

  // 2026-09-13 (live-caught): the site's own job_posts doc only ever records
  // a recipientsCount NUMBER, never which specific household member a given
  // posting/interview was actually for — so "defaulted_all" (every recipient
  // ever mentioned across this account's job posts) is genuinely the best
  // available default, matching the site's own pre-selected-all checkboxes.
  // But silently defaulting and only surfacing it in the FINAL recap left
  // the family with no idea upfront who a booking actually covers until
  // they'd already answered rate/schedule/location — confirmed live: two
  // unrelated names (another job post's recipient, the account holder's own
  // onboarding self-entry) got swept into a booking meant for one person.
  // Ask upfront, right away, whenever the default is genuinely ambiguous
  // (2+ recipients and none explicitly named) — one number/name reply either
  // confirms or narrows it before anything else is asked.
  const recipients = data.careRecipients ?? [];
  if (data.recipientResolved === "defaulted_all" && recipients.length > 1) {
    await db.collection("agent_sessions").doc(phone).update({
      bookingFlowStep: "bk_confirm_recipients",
      bookingFlowData: data,
      stateExpiresAt:  expiresAt,
    });
    const names = recipients.map((r) => String(r.name ?? "")).filter(Boolean);
    await sendMessage(chatId, `${openingLine(data.caregiverName, data.jobTitle)}\n\n${RECIPIENTS_CONFIRM_QUESTION(names)}`);
    return;
  }

  await db.collection("agent_sessions").doc(phone).update({
    bookingFlowStep: "bk_ask_rate",
    bookingFlowData: data,
    stateExpiresAt:  expiresAt,
  });

  // Rate is ALWAYS asked explicitly, matching the site's own "RATE & PAYMENT
  // — Required" — the modal never treats a job post's listed rate as
  // already-agreed; the field shows Required (empty) regardless. A known
  // job-post rate is offered as a suggestion in the question, never silently
  // assumed.
  // Single combined message — two separate sendMessage calls here used to
  // occasionally arrive out of order relative to the model's own trailing
  // turn reply (a live-caught delivery race, 2026-09-13), reading as
  // confusing/backwards. One atomic send removes that risk entirely.
  await sendMessage(chatId, `${openingLine(data.caregiverName, data.jobTitle)}\n\n${RATE_QUESTION(data.jobPostRate)}`);
}

// ── Resend (the site's "Resend" row on Care Requests > Interviews) ──────────
// PostsPage.tsx: a row whose latest booking_requests doc for that caregiver+
// job/interview is 'declined' or 'cancelled' shows "Visit cancelled" /
// "Caregiver declined" + Resend. Clicking it opens the SAME booking modal,
// pre-filled from that request, titled "Resend Booking Request"; submit
// updates the SAME doc (status back to 'pending', isResend: true). This is
// that, over SMS: pre-filled recap → the family edits anything they like →
// YES → the same update. Replaces manage_booking's old blind status flip.

const DAY_ABBR_TO_FULL: Record<string, string> = {
  Sun: "Sunday", Mon: "Monday", Tue: "Tuesday", Wed: "Wednesday", Thu: "Thursday", Fri: "Friday", Sat: "Saturday",
};
const DAY_ORDER = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function stampMs(v: unknown): number {
  if (!v) return 0;
  if (typeof v === "string") { const ms = Date.parse(v); return Number.isFinite(ms) ? ms : 0; }
  const anyV = v as { toMillis?: () => number; seconds?: number };
  if (typeof anyV.toMillis === "function") return anyV.toMillis();
  if (typeof anyV.seconds === "number") return anyV.seconds * 1000;
  return 0;
}

// The site's own Resend eligibility: group this client's requests the way
// PostsPage keys them (caregiverId + jobId-or-interviewId) and keep the
// LATEST per key only when it is declined/cancelled — a newer pending or
// accepted request for the same pairing hides the Resend button.
export async function findResendableBookingRequests(clientId: string, caregiverId?: string): Promise<ResendOption[]> {
  const snap = await db.collection("booking_requests").where("clientId", "==", clientId).get();
  const latestByKey = new Map<string, { id: string; data: Record<string, unknown>; ms: number }>();
  for (const d of snap.docs) {
    const r = d.data() as Record<string, unknown>;
    if (caregiverId && r.caregiverId !== caregiverId) continue;
    const key = `${r.caregiverId ?? ""}_${r.jobId ?? r.interviewId ?? d.id}`;
    const ms = Math.max(stampMs(r.updatedAt), stampMs(r.createdAt));
    const cur = latestByKey.get(key);
    if (!cur || ms > cur.ms) latestByKey.set(key, { id: d.id, data: r, ms });
  }
  const out: ResendOption[] = [];
  for (const { id, data, ms } of [...latestByKey.values()].sort((a, b) => b.ms - a.ms)) {
    if (data.status !== "declined" && data.status !== "cancelled") continue;
    let whenLabel: string | undefined;
    if (typeof data.interviewId === "string" && data.interviewId) {
      const iv = (await db.collection("video_interviews").doc(data.interviewId).get().catch(() => null))?.data();
      const at = typeof iv?.scheduledTime === "string" ? parseScheduledTimeMs(iv.scheduledTime) : NaN;
      if (Number.isFinite(at)) whenLabel = formatInterviewTimeShort(at);
    }
    out.push({
      id,
      caregiverId: String(data.caregiverId ?? ""),
      caregiverName: String(data.caregiverName ?? "your care provider"),
      ...(data.jobTitle ? { jobTitle: String(data.jobTitle) } : {}),
      statusLabel: data.status === "cancelled" ? "Visit cancelled" : "Care Provider declined",
      ...(whenLabel ? { whenLabel } : {}),
    });
    void ms;
  }
  return out;
}

function RESEND_PICK_QUESTION(options: ResendOption[]): string {
  const lines = options.map((o, i) =>
    `${i + 1}. ${o.caregiverName}${o.jobTitle ? ` — ${o.jobTitle}` : ""}${o.whenLabel ? ` (${o.whenLabel})` : ""} — ${o.statusLabel}`
  );
  return `Which booking request would you like to resend?\n\n${lines.join("\n")}\n\nJust tell me the number.`;
}

// Pre-fill the flow from the existing request exactly as the site pre-fills
// its modal, then go straight to the recap (the modal opens on the review).
async function seedResendAndRecap(
  phone: string, chatId: string, clientId: string, bookingRequestId: string,
): Promise<{ started: boolean; reason?: string }> {
  const snap = await db.collection("booking_requests").doc(bookingRequestId).get();
  const r = snap.data() as Record<string, unknown> | undefined;
  if (!r || r.clientId !== clientId) {
    await sendMessage(chatId, "I couldn't find that booking request to resend. Check your Care Requests page and try again.");
    return { started: false, reason: "not_found" };
  }
  if (r.status !== "declined" && r.status !== "cancelled") {
    await sendMessage(chatId, r.status === "pending"
      ? "That booking request is already pending with the care provider — nothing to resend."
      : "That booking request isn't cancelled or declined, so there's nothing to resend.");
    return { started: false, reason: "not_resendable" };
  }
  const schedule = (r.schedule ?? {}) as Record<string, unknown>;
  const dst = (schedule.dayShiftTimes ?? {}) as Record<string, Array<{ start?: string; end?: string }> | { start?: string; end?: string }>;
  const dayTimes: Record<string, { start: string; end: string }> = {};
  for (const [abbr, blocks] of Object.entries(dst)) {
    const first = Array.isArray(blocks) ? blocks[0] : blocks;
    const full = DAY_ABBR_TO_FULL[normDay(abbr)] ?? abbr;
    if (first?.start && first?.end) dayTimes[full] = { start: String(first.start), end: String(first.end) };
  }
  const days = Object.keys(dayTimes).length
    ? Object.keys(dayTimes)
    : (Array.isArray(schedule.days) ? (schedule.days as string[]).map((d) => DAY_ABBR_TO_FULL[normDay(d)] ?? d) : []);
  const ec = r.emergencyContact as { name?: string; phone?: string; relationship?: string } | null | undefined;
  const data: BookingFlowData = {
    caregiverId:   String(r.caregiverId ?? ""),
    caregiverName: String(r.caregiverName ?? "your care provider"),
    ...(r.interviewId ? { interviewId: String(r.interviewId) } : {}),
    ...(r.jobId ? { jobId: String(r.jobId) } : {}),
    ...(r.jobTitle ? { jobTitle: String(r.jobTitle) } : {}),
    ...(typeof r.rate === "number" ? { hourlyRate: r.rate } : {}),
    days,
    dayTimes,
    ...(typeof schedule.startDate === "string"
      ? { startDate: schedule.startDate >= businessTodayStr()
            ? schedule.startDate
            : (nextScheduleDate(businessTodayStr(), days) ?? undefined) }
      : {}),
    ongoing: schedule.ongoing === true,
    ...(typeof schedule.endDate === "string" ? { scheduleEndDate: schedule.endDate } : {}),
    ...(typeof r.address === "string" && r.address ? { careLocation: r.address } : {}),
    ...(Array.isArray(r.careRecipients) ? { careRecipients: r.careRecipients as Array<Record<string, unknown>> } : {}),
    ...(Array.isArray(r.careNeeds) ? { topLevelCareNeeds: r.careNeeds as string[] } : {}),
    ...(Array.isArray(r.lifestylePreferences) ? { lifestylePreferences: r.lifestylePreferences as string[] } : {}),
    ...(ec?.phone ? { emergencyContact: { name: ec.name ?? "", phone: ec.phone, ...(ec.relationship ? { relationship: ec.relationship } : {}) } } : {}),
    ...(typeof r.seniorName === "string" && r.seniorName ? { recipientName: r.seniorName } : {}),
    ...(typeof r.recipientKey === "string" && r.recipientKey ? { recipientKey: r.recipientKey } : {}),
    ...(typeof r.notes === "string" && r.notes.trim() ? { message: r.notes.trim() } : {}),
    resendBookingRequestId: bookingRequestId,
  };
  await db.collection("agent_sessions").doc(phone).update({
    bookingFlowStep: "bk_confirm",
    bookingFlowData: data,
    stateExpiresAt:  new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });
  await sendMessage(chatId,
    `Let's resend your booking request to ${data.caregiverName} — here's what was in it. You can change anything before it goes.\n\n` +
    buildBookingRecap(data));
  return { started: true };
}

export async function startResendBookingFlow(
  phone: string, chatId: string, session: AgentSession,
  args: { caregiverId?: string; bookingRequestId?: string } = {},
): Promise<{ started: boolean; reason?: string }> {
  const clientId = session.userId as string | undefined;
  if (!clientId) {
    await sendMessage(chatId, "I couldn't find your account to look up that booking. Please try again.");
    return { started: false, reason: "no_client_id" };
  }
  // PostsPage.tsx: the Resend button runs gate('booking', caregiverName).
  if (await enforceClientGate(phone, chatId, clientId, "booking")) return { started: false, reason: "gated" };
  if (args.bookingRequestId) return seedResendAndRecap(phone, chatId, clientId, args.bookingRequestId);

  const options = await findResendableBookingRequests(clientId, args.caregiverId);
  if (options.length === 0) {
    let who = "";
    if (args.caregiverId) {
      const nameRes = await resolveBookingCaregiverName(args.caregiverId);
      if (nameRes.ok) who = ` to ${nameRes.caregiverName}`;
    }
    await sendMessage(chatId,
      `I don't see a cancelled or declined booking request${who} to resend — Resend only appears on those. ` +
      `If you'd like, I can send a fresh booking request instead.`);
    return { started: false, reason: "no_resendable" };
  }
  if (options.length === 1) return seedResendAndRecap(phone, chatId, clientId, options[0].id);

  await db.collection("agent_sessions").doc(phone).update({
    bookingFlowStep: "bk_ask_resend",
    bookingFlowData: { caregiverId: "", caregiverName: "", resendOptions: options } as BookingFlowData,
    stateExpiresAt:  new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  });
  await sendMessage(chatId, RESEND_PICK_QUESTION(options));
  return { started: true };
}

async function handleBkAskResend(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const data = await getFlowData(phone);
  const options = data.resendOptions ?? [];
  const question = RESEND_PICK_QUESTION(options);
  let idx = bareNumberPick(text, options.length);
  if (idx === null) {
    if (await isBackOutRequest(text, question)) return handleBookingBackOut(phone, chatId, session);
    if (await isQuestionOrOther(text, question)) {
      await sendMessage(chatId, await answerQuestionMidFlow(text));
      await sendMessage(chatId, question);
      return;
    }
    const raw = await parseWithClaude(
      `The family is picking which of ${options.length} booking requests to resend. Return ONLY the number ` +
      "(1-based) they picked, or \"0\" if the message doesn't clearly pick one. Never guess.",
      text
    );
    idx = parseInt(raw.trim(), 10);
    if (isNaN(idx) || idx < 1 || idx > options.length) {
      await reaskOnce(chatId, BK_DIDNT_CATCH, question);
      return;
    }
  }
  const clientId = session.userId as string | undefined;
  if (!clientId) return handleBookingBackOut(phone, chatId, session);
  await seedResendAndRecap(phone, chatId, clientId, options[idx - 1].id);
}

// The site's handleSendBooking isResend branch: the SAME doc, the full
// bookingData rebuilt from the (possibly edited) review, status back to
// 'pending', isResend: true. No hire_decisions / job_applications side
// effects — the site only does those on a fresh send.
async function commitResend(phone: string, chatId: string, session: AgentSession, data: BookingFlowData): Promise<void> {
  const clientId = session.userId as string;
  const ref = db.collection("booking_requests").doc(data.resendBookingRequestId!);
  const snap = await ref.get();
  const existing = snap.data() as Record<string, unknown> | undefined;
  if (!existing || existing.clientId !== clientId) {
    await clearFlow(phone);
    await sendMessage(chatId, "I couldn't find that booking request anymore, so nothing was resent. Check your Care Requests page.");
    return;
  }
  // Fresh check: the family may have resent it (or the caregiver accepted
  // another request for the same pairing) on the site since the recap.
  if (existing.status !== "declined" && existing.status !== "cancelled") {
    await clearFlow(phone);
    await sendMessage(chatId, existing.status === "pending"
      ? `That request is already pending with ${data.caregiverName} — nothing to resend. It's on your My Bookings page, on the Requests tab.`
      : "That booking request isn't cancelled or declined anymore, so I didn't resend it — it's up to date on your Care Requests page.");
    return;
  }
  if (await hasBlocked(data.caregiverId, clientId)) {
    await clearFlow(phone);
    await sendMessage(chatId, `${CONTACT_UNAVAILABLE_TEXT} Your booking request wasn't sent.`);
    return;
  }
  const dayShiftTimes = Object.fromEntries(
    Object.entries(data.dayTimes ?? {}).map(([day, t]) => [normDay(day), [t]])
  );
  const scheduleDays = Object.keys(dayShiftTimes).sort((a, b) => DAY_ORDER.indexOf(a) - DAY_ORDER.indexOf(b));
  await ref.update({
    caregiverId:          data.caregiverId,
    caregiverName:        data.caregiverName,
    jobId:                data.jobId ?? null,
    jobTitle:             data.jobTitle ?? (existing.jobTitle ?? ""),
    address:              data.careLocation ?? (existing.address ?? ""),
    rate:                 data.hourlyRate ?? null,
    paymentMethod:        "credit",
    careNeeds:            data.topLevelCareNeeds ?? (existing.careNeeds ?? []),
    careRecipients:       data.careRecipients ?? (existing.careRecipients ?? []),
    lifestylePreferences: data.lifestylePreferences ?? (existing.lifestylePreferences ?? []),
    emergencyContact:     data.emergencyContact ?? null,
    schedule: {
      days:          scheduleDays.length ? scheduleDays : (data.jobPostDays ?? []).map(normDay),
      startDate:     data.startDate ?? null,
      endDate:       data.ongoing ? null : (data.scheduleEndDate ?? null),
      ongoing:       data.ongoing === true,
      dayShiftTimes,
    },
    notes:                data.message ?? null,
    interviewId:          data.interviewId ?? (existing.interviewId ?? null),
    status:               "pending",
    isResend:             true,
    // A site-originated request has no agentTaskId; drop a stale one so the
    // caregiver gets the site's own "resent" text from onBookingRequestWrite.
    agentTaskId:          admin.firestore.FieldValue.delete(),
    updatedAt:            admin.firestore.FieldValue.serverTimestamp(),
  });
  logAudit({
    eventType: "booking_resent", userId: clientId,
    data: { source: "bookingFlow:resend", bookingRequestId: data.resendBookingRequestId },
  }).catch(() => {});
  await clearFlow(phone);
  await sendMessage(chatId,
    `Resent — ${data.caregiverName} has your booking request again. Nothing is booked until they accept; ` +
    `I'll text you as soon as they respond. It's back on your My Bookings page, on the Requests tab too.`);
}

// ── Entry point ───────────────────────────────────────────────────────────────

export async function startBookingFlow(
  phone: string, chatId: string, session: AgentSession,
  args: { caregiverId?: string; interviewId?: string },
): Promise<{ started: boolean; reason?: string }> {
  const clientId = session.userId as string | undefined;
  if (!clientId) {
    await sendMessage(chatId, "I couldn't find your account to start this booking. Please try again.");
    return { started: false, reason: "no_client_id" };
  }
  // PostsPage.tsx / MyCareTeam.tsx: every Send Booking / Re-book button runs gate('booking', ...).
  if (await enforceClientGate(phone, chatId, clientId, "booking")) return { started: false, reason: "gated" };

  // Case A: the caller already resolved a specific interview (e.g. right
  // after a "strong" submit_interview_feedback result) — trust it directly,
  // no eligibility scan needed, since this IS the interview being discussed.
  if (args.interviewId) {
    const ivSnap = await db.collection("video_interviews").doc(args.interviewId).get();
    const iv = ivSnap.data();
    if (!iv || iv.clientId !== clientId) {
      await sendMessage(chatId, "I couldn't find that interview to book from. Who would you like to book?");
      return { started: false, reason: "interview_not_found" };
    }
    const caregiverId = args.caregiverId ?? (iv.caregiverId as string | undefined);
    if (!caregiverId) {
      await sendMessage(chatId, "I couldn't tell which care provider that interview was with. Who would you like to book?");
      return { started: false, reason: "caregiver_not_found" };
    }
    const nameRes = await resolveBookingCaregiverName(caregiverId);
    if (!nameRes.ok) {
      await sendMessage(chatId, "I couldn't find that care provider to book. Can you tell me who you'd like to book?");
      return { started: false, reason: "caregiver_not_found" };
    }
    const linkage = await resolveInterviewLinkage(clientId, caregiverId, args.interviewId);
    await resolveRecipientsAndAdvance(phone, chatId, session, clientId, {
      caregiverId, caregiverName: nameRes.caregiverName, interviewId: args.interviewId,
      ...(linkage.jobId ? { jobId: linkage.jobId } : {}),
      ...(linkage.jobTitle ? { jobTitle: linkage.jobTitle } : {}),
      ...(linkage.applicationId ? { applicationId: linkage.applicationId } : {}),
      ...(linkage.jobPostRate !== undefined ? { jobPostRate: linkage.jobPostRate } : {}),
      ...(linkage.jobPostSchedule?.daysOfWeek?.length ? { jobPostDays: linkage.jobPostSchedule.daysOfWeek } : {}),
      ...(linkage.jobPostSchedule?.endDate ? { jobPostEndDate: linkage.jobPostSchedule.endDate } : {}),
    });
    return { started: true };
  }

  // The model sometimes passes the care provider's NAME ("Riya", "Riya Careprovider") instead of an id (live 2026-11-17:
  // "Please book Riya Careprovider" → "I couldn't find that care provider to book"). Resolve a name to an id the same way
  // the interview request does — only among this family's own care providers, a first name shared by two is ambiguous.
  if (args.caregiverId && !/^[A-Za-z0-9]{20,}$/.test(args.caregiverId.trim())) {
    try {
      const { resolveCaregiverForInterview } = await import("./videoInterviewRequest");
      const r = await resolveCaregiverForInterview(args.caregiverId, phone);
      args = { ...args, caregiverId: r.resolvedCaregiverId };
    } catch { /* falls through to the not-found message below, never a guess */ }
  }

  // Case B: no specific interview given — one single process regardless of
  // whether a caregiver was named: find what's eligible (scoped to that
  // caregiver if named, across all of them otherwise), then branch only on
  // COUNT. 2026-09-14 (site-parity, Hamse-confirmed): the site itself never
  // shows a "Send Booking" button without a completed, non-declined
  // interview behind it — there is NO direct/no-interview booking path on
  // the site at all — so 0 eligible here must stop, never proceed.
  let caregiverName: string | undefined;
  if (args.caregiverId) {
    const nameRes = await resolveBookingCaregiverName(args.caregiverId);
    if (!nameRes.ok) {
      await sendMessage(chatId, "I couldn't find that care provider to book. Can you tell me who you'd like to book?");
      return { started: false, reason: "caregiver_not_found" };
    }
    caregiverName = nameRes.caregiverName;
  }

  const eligible = await findSendBookingEligibleInterviews(clientId, args.caregiverId);

  if (eligible.length === 0) {
    await sendMessage(chatId, caregiverName
      ? `There's no completed interview with ${caregiverName} ready for a booking yet — once one's marked as a fit, I can send the booking from there.`
      : "I don't see any completed interviews ready for a booking yet — once one's marked as a fit, I can send the booking from there.");
    return { started: false, reason: "no_eligible_interview" };
  }

  if (eligible.length > 1) {
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const data: BookingFlowData = {
      caregiverId:   args.caregiverId ?? "",
      caregiverName: caregiverName ?? "",
      interviewOptions: eligible,
    };
    await db.collection("agent_sessions").doc(phone).update({
      bookingFlowStep: "bk_ask_interview",
      bookingFlowData: data,
      stateExpiresAt:  expiresAt,
    });
    // The pick is the WHOLE first message — nothing before it (2026-09-14,
    // Hamse-confirmed: naming a caregiver upfront doesn't make sense yet
    // when the options themselves might span more than one caregiver).
    await sendMessage(chatId, INTERVIEW_PICK_QUESTION(eligible));
    return { started: true };
  }

  // Exactly one eligible interview — auto-link with nothing to ask.
  const only = eligible[0];
  const linkage = await resolveInterviewLinkage(clientId, only.caregiverId, only.id);
  await resolveRecipientsAndAdvance(phone, chatId, session, clientId, {
    caregiverId: only.caregiverId, caregiverName: only.caregiverName, interviewId: only.id,
    ...(linkage.jobId ? { jobId: linkage.jobId } : {}),
    ...(linkage.jobTitle ? { jobTitle: linkage.jobTitle } : {}),
    ...(linkage.applicationId ? { applicationId: linkage.applicationId } : {}),
    ...(linkage.jobPostRate !== undefined ? { jobPostRate: linkage.jobPostRate } : {}),
    ...(linkage.jobPostSchedule?.daysOfWeek?.length ? { jobPostDays: linkage.jobPostSchedule.daysOfWeek } : {}),
    ...(linkage.jobPostSchedule?.endDate ? { jobPostEndDate: linkage.jobPostSchedule.endDate } : {}),
  });
  return { started: true };
}

// ── Step: recipients confirm (proactive, only when the default is genuinely ambiguous) ──

const RECIPIENTS_CONFIRM_QUESTION = (names: string[]) =>
  `Just to confirm — this booking is for: ${names.join(", ")}. Reply "yes" if that's right, or tell me who it's actually for.`;

async function handleBkConfirmRecipients(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const data = await getFlowData(phone);
  const names = (data.careRecipients ?? []).map((r) => String(r.name ?? "")).filter(Boolean);
  const question = RECIPIENTS_CONFIRM_QUESTION(names);
  if (await isBackOutRequest(text, question)) return handleBookingBackOut(phone, chatId, session);
  if (await isQuestionOrOther(text, question)) {
    await sendMessage(chatId, await answerQuestionMidFlow(text, data.caregiverName));
    await sendMessage(chatId, question);
    return;
  }
  const raw = await parseWithClaude(
    `Currently listed recipients for this booking: ${names.join(", ")}. The family is confirming whether that's ` +
    'correct, or naming who it should ACTUALLY be for. Return ONLY a JSON object: {"confirmed": true or false, ' +
    '"recipientNames": array of first names actually stated, or null}. "confirmed" is true for a plain yes/looks ' +
    "good/that's right with no names stated. Never invent a name the message doesn't state.",
    text
  );
  const parsed = parseJsonLoose(raw, "handleBkConfirmRecipients");
  if (parsed?.confirmed === true) {
    return advanceToRate(phone, chatId, data);
  }
  const stated = Array.isArray(parsed?.recipientNames) ? (parsed.recipientNames as unknown[]).map(String).filter(Boolean) : [];
  if (stated.length) {
    await resolveAndMergeRecipients(phone, session, stated);
    const updated = await getFlowData(phone);
    return advanceToRate(phone, chatId, updated);
  }
  await reaskOnce(chatId, BK_DIDNT_CATCH, question);
}

async function advanceToRate(phone: string, chatId: string, data: BookingFlowData): Promise<void> {
  await updateStep(phone, "bk_ask_rate");
  await sendMessage(chatId, RATE_QUESTION(data.jobPostRate));
}

// ── Step dispatch ─────────────────────────────────────────────────────────────

export async function handleBookingFlowStep(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const step = (session as any).bookingFlowStep as string ?? "";
  switch (step) {
    case "bk_ask_interview": return handleBkAskInterview(phone, chatId, text, session);
    case "bk_ask_resend":    return handleBkAskResend(phone, chatId, text, session);
    case "bk_ask_rate":     return handleBkAskRate(phone, chatId, text, session);
    case "bk_ask_days":     return handleBkAskDays(phone, chatId, text, session);
    case "bk_ask_start_date": return handleBkAskStartDate(phone, chatId, text, session);
    case "bk_ask_times":    return handleBkAskTimes(phone, chatId, text, session);
    case "bk_ask_ongoing":  return handleBkAskOngoing(phone, chatId, text, session);
    case "bk_ask_location": return handleBkAskLocation(phone, chatId, text, session);
    case "bk_ask_recipients": return handleBkAskRecipients(phone, chatId, text, session);
    case "bk_confirm_recipients": return handleBkConfirmRecipients(phone, chatId, text, session);
    case "bk_ask_message":  return handleBkAskMessage(phone, chatId, text, session);
    case "bk_confirm":      return handleBkConfirm(phone, chatId, text, session);
    default:
      // Shouldn't happen (the flow always sets a step when active), but
      // fail safe rather than throw on an unrecognized/stale step value.
      await sendMessage(chatId, RATE_QUESTION());
  }
}

// ── Step: rate ────────────────────────────────────────────────────────────────

// ALWAYS asked, even when a linked job post has a listed rate — matches the
// site's own "RATE & PAYMENT — Required" (the modal never treats a job
// post's rate as already-agreed; it shows Required/empty regardless). A
// known job-post rate is offered as a suggestion, never silently assumed.
const RATE_QUESTION = (jobPostRate?: number) =>
  `What's the agreed hourly rate for this booking?` +
  (jobPostRate ? ` (Your job post lists $${jobPostRate}/hr. Say that, or the different rate you agreed on.)` : "");

async function handleBkAskRate(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const data = await getFlowData(phone);
  const question = RATE_QUESTION(data.jobPostRate);
  if (await isBackOutRequest(text, question)) return handleBookingBackOut(phone, chatId, session);
  if (await isQuestionOrOther(text, question)) {
    await sendMessage(chatId, await answerQuestionMidFlow(text, data.caregiverName));
    await sendMessage(chatId, question);
    return;
  }
  const raw = await parseWithClaude(
    "Extract the hourly rate as a number (e.g. \"$20\", \"18 an hour\" → 18). Reply with only the number, or NONE if the message states no rate — never guess.",
    text
  );
  const rate = parseFloat(raw);
  if (isNaN(rate) || rate <= 0) {
    await reaskOnce(chatId, BK_DIDNT_CATCH, question);
    return;
  }
  await mergeFlowData(phone, { hourlyRate: rate });
  const updated = await getFlowData(phone);
  await advanceToDays(phone, chatId, updated);
}

// After a single-field edit from bk_confirm, land back on the recap.
async function returnToRecapIfEditing(phone: string, chatId: string, clientId: string | undefined): Promise<boolean> {
  const current = await getFlowData(phone);
  if (!current.editingFromConfirm) return false;
  await mergeFlowData(phone, { editingFromConfirm: false });
  const data = await refreshDerivedRecipientFields(phone, clientId);
  await updateStep(phone, "bk_confirm");
  await sendMessage(chatId, buildBookingRecap(data));
  return true;
}

async function advanceToDays(phone: string, chatId: string, data: BookingFlowData): Promise<void> {
  if (await returnToRecapIfEditing(phone, chatId, undefined)) return;
  // ALWAYS asked, even when a job post already lists days — matches the
  // site's own behavior of never treating anything as already-agreed
  // without the family seeing and confirming it (same principle as the rate
  // fix above). A known job-post day list is offered as a suggestion in the
  // question, never silently assumed.
  await updateStep(phone, "bk_ask_days");
  await sendMessage(chatId, `Got it — $${data.hourlyRate}/hr! ${DAYS_QUESTION(data.jobPostDays)}`);
}

// ── Schedule answers given early ─────────────────────────────────────────────
// A family often answers more than the question asks ("every Wednesday, 6 to 8
// AM, starting next Wednesday"). The extra pieces are kept, so the flow only
// asks for what is still missing, and a one-detail edit from the recap changes
// only that detail.

const EARLY_SCHEDULE_PROMPT = (today: string) =>
  `Today is ${todayForModel()}. Also include, ONLY if this message states them: "startDate": "YYYY-MM-DD" (resolved to an ` +
  'absolute date from today) and "time": {"start":"HH:MM","end":"HH:MM"} in 24-hour format (one time for all days). ' +
  "Use null for anything not stated.";

function validEarlyStart(v: unknown): string | null {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null;
}
function validEarlyTime(v: any): { start: string; end: string } | null {
  const a = bookingTimeToMinutes(v?.start);
  const b = bookingTimeToMinutes(v?.end);
  return a !== null && b !== null && b > a ? { start: String(v.start), end: String(v.end) } : null;
}
function timeForDays(days: string[], t: { start: string; end: string }): Record<string, { start: string; end: string }> {
  return Object.fromEntries(days.map((d) => [d, { ...t }]));
}

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// The first date on or after `fromStr` that falls on one of `days` (a resend
// of an old request must not start in the past).
export function nextScheduleDate(fromStr: string, days: string[]): string | null {
  const wanted = new Set(days.map((d) => WEEKDAY_NAMES.indexOf(d)).filter((i) => i >= 0));
  if (!wanted.size) return null;
  const d = new Date(`${fromStr}T12:00:00Z`);
  for (let i = 0; i < 7; i++) {
    if (wanted.has(d.getUTCDay())) return d.toISOString().slice(0, 10);
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return null;
}

// Continue the schedule from whatever is still missing (start date, then times).
async function continueSchedule(phone: string, chatId: string, session: AgentSession, lead: string): Promise<void> {
  const data = await getFlowData(phone);
  if (!data.startDate) {
    await updateStep(phone, "bk_ask_start_date");
    await sendMessage(chatId, `${lead} ${START_DATE_QUESTION}`.trim());
    return;
  }
  const days = data.days ?? [];
  const haveTimes = days.length > 0 && days.every((d) => bookingTimeToMinutes(data.dayTimes?.[d]?.start) !== null && bookingTimeToMinutes(data.dayTimes?.[d]?.end) !== null);
  if (!haveTimes) {
    await updateStep(phone, "bk_ask_times");
    await sendMessage(chatId, `${lead ? `${lead} ` : ""}Starting ${formatDateForDisplay(data.startDate)} — got it! ${TIMES_QUESTION(days)}`.trim());
    return;
  }
  await advanceFromTimes(phone, chatId, session);
}

// ── Step: days of the week ───────────────────────────────────────────────────

const DAYS_QUESTION = (jobPostDays?: string[]) =>
  'What days of the week would you like — e.g. "every Tue and Thu", "weekdays", "every day", or just one day ' +
  "like \"Friday\"? If there's no set schedule yet — it's ongoing and you'll work out days later — just say so." +
  (jobPostDays?.length ? ` (Your job post lists ${jobPostDays.join(", ")}. Say that, or different days.)` : "");

async function handleBkAskDays(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const data = await getFlowData(phone);
  const question = DAYS_QUESTION(data.jobPostDays);
  if (await isBackOutRequest(text, question)) return handleBookingBackOut(phone, chatId, session);
  if (await isQuestionOrOther(text, question)) {
    await sendMessage(chatId, await answerQuestionMidFlow(text, data.caregiverName));
    await sendMessage(chatId, question);
    return;
  }

  const raw = await parseWithClaude(
    "Extract which days of the week the family wants, as full weekday names. Return ONLY a JSON object: " +
    '{"days": ["Monday", ...], "noSchedule": false}. "noSchedule": true ONLY when they say there is no set schedule yet / ' +
    "it's ongoing and they'll figure out days later / no fixed days (then days is []). \"weekdays\" = Monday-Friday. " +
    '"every day"/"all week" = all 7. "weekends" = Saturday+Sunday. "every Tue and Thu" = [Tuesday,Thursday]. A single day name = just that one day. Never ' +
    "invent a day the message doesn't name or clearly imply — an empty array is correct if none is stated. " +
    EARLY_SCHEDULE_PROMPT(businessTodayStr()),
    text
  );
  const parsed = parseJsonLoose(raw, "handleBkAskDays");
  const days: string[] = Array.isArray(parsed?.days) ? parsed.days.filter((d: unknown) => typeof d === "string") : [];
  if (parsed?.noSchedule === true && !days.length) {
    // PostsPage.tsx sends this as "Ongoing" with dayShiftTimes {} — the card
    // reads "No schedule set" until the family adds days from Care Requests.
    await mergeFlowData(phone, { days: [], dayTimes: {}, ongoing: true, noSchedule: true, scheduleEndDate: undefined });
    await sendMessage(chatId, "No set schedule yet — got it. I'll send it as ongoing, and you can add days and times later from your Care Requests page.");
    await advanceToLocation(phone, chatId, session);
    return;
  }
  if (!days.length) {
    await reaskOnce(chatId, BK_DIDNT_CATCH, question);
    return;
  }
  const early = validEarlyStart(parsed?.startDate);
  const earlyTime = validEarlyTime(parsed?.time);
  // New days start the schedule over: only what this message states is kept.
  await mergeFlowData(phone, {
    days, noSchedule: false,
    startDate: early ?? undefined,
    dayTimes: earlyTime ? timeForDays(days, earlyTime) : {},
  });
  await continueSchedule(phone, chatId, session, `${days.join(", ")} — got it!`);
}

// ── Step: start date (matches the site's own separate Start date field) ────

const START_DATE_QUESTION = 'What date would you like this to start? You can say tomorrow, this Friday, or a date like March 5.';

async function handleBkAskStartDate(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const data = await getFlowData(phone);
  const question = START_DATE_QUESTION;
  if (await isBackOutRequest(text, question)) return handleBookingBackOut(phone, chatId, session);
  if (await isQuestionOrOther(text, question)) {
    await sendMessage(chatId, await answerQuestionMidFlow(text, data.caregiverName));
    await sendMessage(chatId, question);
    return;
  }

  const raw = await parseWithClaude(
    `Today is ${todayForModel()}. Extract the date the family wants this to start, resolved to an absolute date relative ` +
    'to today. Return ONLY a JSON object: {"date": "YYYY-MM-DD" or null, "time": {"start":"HH:MM","end":"HH:MM"} or null}. ' +
    '"time" ONLY if the message also states the hours (24-hour, one time for all days). Never invent a date the message ' +
    "doesn't state or clearly imply.",
    text
  );
  const parsed = parseJsonLoose(raw, "handleBkAskStartDate");
  const startDate = typeof parsed?.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.date) ? parsed.date : null;
  if (!startDate) {
    await reaskOnce(chatId, BK_DIDNT_CATCH, question);
    return;
  }
  const earlyTime = validEarlyTime(parsed?.time);
  await mergeFlowData(phone, { startDate, ...(earlyTime ? { dayTimes: timeForDays(data.days ?? [], earlyTime) } : {}) });
  await continueSchedule(phone, chatId, session, "");
}

// ── Step: times (every day needs its own start/end) ─────────────────────────

const TIMES_QUESTION = (days: string[]) =>
  days.length > 1
    ? `What time should each day run? One time for all of them works, like 9am to 5pm, or give each day its own, ` +
      `like ${days[0]} 9am to 5pm and ${days[1]} 10am to 2pm. Every day needs a start and an end time.`
    : `What time should this run? Something like 9am to 3pm.`;

async function handleBkAskTimes(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const data = await getFlowData(phone);
  const days = data.days ?? [];
  const question = TIMES_QUESTION(days);
  if (await isBackOutRequest(text, question)) return handleBookingBackOut(phone, chatId, session);
  if (await isQuestionOrOther(text, question)) {
    await sendMessage(chatId, await answerQuestionMidFlow(text, data.caregiverName));
    await sendMessage(chatId, question);
    return;
  }

  // Every day needs its OWN start/end (matches the site's
  // per-day schedule builder, dayShiftTimes). A message giving one shared
  // time is applied to every day; the model is instructed to do that, but
  // EVERY day must still come back with a valid, real start/end — a
  // partially-answered set re-asks rather than silently leaving days blank.
  const raw = await parseWithClaude(
    `The family's recurring days are: ${days.join(", ")}. Extract the start/end time for EVERY one of these days. ` +
    "If the family gave a single time for all days, apply it to every day listed. " +
    'Return ONLY a JSON object mapping each day name to {"start":"HH:MM","end":"HH:MM"} in 24-hour format, e.g. ' +
    '{"Monday":{"start":"09:00","end":"17:00"},"Wednesday":{"start":"10:00","end":"14:00"}}. Include EVERY day ' +
    "listed above — never omit one, never invent a day not listed or a time not stated/implied.",
    text
  );
  const parsed = parseJsonLoose(raw, "handleBkAskTimes");
  const dayTimes: Record<string, { start: string; end: string }> = {};
  let allValid = Boolean(parsed);
  for (const d of days) {
    const entry = parsed?.[d];
    const startMin = bookingTimeToMinutes(entry?.start);
    const endMin   = bookingTimeToMinutes(entry?.end);
    if (startMin === null || endMin === null || endMin <= startMin) { allValid = false; break; }
    dayTimes[d] = { start: entry.start, end: entry.end };
  }
  if (!allValid) {
    await reaskOnce(chatId, BK_DIDNT_CATCH, question);
    return;
  }
  await mergeFlowData(phone, { dayTimes });
  await advanceFromTimes(phone, chatId, session);
}

// ── Step: ongoing vs. a set end date — ALWAYS asked, matching the site's own
// Ongoing checkbox / End date pair, which is present regardless of how many
// days were picked (even a single one-time visit still shows it). ─────────

const ONGOING_QUESTION =
  "Is this ongoing with no end date, or does it end on a certain date? If it's just a single one-time visit, say so. " +
  "You can say ongoing, just this once, or a date like through December 1.";

async function advanceFromTimes(phone: string, chatId: string, session: AgentSession): Promise<void> {
  const data = await getFlowData(phone);
  if (data.jobPostEndDate) {
    // Matches the retired request_booking tool's fallback — a job post with a
    // real end date on file is used silently, never re-asked.
    await mergeFlowData(phone, { ongoing: false, scheduleEndDate: data.jobPostEndDate });
    return advanceToLocation(phone, chatId, session);
  }
  await updateStep(phone, "bk_ask_ongoing");
  await sendMessage(chatId, ONGOING_QUESTION);
}

async function handleBkAskOngoing(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  if (await isBackOutRequest(text, ONGOING_QUESTION)) return handleBookingBackOut(phone, chatId, session);
  const data = await getFlowData(phone);
  if (await isQuestionOrOther(text, ONGOING_QUESTION)) {
    await sendMessage(chatId, await answerQuestionMidFlow(text, data.caregiverName));
    await sendMessage(chatId, ONGOING_QUESTION);
    return;
  }
  const raw = await parseWithClaude(
    `Today is ${todayForModel()}. This booking starts ${data.startDate ?? "an unspecified date"}. Does the family want this ` +
    "arrangement to be ongoing (no end date), or does it have a specific end date? Return ONLY a JSON object: " +
    '{"ongoing": true or false, "endDate": "YYYY-MM-DD" or null — required when ongoing is false, resolved ' +
    'relative to today}. A reply like "just once", "just this one time", or "one-time only" means NOT ongoing ' +
    "with endDate equal to the booking's own start date given above. Never invent a date the message doesn't " +
    "support otherwise.",
    text
  );
  const parsed = parseJsonLoose(raw, "handleBkAskOngoing");
  if (parsed?.ongoing === true) {
    await mergeFlowData(phone, { ongoing: true });
    return advanceToLocation(phone, chatId, session);
  }
  if (parsed?.ongoing === false && typeof parsed.endDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(parsed.endDate)) {
    await mergeFlowData(phone, { ongoing: false, scheduleEndDate: parsed.endDate });
    return advanceToLocation(phone, chatId, session);
  }
  await reaskOnce(chatId, BK_DIDNT_CATCH, ONGOING_QUESTION);
}

// ── Step: location (only asked when ambiguous) ───────────────────────────────

async function advanceToLocation(phone: string, chatId: string, session: AgentSession): Promise<void> {
  const clientId = session.userId as string | undefined;
  // A schedule edit from the recap ends here (after ongoing/end) — back to the recap.
  if (await returnToRecapIfEditing(phone, chatId, clientId)) return;
  // The linked job post's ZIP (a job post keeps city/state/ZIP, never the street) picks the saved address when exactly one matches.
  let jobZip: string | undefined;
  try {
    const flow = await getFlowData(phone);
    if (flow.jobId) jobZip = String((await db.collection("job_posts").doc(flow.jobId).get()).data()?.zipCode ?? "") || undefined;
  } catch { /* ask as before */ }
  const locRes = clientId ? await resolveCareLocation(clientId, undefined, jobZip) : { ok: false as const, ambiguous: false as const, reason: "" };
  if (locRes.ok) {
    await mergeFlowData(phone, { careLocation: locRes.location });
    return advanceToConfirm(phone, chatId, session);
  }
  if (locRes.ambiguous) {
    await mergeFlowData(phone, { careLocationOptions: locRes.options });
    await updateStep(phone, "bk_ask_location");
    await sendMessage(chatId,
      `Which address is this for?\n\n${formatCareLocationOptions(locRes.options)}\n\n` +
      "Just tell me the number, or the street name."
    );
    return;
  }
  // No address on file at all and none resolvable — ask for it directly.
  await updateStep(phone, "bk_ask_location");
  await mergeFlowData(phone, { careLocationOptions: [] });
  await sendMessage(chatId, "Where will this care take place? (street address + zip)");
}

// Explicit "change the address" edit from bk_confirm — unlike advanceToLocation,
// this always shows the real options (even just one) rather than silently
// re-picking the same on-file address, since the whole point is to change it.
async function promptLocationEdit(phone: string, chatId: string, session: AgentSession): Promise<void> {
  const clientId = session.userId as string | undefined;
  const options = clientId ? await listCareLocationOptions(clientId) : [];
  await mergeFlowData(phone, { careLocationOptions: options });
  await updateStep(phone, "bk_ask_location");
  await sendMessage(chatId,
    options.length
      ? `Which address should this be instead?\n\n${formatCareLocationOptions(options)}\n\nJust tell me the number, or a new street address and zip.`
      : "Where should this care take place instead? (street address + zip)"
  );
}

// ── Step: recipients (only reached via an explicit edit) ─────────────────────
// Never asked during initial collection (pre-filled to every household
// recipient, matching the site's default) — only reachable by saying "change
// who this is for" at bk_confirm, mirroring the site's own Care Recipients
// section, where any card can be selected or deselected, not just all-or-
// nothing.

function formatRecipientOptions(options: RecipientOption[]): string {
  return options.map((o, i) => `${i + 1}) ${o.name}`).join("\n");
}

async function promptRecipientEdit(phone: string, chatId: string, session: AgentSession): Promise<void> {
  const clientId = session.userId as string | undefined;
  const options = clientId ? await listRecipientOptions(clientId) : [];
  await mergeFlowData(phone, { recipientOptions: options });
  await updateStep(phone, "bk_ask_recipients");
  await sendMessage(chatId,
    options.length
      ? `Who should this booking be for?\n\n${formatRecipientOptions(options)}\n\nTell me one or more numbers, like 1, 2.`
      : "Who is this booking for?"
  );
}

// Applies a new recipient selection: re-derives careRecipients/recipientKey/
// recipientName via the same resolver used at flow start, then recomputes
// the fields that depend on it (care-needs union, lifestyle tags, age/
// relationship) before returning to the recap.
// Shared by both the recap's "edit_recipients" action and the proactive
// upfront confirm (bk_confirm_recipients) — only the resolve+merge, no
// navigation, since the two callers land on different next steps (the
// former returns to the final recap, the latter continues on to rate).
async function resolveAndMergeRecipients(phone: string, session: AgentSession, names: string[]): Promise<void> {
  const clientId = session.userId as string | undefined;
  if (!clientId || !names.length) return;
  const attribution = await resolveRecipientAttribution(
    clientId,
    names.length === 1 ? names[0] : undefined,
    names.length > 1 ? names : undefined,
  );
  // 2026-09-13 (live-caught): age/relationship/photo enrichment used to only
  // happen inside refreshDerivedRecipientFields — which requires careLocation
  // to already be known, so it's a no-op this early in the flow. The
  // proactive bk_confirm_recipients narrowing ("for samira") runs BEFORE
  // location is ever asked, so a narrowed recipient shipped with none of
  // this: no age, no relationship, no photo — just a bare name, unlike the
  // site's own booking cards. Age/relationship/photo don't depend on
  // location at all, so enrich here immediately instead of waiting.
  const enrichedRecipients = await enrichRecipientAgeRelationship(clientId, attribution.careRecipients);
  await mergeFlowData(phone, {
    careRecipients:    enrichedRecipients ?? attribution.careRecipients,
    recipientName:     attribution.recipientName,
    recipientKey:      attribution.recipientKey,
    recipientResolved: attribution.recipientResolved,
  });
}

async function applyRecipientSelection(phone: string, chatId: string, session: AgentSession, names: string[]): Promise<void> {
  const clientId = session.userId as string | undefined;
  await resolveAndMergeRecipients(phone, session, names);
  const data = await refreshDerivedRecipientFields(phone, clientId);
  await updateStep(phone, "bk_confirm");
  await sendMessage(chatId, buildBookingRecap(data));
}

async function handleBkAskRecipients(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const data = await getFlowData(phone);
  const options = data.recipientOptions ?? [];
  const QUESTION = options.length
    ? `Who should this booking be for?\n\n${formatRecipientOptions(options)}`
    : "Who is this booking for?";
  if (await isBackOutRequest(text, QUESTION)) return handleBookingBackOut(phone, chatId, session);
  if (await isQuestionOrOther(text, QUESTION)) {
    await sendMessage(chatId, await answerQuestionMidFlow(text, data.caregiverName));
    await sendMessage(chatId, QUESTION);
    return;
  }
  if (!options.length) {
    await reaskOnce(chatId, BK_DIDNT_CATCH, QUESTION);
    return;
  }
  const raw = await parseWithClaude(
    `Known recipients:\n${formatRecipientOptions(options)}\n\n` +
    'Which of the numbered recipients above does the family want this booking for (one or more)? Return ONLY a ' +
    'JSON array of the selected numbers, e.g. [1,3]. Never invent a selection the message doesn\'t support.',
    text
  );
  const parsed = parseJsonLoose(raw, "handleBkAskRecipients");
  const selected: number[] = Array.isArray(parsed)
    ? parsed.filter((n: unknown): n is number => typeof n === "number" && n >= 1 && n <= options.length)
    : [];
  if (!selected.length) {
    await reaskOnce(chatId, BK_DIDNT_CATCH, QUESTION);
    return;
  }
  await applyRecipientSelection(phone, chatId, session, selected.map((i) => options[i - 1].name));
}

// ── Step: message note ────────────────────────────────────────────────────────
// Proactively asked once, right before the final recap (matches the site's
// modal position — Message to {caregiver} sits right above Send) — Hamse
// asked for this to be actively brought up rather than left as a passive
// recap line, in case the family has something specific to mention. Optional
// either way: a plain decline ("no"/"skip") moves straight to the recap with
// no note attached, same as leaving the site's textarea empty.

const MESSAGE_QUESTION = (caregiverName: string) =>
  `Want to include a note for ${caregiverName}? Tell me what you'd like to say, or just say no.`;

async function handleBkAskMessage(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const data = await getFlowData(phone);
  const QUESTION = MESSAGE_QUESTION(data.caregiverName);
  const declined = isBareDecline(text); // the question says "just say no": that is the answer, never a back-out
  if (!declined && await isBackOutRequest(text, QUESTION)) return handleBookingBackOut(phone, chatId, session);
  if (!declined && await isQuestionOrOther(text, QUESTION)) {
    await sendMessage(chatId, await answerQuestionMidFlow(text, data.caregiverName));
    await sendMessage(chatId, QUESTION);
    return;
  }
  const decision = declined ? "SKIP" : await parseWithClaude(
    'Is the family declining/skipping a note ("no", "skip", "nothing", "nope", "no thanks", "not needed"), or is ' +
    "this message itself the note they want sent to the care provider? Reply with exactly SKIP or NOTE.",
    text
  );
  if (decision.toUpperCase().startsWith("SKIP")) {
    await updateStep(phone, "bk_confirm");
    const updated = await getFlowData(phone);
    await sendMessage(chatId, buildBookingRecap(updated));
    return;
  }
  const trimmed = text.trim().slice(0, 500);
  if (!trimmed) {
    await reaskOnce(chatId, BK_DIDNT_CATCH, QUESTION);
    return;
  }
  if (isMedicationInstruction(trimmed)) {
    await sendMessage(chatId, `${MEDICATION_INSTRUCTION_MESSAGE} ${QUESTION}`);
    return;
  }
  await mergeFlowData(phone, { message: trimmed });
  await updateStep(phone, "bk_confirm");
  const updated = await getFlowData(phone);
  await sendMessage(chatId, buildBookingRecap(updated));
}

async function handleBkAskLocation(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const data = await getFlowData(phone);
  const options = data.careLocationOptions ?? [];
  const QUESTION = options.length
    ? `Which address is this for?\n\n${formatCareLocationOptions(options)}`
    : "Where will this care take place? (street address + zip)";
  const picked = bareNumberPick(text, options.length);
  if (picked !== null) {
    const a = options[picked - 1];
    await mergeFlowData(phone, { careLocation: [a.street, a.city, a.state, a.zipCode].filter(Boolean).join(", ") });
    return advanceToConfirm(phone, chatId, session);
  }
  if (await isBackOutRequest(text, QUESTION)) return handleBookingBackOut(phone, chatId, session);
  if (await isQuestionOrOther(text, QUESTION)) {
    await sendMessage(chatId, await answerQuestionMidFlow(text, data.caregiverName));
    await sendMessage(chatId, QUESTION);
    return;
  }

  if (options.length) {
    const raw = await parseWithClaude(
      `Known addresses:\n${formatCareLocationOptions(options)}\n\n` +
      "Match the family's reply to ONE of the numbered addresses above, OR extract a NEW street address if they " +
      'gave one not on the list. Return ONLY a JSON object: {"matchedIndex": number or null, "newAddress": string ' +
      "or null}. Never invent a match or an address.",
      text
    );
    const parsed = parseJsonLoose(raw, "handleBkAskLocation");
    const idx = typeof parsed?.matchedIndex === "number" ? parsed.matchedIndex : null;
    if (idx && idx >= 1 && idx <= options.length) {
      const a = options[idx - 1];
      const location = [a.street, a.city, a.state, a.zipCode].filter(Boolean).join(", ");
      await mergeFlowData(phone, { careLocation: location });
      return advanceToConfirm(phone, chatId, session);
    }
    if (typeof parsed?.newAddress === "string" && parsed.newAddress.trim().length >= 5) {
      await mergeFlowData(phone, { careLocation: parsed.newAddress.trim() });
      return advanceToConfirm(phone, chatId, session);
    }
    await reaskOnce(chatId, BK_DIDNT_CATCH, QUESTION);
    return;
  }

  // Free-typed address (no saved options at all).
  const trimmed = text.trim();
  if (trimmed.length < 5) {
    await reaskOnce(chatId, BK_DIDNT_CATCH, QUESTION);
    return;
  }
  await mergeFlowData(phone, { careLocation: trimmed });
  await advanceToConfirm(phone, chatId, session);
}

// ── Confirm / recap ───────────────────────────────────────────────────────────

// Recomputes the fields derived from WHICH recipients/location are currently
// selected (top-level care-needs union, address pet/smoking tags, per-
// recipient age+relationship) — shared by the initial advance into
// bk_confirm and by any later edit that changes recipients or location,
// since both invalidate the same derived fields.
async function refreshDerivedRecipientFields(phone: string, clientId: string | undefined): Promise<BookingFlowData> {
  let data = await getFlowData(phone);
  if (clientId && data.careLocation) {
    const { topLevelCareNeeds, lifestylePreferences } =
      await resolveTopLevelCareNeedsAndLifestyle(clientId, data.careRecipients, data.recipientKey, data.careLocation);
    const enrichedRecipients = await enrichRecipientAgeRelationship(clientId, data.careRecipients);
    await mergeFlowData(phone, {
      ...(topLevelCareNeeds ? { topLevelCareNeeds } : {}),
      ...(lifestylePreferences ? { lifestylePreferences } : {}),
      ...(enrichedRecipients ? { careRecipients: enrichedRecipients } : {}),
    });
    data = await getFlowData(phone);
  }
  return data;
}

async function advanceToConfirm(phone: string, chatId: string, session: AgentSession): Promise<void> {
  const clientId = session.userId as string | undefined;
  // A location edit from the recap ends here — back to the recap, no second
  // "any message for the caregiver?" question.
  if (await returnToRecapIfEditing(phone, chatId, clientId)) return;
  const data = await refreshDerivedRecipientFields(phone, clientId);
  // Proactively ask about a note ONCE, right before the recap (matches the
  // site's modal position, right above Send) — optional either way, "no"/
  // "skip" moves straight on. Only fires on this first arrival at confirm;
  // edits that return to bk_confirm later go straight to buildBookingRecap.
  await updateStep(phone, "bk_ask_message");
  await sendMessage(chatId, MESSAGE_QUESTION(data.caregiverName));
}

// Mirrors the website's own "Send Booking Request" review modal section
// order: Caregiver, Rate & Payment, Schedule, Care Recipients, Care Plan
// Details (each recipient's OWN care needs — the modal shows a separate
// card per person, not one flattened list, so this does too), Lifestyle &
// Preferences, Care Location, Emergency Contact, Message.
// Per-recipient lifestyle object shape, per update_care_plan's own field
// description: a partial object of any of {favoriteActivities[],
// entertainment[], enjoysConversation, prefersQuiet, familyInArea,
// familyVisitFreq, friendsVisitors, friendsVisitFreq, hasAppointments,
// appointmentsDetails}. Renders only the keys actually set.
function formatRecipientLifestyle(lifestyle: unknown): string {
  if (!lifestyle || typeof lifestyle !== "object") return "";
  const l = lifestyle as Record<string, unknown>;
  const parts: string[] = [];
  const activities = Array.isArray(l.favoriteActivities) ? (l.favoriteActivities as string[]) : [];
  if (activities.length) parts.push(`enjoys ${activities.join(", ")}`);
  const entertainment = Array.isArray(l.entertainment) ? (l.entertainment as string[]) : [];
  if (entertainment.length) parts.push(`likes ${entertainment.join(", ")}`);
  if (l.enjoysConversation === true) parts.push("enjoys conversation");
  if (l.prefersQuiet === true) parts.push("prefers quiet");
  if (l.familyInArea === true) parts.push(`family in area${l.familyVisitFreq ? ` (visits ${l.familyVisitFreq})` : ""}`);
  if (l.friendsVisitors === true) parts.push(`friends visit${l.friendsVisitFreq ? ` ${l.friendsVisitFreq}` : ""}`);
  if (l.hasAppointments === true) parts.push(`has appointments${l.appointmentsDetails ? `: ${l.appointmentsDetails}` : ""}`);
  return parts.join("; ");
}

// The date to SHOW as the start: the first day the visits actually happen. A start date that is not one of the booked
// weekdays (live 2026-11-23: "Tuesday 11:00 AM–1:00 PM, starting November 23" — a Monday) reads as a mistake, so the
// recap names the first booked day on or after it. The stored start date is unchanged (the shift generator already does this).
export function firstVisitDate(startDate: string, days: string[]): string {
  const dates = days.map((d) => nextOccurrenceOnOrAfter(startDate, d)).sort();
  return dates.length ? dates[0] : startDate;
}

export function buildBookingRecap(data: BookingFlowData): string {
  const spanLine = data.ongoing ? "(ongoing)" : data.scheduleEndDate ? `(through ${formatDateForDisplay(data.scheduleEndDate)})` : "";
  const noSchedule = !(data.days ?? []).length && !Object.keys(data.dayTimes ?? {}).length;
  const scheduleLine = noSchedule
    ? "Ongoing — no schedule set yet (add days and times later from your Care Requests page)"
    : `${(data.days ?? []).map((d) => {
      const t = data.dayTimes?.[d];
      return t ? `${d} ${formatTimeForDisplay(t.start)}–${formatTimeForDisplay(t.end)}` : d;
    }).join(", ")}` +
    `${data.startDate ? `, starting ${formatDateForDisplay(firstVisitDate(data.startDate, data.days ?? []))}` : ""} ${spanLine}`;

  const recipientLines: string[] = [];
  if (data.careRecipients?.length) {
    data.careRecipients.forEach((r, i) => {
      const name = String(r.name ?? "");
      const rel  = r.relationship ? ` (${r.relationship})` : "";
      const needs = Array.isArray(r.careNeeds) && r.careNeeds.length ? (r.careNeeds as string[]).join(", ") : "General care";
      const lifestyle = formatRecipientLifestyle(r.lifestyle);
      const notes = typeof r.notes === "string" ? r.notes.trim() : "";
      recipientLines.push(`${i + 1}. ${name}${rel}: ${needs}`);
      // 2026-09-13 (live-caught): "Notes: None" read as if a placeholder gets
      // forwarded — omit the line when empty. (Since 2026-09-27 the caregiver
      // DOES see a recipient's note: on the request card, Active/Past details,
      // the visit card, Calendar and Families, and in Evia's request details.)
      if (notes) recipientLines.push(`   Notes: ${notes}`);
      // Omitted when nothing was set, like Notes (live text test 2026-11-15: a stray "Lifestyle: Not specified" line).
      if (lifestyle) recipientLines.push(`   Lifestyle: ${lifestyle}`);
    });
  } else {
    const needs = data.topLevelCareNeeds?.length ? data.topLevelCareNeeds.join(", ") : "General care";
    recipientLines.push(`1. ${data.recipientName ?? "your household"}: ${needs}`);
  }

  // Address pet/smoking tags travel with the location line (matches the
  // original one-line preview's `at {location} ({tags})` shape) — this is a
  // property attribute, not a per-recipient preference, so it's kept
  // separate from each recipient's own Lifestyle line above.
  const locationTags = data.lifestylePreferences?.length ? ` (${data.lifestylePreferences.join(", ")})` : "";
  const ec = data.emergencyContact;
  const ecLine = ec?.phone ? `${ec.name || "On file"}${ec.relationship ? ` (${ec.relationship})` : ""} — ${ec.phone}` : "Not on file";
  const messageLine = data.message ? `"${data.message}"` : "None (tell me a note if you'd like to add one)";

  return [
    `Here's your booking request:`,
    ``,
    `Care Provider: ${data.caregiverName}`,
    // 2026-09-13 (live-caught): unlike the site — where clicking "Send
    // Booking" on a specific interview/job row makes it unambiguous what
    // you're sending — nothing here ever named WHICH interview/job post
    // this booking follows, even though jobTitle is already tracked.
    ...(data.jobTitle ? [`Following: ${data.jobTitle}`] : []),
    // The site's Rate & Payment section shows the billed rate too (2026-09-19 fee).
    `Agreed rate: $${data.hourlyRate}/hr (+${SERVICE_FEE_PERCENT_LABEL} service fee → $${billedHourly(Number(data.hourlyRate ?? 0)).toFixed(2)}/hr billed to you)`,
    `Schedule: ${scheduleLine}`,
    `Care recipients:`,
    ...recipientLines,
    `Care location: ${data.careLocation}${locationTags}`,
    `Emergency contact: ${ecLine}`,
    `Message to ${data.caregiverName}: ${messageLine}`,
    ``,
    `Does that look right? Say yes and I'll send it to ${data.caregiverName}, or tell me what to change.`,
  ].join("\n");
}

const CONFIRM_QUESTION_FALLBACK = "Should I send this booking request to the care provider? Say yes to send it, or no to leave it.";

async function classifyBkConfirmReply(text: string): Promise<any | null> {
  const raw = await parseWithClaude(
    "The family is reviewing a booking request summary before it sends. Classify their reply. Return ONLY a JSON " +
    'object: {"action": "confirm" | "cancel" | "edit_rate" | "edit_schedule" | "edit_location" | "edit_recipients" ' +
    '| "edit_care_needs" | "edit_lifestyle" | "edit_notes" | "edit_message" | "other", "newRate": number or null, ' +
    '"recipientNames": array of first names or null, "newMessage": string or null, "careNeedsRecipient": first ' +
    'name or null, "addCareNeeds": array of care need phrases or null, "removeCareNeeds": array of care need ' +
    'phrases or null, "lifestyleRecipient": first name or null, "lifestyleText": string or null, ' +
    '"notesRecipient": first name or null, "notesText": string or null}. ' +
    '"confirm" = yes/send it/go ahead/looks good. "cancel" = no/never mind/stop. ' +
    '"edit_rate" = wants to change the hourly rate/price — set newRate to the new dollar amount ONLY if this ' +
    "exact message states one, else null. " +
    '"edit_schedule" = wants to change the days/times/how long the arrangement runs. ' +
    '"edit_location" = wants to change the address/where care happens. ' +
    '"edit_recipients" = wants to change WHO this booking is for (add/remove/limit to specific people) — set ' +
    "recipientNames to the first names actually stated in THIS message, else null. " +
    '"edit_care_needs" = wants to add or remove a specific CARE NEED/task (e.g. "add mobility assistance for ' +
    'Samira", "remove bathing") rather than change who the booking covers — set careNeedsRecipient to whose needs ' +
    "this is about if a name is stated (else null), and addCareNeeds/removeCareNeeds to the care need phrases " +
    "actually mentioned (else null). " +
    '"edit_lifestyle" = wants to add/update LIFESTYLE & PREFERENCES info (favorite activities, whether they enjoy ' +
    "conversation or prefer quiet, family/friends visiting, upcoming appointments — NOT a care need/task) — set " +
    "lifestyleRecipient to whose preferences this is about if a name is stated (else null), and lifestyleText to " +
    "the exact preference details stated, else null. " +
    '"edit_notes" = wants to add/change a general free-text NOTE ABOUT A CARE RECIPIENT specifically — ONLY when ' +
    'the message names or clearly implies a specific person being cared for (e.g. "add a note that Samira likes ' +
    'to go shopping", "note for her: prefers mornings") — distinct from a care need/task or a lifestyle ' +
    "preference — set notesRecipient to whose note this is if a name is stated (else null), and notesText to the " +
    "exact note content stated, else null. " +
    '"edit_message" = wants to add/change the optional note sent TO THE CARE PROVIDER — this is the default for any ' +
    '"add/change a note" request that does NOT specifically name or imply a care recipient (matches the site\'s ' +
    'own single "Message to {care provider}" field, which is what most families mean by a plain "add a note" with no ' +
    'one else specified) — e.g. "add this note: running late today", "can you add a note saying thanks" both set ' +
    'newMessage to the actual note text (strip only a leading instruction like "add this note"/"add a note that " ' +
    'if present, e.g. "add this note. this is for a testing" -> newMessage "this is for a testing"). Set ' +
    "newMessage to the exact remaining text stated, else null if truly no text follows. " +
    '"other" = a genuine question, or anything that isn\'t a decision or a change to one of those things. ' +
    "Never invent a rate, name, note, care need, or preference the message doesn't state.",
    text
  );
  return parseJsonLoose(raw, "handleBkConfirm");
}

// Mirrors the site's own Edit button (which reveals every section for
// in-place changes rather than forcing a cancel-and-restart) — added
// 2026-09-13 after Hamse asked whether the recap supported editing. A
// correction ("actually make it $28/hr") is classified here as its own
// action, distinct from YES/NO/a genuine question, so it never gets
// mis-routed into the mid-flow question answerer or silently ignored.
const BK_CONFIRM_HELP =
  "I'm not sure what to change there. Say yes to send it, or tell me what to change: the rate, the schedule, the address, who it's for, " +
  "the care needs (for example \"add light housekeeping\"), or the note.";

async function handleBkConfirm(
  phone: string, chatId: string, text: string, session: AgentSession,
): Promise<void> {
  const data = await getFlowData(phone);

  // 2026-09-14 (live-caught, twice in one session): a bare "yes" against this
  // long, multi-section recap got misclassified by isBackOutRequest as a
  // cancel request — a probabilistic classifier call is too risky as the
  // ONLY gate on a money-moving confirm step. An unambiguous affirmative
  // (the same canonical word set approvalHandler.ts treats as a real YES
  // everywhere else) can never reasonably mean "cancel", so it skips both
  // the back-out check and the full classify call entirely and goes
  // straight to commit — removing the misclassification risk by construction
  // instead of hoping the model gets a borderline call right.
  const bareYes = text.trim().toUpperCase().replace(/[.!?]+$/g, "");
  let action: string | undefined;
  let parsed: any | null = null;
  if (TRIVIAL_CONFIRM_WORDS.has(bareYes)) {
    action = "confirm";
  } else {
    if (await isBackOutRequest(text, buildBookingRecap(data))) return handleBookingBackOut(phone, chatId, session);
    parsed = await classifyBkConfirmReply(text);
    action = parsed?.action as string | undefined;
  }

  if (action === "cancel") return handleBookingBackOut(phone, chatId, session);

  if (action === "edit_rate") {
    if (typeof parsed?.newRate === "number" && parsed.newRate > 0) {
      await mergeFlowData(phone, { hourlyRate: parsed.newRate });
      const updated = await getFlowData(phone);
      await sendMessage(chatId, `Got it — $${parsed.newRate}/hr.`);
      await sendMessage(chatId, buildBookingRecap(updated));
      return;
    }
    await mergeFlowData(phone, { editingFromConfirm: true });
    await updateStep(phone, "bk_ask_rate");
    await sendMessage(chatId, RATE_QUESTION(data.jobPostRate));
    return;
  }

  if (action === "edit_schedule") {
    // Change only what the message states (a new start date, new hours, new
    // days); anything not stated stays. Nothing stated → redo the schedule.
    const raw = await parseWithClaude(
      `Today is ${todayForModel()}. The family wants to change their booking's schedule. Return ONLY a JSON object: ` +
      '{"days": full weekday names or null, "startDate": "YYYY-MM-DD" or null, "time": {"start":"HH:MM","end":"HH:MM"} or null, ' +
      '"ongoing": true | false | null, "endDate": "YYYY-MM-DD" or null}. Fill ONLY what this message states; ' +
      '"time" is one time for all days (24-hour). Never invent anything.',
      text
    );
    const e = parseJsonLoose(raw, "handleBkConfirm.schedule") as any;
    const days: string[] | null = Array.isArray(e?.days) && e.days.length ? e.days.filter((d: unknown) => WEEKDAY_NAMES.includes(String(d))) : null;
    const startDate = validEarlyStart(e?.startDate);
    const time = validEarlyTime(e?.time);
    const endDate = validEarlyStart(e?.endDate);
    const ongoing = typeof e?.ongoing === "boolean" ? e.ongoing : null;
    if (days?.length || startDate || time || endDate || ongoing !== null) {
      const nextDays = days?.length ? days : (data.days ?? []);
      const patch: Partial<BookingFlowData> = { editingFromConfirm: true };
      if (days?.length) { patch.days = days; patch.noSchedule = false; if (!time) patch.dayTimes = {}; }
      if (startDate) patch.startDate = startDate;
      if (time) patch.dayTimes = timeForDays(nextDays, time);
      if (endDate) { patch.ongoing = false; patch.scheduleEndDate = endDate; }
      else if (ongoing !== null) { patch.ongoing = ongoing; if (ongoing) patch.scheduleEndDate = undefined; }
      await mergeFlowData(phone, patch);
      const now = await getFlowData(phone);
      const nd = now.days ?? [];
      const complete = nd.length > 0 && Boolean(now.startDate) && nd.every((d) => bookingTimeToMinutes(now.dayTimes?.[d]?.start) !== null);
      if (complete) {
        await mergeFlowData(phone, { editingFromConfirm: false });
        await updateStep(phone, "bk_confirm");
        await sendMessage(chatId, buildBookingRecap(await getFlowData(phone)));
        return;
      }
      if (!nd.length) {
        await updateStep(phone, "bk_ask_days");
        await sendMessage(chatId, DAYS_QUESTION(data.jobPostDays));
        return;
      }
      await continueSchedule(phone, chatId, session, "Got it.");
      return;
    }
    await mergeFlowData(phone, { editingFromConfirm: true });
    await updateStep(phone, "bk_ask_days");
    await sendMessage(chatId, "No problem, let's redo the schedule.");
    await sendMessage(chatId, DAYS_QUESTION(data.jobPostDays));
    return;
  }

  if (action === "edit_location") {
    await mergeFlowData(phone, { editingFromConfirm: true });
    await promptLocationEdit(phone, chatId, session);
    return;
  }

  if (action === "edit_recipients") {
    const names = Array.isArray(parsed?.recipientNames)
      ? (parsed.recipientNames as unknown[]).map(String).filter(Boolean)
      : [];
    if (names.length) {
      await applyRecipientSelection(phone, chatId, session, names);
      return;
    }
    await promptRecipientEdit(phone, chatId, session);
    return;
  }

  if (action === "edit_care_needs") {
    const addRaw = Array.isArray(parsed?.addCareNeeds) ? (parsed.addCareNeeds as unknown[]).map(String) : [];
    const removeRaw = Array.isArray(parsed?.removeCareNeeds) ? (parsed.removeCareNeeds as unknown[]).map(String) : [];
    if (!addRaw.length && !removeRaw.length) {
      await sendMessage(chatId, "What care need would you like to add or remove?");
      return;
    }
    const recipients = data.careRecipients ?? [];
    let targetIndex = 0;
    if (recipients.length > 1) {
      const stated = typeof parsed?.careNeedsRecipient === "string" ? parsed.careNeedsRecipient.trim().toLowerCase() : "";
      const idx = stated ? recipients.findIndex((r) => String(r.name ?? "").toLowerCase().startsWith(stated)) : -1;
      if (idx === -1) {
        await sendMessage(chatId, `Whose care needs would you like to change — ${recipients.map((r) => r.name).join(" or ")}?`);
        return;
      }
      targetIndex = idx;
    }
    const addNeeds    = addRaw.length ? normalizeCareNeeds(addRaw) : [];
    const removeNeeds = removeRaw.length ? normalizeCareNeeds(removeRaw) : [];
    // Something was asked for but none of it matched a care need: say so and list what can be added. Re-showing the same
    // recap unchanged read as "nothing happened" (live 2026-11-23: "add light house keeping" got the identical recap back).
    if (!addNeeds.length && !removeNeeds.length) {
      const have = new Set<string>(recipients.length ? (recipients[targetIndex]?.careNeeds as string[] | undefined) ?? [] : data.topLevelCareNeeds ?? []);
      const options = CANONICAL_CARE_CATEGORIES.slice(0, 8).filter((c) => !have.has(c));
      await sendMessage(chatId, `I couldn't match that to a care need. ${options.length ? `You can add: ${options.join(", ")}. ` : ""}Which would you like to add or remove?`);
      return;
    }
    const careChange = [
      addNeeds.length ? `Added ${addNeeds.join(", ")}.` : "",
      removeNeeds.length ? `Removed ${removeNeeds.join(", ")}.` : "",
    ].filter(Boolean).join(" ");

    // Single-household fallback shape (no per-recipient careRecipients array
    // at all) — edit the flat topLevelCareNeeds list directly.
    if (!recipients.length) {
      const merged = new Set(data.topLevelCareNeeds ?? []);
      for (const n of addNeeds) merged.add(n);
      for (const n of removeNeeds) merged.delete(n);
      await mergeFlowData(phone, { topLevelCareNeeds: Array.from(merged) });
      const updated = await getFlowData(phone);
      await sendMessage(chatId, careChange);
      await sendMessage(chatId, buildBookingRecap(updated));
      return;
    }

    const updatedRecipients = recipients.map((r, i) => {
      if (i !== targetIndex) return r;
      const existing = Array.isArray(r.careNeeds) ? (r.careNeeds as string[]) : [];
      const merged = new Set(existing);
      for (const n of addNeeds) merged.add(n);
      for (const n of removeNeeds) merged.delete(n);
      return { ...r, careNeeds: Array.from(merged) };
    });
    // Top-level careNeeds is a deduped union across every recipient (matches
    // the website's own booking_requests shape) — recomputed in-memory here,
    // no DB re-fetch needed since it's purely derived from careRecipients.
    const topLevelCareNeeds = Array.from(new Set(
      updatedRecipients.flatMap((r) => (Array.isArray(r.careNeeds) ? (r.careNeeds as string[]) : [])),
    ));
    await mergeFlowData(phone, { careRecipients: updatedRecipients, topLevelCareNeeds });
    const updated = await getFlowData(phone);
    await sendMessage(chatId, careChange);
    await sendMessage(chatId, buildBookingRecap(updated));
    return;
  }

  if (action === "edit_lifestyle") {
    const lifestyleText = typeof parsed?.lifestyleText === "string" ? parsed.lifestyleText.trim() : "";
    if (!lifestyleText) {
      await sendMessage(chatId, "What would you like to add for lifestyle & preferences?");
      return;
    }
    const recipients = data.careRecipients ?? [];
    if (!recipients.length) {
      // No per-recipient care plan on file to attach this to (fail-soft —
      // shouldn't normally happen once resolveRecipientAttribution always
      // populates careRecipients).
      await sendMessage(chatId, "I couldn't find a care plan to update that on. Want me to send it as is? Say yes, or no to hold off.");
      return;
    }
    let targetIndex = 0;
    if (recipients.length > 1) {
      const stated = typeof parsed?.lifestyleRecipient === "string" ? parsed.lifestyleRecipient.trim().toLowerCase() : "";
      const idx = stated ? recipients.findIndex((r) => String(r.name ?? "").toLowerCase().startsWith(stated)) : -1;
      if (idx === -1) {
        await sendMessage(chatId, `Whose lifestyle & preferences would you like to update — ${recipients.map((r) => r.name).join(" or ")}?`);
        return;
      }
      targetIndex = idx;
    }
    // Structures the free text into the same partial-lifestyle shape
    // update_care_plan already uses, so this stays consistent with how the
    // rest of Evia edits this same field outside the booking flow.
    const raw = await parseWithClaude(
      'Extract lifestyle & preference details from this message into a partial JSON object using ONLY these keys ' +
      '(omit any not mentioned): {"favoriteActivities": string[], "entertainment": string[], ' +
      '"enjoysConversation": boolean, "prefersQuiet": boolean, "familyInArea": boolean, "familyVisitFreq": string, ' +
      '"friendsVisitors": boolean, "friendsVisitFreq": string, "hasAppointments": boolean, "appointmentsDetails": ' +
      "string}. Return ONLY the JSON object. Never invent details the message doesn't state.",
      lifestyleText,
    );
    const parsedLifestyle = (parseJsonLoose(raw, "handleBkConfirm.lifestyle") ?? {}) as Record<string, unknown>;
    const updatedRecipients = recipients.map((r, i) => {
      if (i !== targetIndex) return r;
      const existing = (r.lifestyle && typeof r.lifestyle === "object") ? (r.lifestyle as Record<string, unknown>) : {};
      const merged: Record<string, unknown> = { ...existing };
      for (const [key, value] of Object.entries(parsedLifestyle)) {
        if (value === null || value === undefined) continue;
        // Array fields (favoriteActivities/entertainment) union with
        // whatever's already there; scalar fields (booleans/strings) replace.
        if (Array.isArray(value)) {
          const existingArr = Array.isArray(existing[key]) ? (existing[key] as unknown[]) : [];
          merged[key] = Array.from(new Set([...existingArr, ...value]));
        } else {
          merged[key] = value;
        }
      }
      return { ...r, lifestyle: merged };
    });
    await mergeFlowData(phone, { careRecipients: updatedRecipients });
    const updated = await getFlowData(phone);
    await sendMessage(chatId, buildBookingRecap(updated));
    return;
  }

  if (action === "edit_notes") {
    const notesText = typeof parsed?.notesText === "string" ? parsed.notesText.trim() : "";
    if (!notesText) {
      await sendMessage(chatId, "What would you like the note to say?");
      return;
    }
    if (isMedicationInstruction(notesText)) {
      await sendMessage(chatId, `${MEDICATION_INSTRUCTION_MESSAGE} What would you like the note to say instead?`);
      return;
    }
    const recipients = data.careRecipients ?? [];
    if (!recipients.length) {
      await sendMessage(chatId, "I couldn't find a care plan to update that on. Want me to send it as is? Say yes, or no to hold off.");
      return;
    }
    let targetIndex = 0;
    if (recipients.length > 1) {
      const stated = typeof parsed?.notesRecipient === "string" ? parsed.notesRecipient.trim().toLowerCase() : "";
      const idx = stated ? recipients.findIndex((r) => String(r.name ?? "").toLowerCase().startsWith(stated)) : -1;
      if (idx === -1) {
        await sendMessage(chatId, `Whose notes would you like to update — ${recipients.map((r) => r.name).join(" or ")}?`);
        return;
      }
      targetIndex = idx;
    }
    // Matches the site's own Notes field — a single free-text box that's
    // overwritten, not appended to (unlike care needs/lifestyle, which merge).
    const updatedRecipients = recipients.map((r, i) => (i === targetIndex ? { ...r, notes: notesText.slice(0, 500) } : r));
    await mergeFlowData(phone, { careRecipients: updatedRecipients });
    const updated = await getFlowData(phone);
    await sendMessage(chatId, buildBookingRecap(updated));
    return;
  }

  if (action === "edit_message") {
    if (typeof parsed?.newMessage === "string" && parsed.newMessage.trim()) {
      if (isMedicationInstruction(parsed.newMessage)) {
        await sendMessage(chatId, `${MEDICATION_INSTRUCTION_MESSAGE} What would you like the note to say instead?`);
        return;
      }
      await mergeFlowData(phone, { message: parsed.newMessage.trim().slice(0, 500) });
      const updated = await getFlowData(phone);
      await sendMessage(chatId, buildBookingRecap(updated));
      return;
    }
    await updateStep(phone, "bk_ask_message");
    await sendMessage(chatId, MESSAGE_QUESTION(data.caregiverName));
    return;
  }

  if (action !== "confirm") {
    // 2026-09-13 (live-caught, "it's keep repeating"): re-sending the WHOLE
    // recap after every genuine mid-flow question made the confirm step
    // feel like a broken record. A real question gets answered plus a SHORT
    // reminder now — only a truly unclassifiable reply re-shows the full
    // recap, to help the family re-orient when nothing else matched.
    if (await isQuestionOrOther(text, CONFIRM_QUESTION_FALLBACK)) {
      await sendMessage(chatId, await answerQuestionMidFlow(text, data.caregiverName));
      await sendMessage(chatId, CONFIRM_QUESTION_FALLBACK);
      return;
    }
    // Nothing matched: say what can be changed instead of silently repeating the whole recap (live 2026-11-23: "I want to add
    // additional care. What are my other options", "Can you change care needs" each got the same recap back, unchanged).
    await sendMessage(chatId, BK_CONFIRM_HELP);
    return;
  }

  // YES — commit. The website's own Send Booking write (bookingSend.ts's
  // sendBookingRequest — the exact booking_requests / hire_decisions /
  // job_applications side effects of PostsPage.tsx's handleSendBooking). No
  // MCP tool, no pending-action gate, no agent_tasks staging: this flow owns
  // its own confirm step, and everything after the write is the site's own
  // machinery (onBookingRequestWrite notifies the caregiver, they accept on
  // their My Bookings page, onBookingAccepted generates the shifts).
  const clientId = session.userId as string | undefined;
  if (!clientId) {
    await sendMessage(chatId, "I couldn't find your account to send this booking. Please try again.");
    return;
  }
  // PostsPage.tsx handleSendBooking runs inside gate('booking', caregiverName) — re-checked at send time.
  if (await enforceClientGate(phone, chatId, clientId, "booking", data.caregiverName)) return;
  // A card must be on file before a request goes out (the family is only charged after a visit; with no card that
  // charge failed after the care provider had worked). The flow is kept, so adding the card and texting YES sends it.
  if (await holdForCard(chatId, clientId, data.caregiverName)) return;
  // Resend: the site's isResend branch updates the SAME booking_requests
  // doc — no new doc (2026-09-16).
  if (data.resendBookingRequestId) return commitResend(phone, chatId, session, data);
  try {
    const { sendBookingRequest } = await import("./bookingSend");
    // Site shape: dayShiftTimes is an ARRAY of blocks per day, keyed by the
    // 3-letter abbreviation ("Tue") — normDay is shiftGenerator.ts's own
    // normalizer, so this can never drift from what generates the shifts.
    const dayShiftTimes = Object.fromEntries(
      Object.entries(data.dayTimes ?? {}).map(([day, t]) => [normDay(day), [t]])
    );
    const scheduleDays = Object.keys(dayShiftTimes).sort((a, b) => DAY_ORDER.indexOf(a) - DAY_ORDER.indexOf(b));
    const result = await sendBookingRequest({
      clientId,
      caregiverId:          data.caregiverId,
      caregiverName:        data.caregiverName,
      jobId:                data.jobId ?? null,
      jobTitle:             data.jobTitle ?? "",
      interviewId:          data.interviewId ?? null,
      ...(data.applicationId ? { applicationId: data.applicationId } : {}),
      address:              data.careLocation ?? "",
      rate:                 data.hourlyRate ?? null,
      careNeeds:            data.topLevelCareNeeds ?? [],
      careRecipients:       data.careRecipients ?? [],
      lifestylePreferences: data.lifestylePreferences ?? [],
      emergencyContact:     data.emergencyContact ?? null,
      schedule: {
        // PostsPage.tsx: no timed days → fall back to the job post's days; startDate stays null until set.
        days:          scheduleDays.length ? scheduleDays : (data.jobPostDays ?? []).map(normDay),
        startDate:     data.startDate ?? null,
        endDate:       data.ongoing ? null : (data.scheduleEndDate ?? null),
        ongoing:       data.ongoing === true,
        dayShiftTimes,
      },
      notes: data.message ?? null,
    }, { source: "bookingFlow" });

    await clearFlow(phone);

    if (!result.ok) {
      if (result.reason === "caregiver_not_bookable") {
        const reviewDaysLabel = result.daysInReview > 0
          ? `${result.daysInReview} day${result.daysInReview !== 1 ? "s" : ""} in review`
          : "just submitted";
        await sendMessage(chatId,
          `${data.caregiverName}'s background check is still in progress (${reviewDaysLabel}), so I couldn't send this yet — ` +
          `nothing was sent. I'll let you know the moment it clears.`);
        return;
      }
      if (result.reason === "unavailable") {
        await sendMessage(chatId, `${CONTACT_UNAVAILABLE_TEXT} Your booking request wasn't sent.`);
        return;
      }
      if (result.reason === "already_pending") {
        await sendMessage(chatId,
          `You already have a booking request pending with ${data.caregiverName}, so I didn't send a second one. ` +
          `It's on your My Bookings page, on the Requests tab.`);
        return;
      }
      await sendMessage(chatId,
        `You already have an active booking with ${data.caregiverName}, so I didn't send a second one. ` +
        `Your visits are on your My Bookings page.`);
      return;
    }

    await import("../utils/knownNames").then((m) => m.addKnownNames(phone, [data.caregiverName])).catch(() => {});
    await sendMessage(chatId,
      `Sent — ${data.caregiverName} has your booking request. Nothing is booked until they accept; ` +
      `I'll text you as soon as they respond. It's on your My Bookings page, on the Requests tab too.`);
  } catch (err) {
    console.error("[bookingFlow] sendBookingRequest error:", err);
    await sendMessage(chatId, await generateCaraMessage({
      audience: "family",
      language: (session as any)?.preferredLanguage === "es" ? "es" : "en",
      context: "Something went wrong while sending the family's booking request. Warmly apologize and ask them to try again.",
      fallback: "Sorry, I ran into a problem sending that booking request. Please try again.",
      maxTokens: 70,
    }));
  }
}

/** True (and the family is told how to add a card) when there is no card on file. A failed check, or a test account
 * an admin marked "no card needed" (`users/{uid}.noCardNeeded`), lets the booking through. */
export async function holdForCard(chatId: string, clientId: string, caregiverName: string): Promise<boolean> {
  let hasCard = true;
  try {
    const { getPaymentMethodStatusFor, noCardNeededFor } = await import("../stripe");
    // A test account an admin marked "no card needed" books without one.
    if (await noCardNeededFor(clientId)) return false;
    hasCard = (await getPaymentMethodStatusFor(clientId)).hasCard;
  } catch (err) {
    console.warn("[bookingFlow] card check failed; sending anyway", err instanceof Error ? err.message : err);
    return false;
  }
  if (hasCard) return false;
  let link = "";
  try {
    const { createCardSetupUrlFor } = await import("../stripe");
    link = await createCardSetupUrlFor(clientId, "/client/payments");
  } catch (err) {
    console.warn("[bookingFlow] card setup link failed", err instanceof Error ? err.message : err);
  }
  await sendMessage(chatId,
    `I need a card on file before I can send this to ${caregiverName}. You're only charged after a visit, when you approve the hours. ` +
    (link ? `Add one here: ${link}\n\nThen text me YES and I'll send the request.` : `You can add one on your Payments page, then text me YES and I'll send the request.`));
  return true;
}
