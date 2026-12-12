import * as admin from "firebase-admin";
import { SERVICE_FEE_PERCENT_LABEL } from "../billing/config";
import { coerceToolInput } from "./coerceToolInput";
import { randomUUID } from "crypto";
import { requestVideoInterview, VideoInterviewRequestError, resolveCaregiverForInterview } from "../agents/videoInterviewRequest";
import { logHealthDataAccessed, logAudit } from "../observability/auditLog";
import {
  readMemoryFile,
  writeMemoryFile,
  editMemoryFile,
  deleteMemoryFile,
  searchMemoryHybrid,
  getMemoryContext,
  listMemoryFiles,
  isTransientToolFile,
  MemoryFile,
  MEMORY_QUERY_RECONCILIATION_COPY,
} from "../memory/memoryFiles";
import { getPreferences } from "../memory/preferences";
import { isHighRisk, proposePendingAction, buildPendingActionStub, getPendingActionById, isConfirmedActionValid } from "../agents/pendingActions";
import { claimToolExecution, settleToolExecution, toolExecutionKey } from "./toolExecutionLedger";
import { pauseCaregiver, reactivateCaregiver } from "../agents/pauseAccount";
import { resolveCaregiverPhone } from "../utils/caregiverPhone";
import { businessTodayStr, parseScheduledTimeMs, formatInterviewTime, formatHHMMForDisplay, weekdayForDate } from "../utils/scheduledTime";
import { loadReschedulableShift, proposeShiftReschedule, isShiftOverdue, shiftDisplayStatus, acceptRescheduleProposal, clearRescheduleProposal, findCaregiverOwnShiftConflict } from "../agents/shiftReschedule";
import { listActiveBookings } from "../agents/activeBookings";
import { listClientInterviews } from "../agents/interviewsTab";
import { presentCaregiverSearch, searchCaregivers } from "../agents/caregiverSearch";
import {
  readCarePlanPage, resolveRecipient, savePlanSection, setRecipientLocation, addRecipient, removeRecipient,
  saveEmergencyContacts, confirmCarePlanReviewed, toCareType,
} from "../agents/carePlanPage";
import { SERVICE_LABELS as CARE_TYPE_LABELS, CHILD_SERVICE_LABELS, AGE_RANGES, CANONICAL_SERVICES, serviceListsForKinds, serviceLabel as careServiceLabel, CARE_KIND_LABEL, ageRangeFromWords, ageRangeLabel, STAGE_HEADING, OTHER_KIND_QUESTION, JOB_DESCRIPTION_MAX_CHARS } from "../agents/caregiverServiceLabels";
import { cancelVisit, cancelWholeBooking, cancelPendingRequest, cancelPendingAmendment, withdrawReplacementRequest } from "../agents/bookingCancel";
import { createScheduleAmendment, loadCaregiverAvailability, checkVisitBlock, normDayAbbr, blockToRange, describeBlock, describeRange, ABBR_TO_FULL as VISIT_DAY_FULL, type TimeBlock as VisitTimeBlock } from "../agents/visitRequest";
import { resetShiftPaymentForRetry } from "../billing/shiftPaymentRetry";
import { getSeniorProfileWithSource } from "../data/seniorProfileRepository";

// U6/U7 — CONFIRMED, externally-irreversible tools whose side effect must fire
// at most once per confirmation. When one runs as a confirmed action, its
// execution is keyed in the tool_execution_ledger (mcp/toolExecutionLedger.ts)
// so a replay (duplicate "YES", Linq redelivery, approvalHandler re-invoke)
// returns the cached result instead of re-submitting.
//
// INVARIANT (enforced by toolCapabilities.test.ts): every entry MUST be a real
// MCP tool AND high-risk — otherwise it never receives a _confirmedActionId and
// this guard is dead code. That guard caught the original mis-wiring: payouts
// (payouts) are NOT confirmation-gated (they carry their own
// idempotency — payoutCommon.executeInstantPayout's replay window + doc-keyed
// Stripe idempotency key, appointmentId dedup), so keying them here did
// nothing. This ledger is defense-in-depth layered over claimPendingAction's
// single-fire claim. Empty since perform_web_action (the one tool that needed
// it — a double-fire hit a third party) was removed 2026-09-05; add a future
// confirmed-and-irreversible third-party-facing tool here if one is built.
export const IDEMPOTENT_CONFIRMED_TOOLS = new Set<string>([]);
import { runEphemeralSubAgent, buildTaskToolDescription, getPublicSubAgentNames, INTERNAL_SUB_AGENT_NAMES } from "../agents/ephemeralSubAgents";
import { getAppUrl } from "../config/appUrl";
import { caregiverAnnualAmount, clientMonthlyAmount, clientMonthlyDisplay } from "../config/pricing";
import { logAgentAction } from "../observability/actionLedger";
import { createCaraOpsAlert } from "../observability/caraOpsAlerts";

const db = admin.firestore();

// Shared literal union for structured tool failures (see toolError below).
type ToolErrorCode = "NOT_FOUND" | "PERMISSION_DENIED" | "INVALID_INPUT" | "UNAVAILABLE" | "CONFLICT" | "FORBIDDEN" | "RATE_UNKNOWN" | "IDENTITY_REQUIRED" | "MEMBERSHIP_REQUIRED" | "BACKGROUND_REQUIRED" | "TRANSPORT_REQUIRED" | "RATE_LIMITED";

// Legacy prod caregiver docs can carry hourlyRate as a STRING ("25", "$25"):
// the onboarding correction path stored the raw user text whenever Number()
// failed to parse it (onboardingConversation.ts), and update_signup_field
// Shared with the scripted booking flow (bookingFlow.ts / bookingResolution.ts)
// — both were found still carrying the exact hardcoded-$20-fallback pattern
// R9 (below) already killed here; extracting this to utils/caregiverRate.ts
// means all three booking-creating call sites can never drift apart again.
import { resolveCaregiverRate as resolveCaregiverRateShared } from "../utils/caregiverRate";
// Booking resolution helpers live in bookingResolution.ts (one home, shared
// with the scripted bookingFlow.ts, which owns the whole booking conversation
// and the site's Send Booking write since 2026-09-17).
import { bookingTimeToMinutes } from "../agents/bookingResolution";
import { isMedicationInstruction, MEDICATION_INSTRUCTION_MESSAGE } from "../utils/medicationInstruction";
import { containsContactDetails, CONTACT_DETAILS_MESSAGE } from "../utils/contactDetails";

// Resolve caregiver name + hourly rate from the caregiver doc. Mirrors the
// name fallbacks used by the live `request_booking` path (name/fullName) so a
// quote and the eventual booking agree.
//
// R9 (hallucination hardening 2026-07-17): when NO hourlyRate is on file this
// returns a structured RATE_UNKNOWN error instead of the old silent $20
// default. A fabricated rate here became a fabricated quote AND a fabricated
// booking charge — the agent must ask for / confirm the real rate instead.
// String rates that parse cleanly (legacy docs) coerce via coerceHourlyRate
// and flow exactly like numeric rates — quote and booking agree either way.
// Thin wrapper over the shared core: only this file's ToolErrorCode-typed
// contract (NOT_FOUND vs RATE_UNKNOWN vs INVALID_INPUT) lives here.
async function resolveCaregiverRate(
  caregiverId: string,
): Promise<{ ok: true; caregiverName: string; hourlyRate: number } | { ok: false; code: ToolErrorCode; message: string }> {
  if (!caregiverId) return { ok: false, code: "INVALID_INPUT", message: "caregiverId is required" };
  const result = await resolveCaregiverRateShared(caregiverId);
  if (result.ok) return result;
  const code: ToolErrorCode = result.message === "care provider not found" ? "NOT_FOUND" : "RATE_UNKNOWN";
  return { ok: false, code, message: result.message };
}


// ── Tool definitions (Anthropic tool_use format) ──────────────────────────────

export interface McpTool {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const MCP_TOOLS: McpTool[] = [
  {
    name: "get_senior_profile",
    description: "Get the profile of the care recipient: name and care needs (non-medical — no diagnoses or medications exist).",
    input_schema: {
      type: "object",
      properties: {
        seniorId: { type: "string", description: "The senior's user ID" },
      },
      required: ["seniorId"],
    },
  },
  {
    name: "list_household_seniors",
    description: "The recipient tabs on the website's Care Plan page — everyone this family arranges care for (name, relationship, which one is primary). Use when a family manages care for more than one person and you need to know who's on file; get_care_plan returns the same list with each recipient's plan.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID" },
      },
      required: ["clientId"],
    },
  },
  {
    name: "get_current_visit",
    description:
      "The visit happening RIGHT NOW (and the next one), already worked out — use this, not get_upcoming_appointments, for 'do I have a visit/shift in progress', " +
      "'when does the shift end', 'is <care provider> there/started', 'how long has it been', 'how many tasks are done / what's left', 'what are the notes so far'. " +
      "Returns `sentence` — a finished, correct answer built from the visit record. Send it (reworded warmly if you like) and add NOTHING that is not in this result: " +
      "no times, task counts or names beyond what it says. A family passes clientId; a care provider passes caregiverId.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The family's user ID (family asking)" },
        caregiverId: { type: "string", description: "The care provider's user ID (care provider asking)" },
      },
    },
  },
  {
    name: "get_upcoming_appointments",
    description: "Get a client's upcoming visits — the same list the website's My Bookings > Active Bookings shows under UPCOMING SHIFTS: scheduled and in-progress visits AND any visit marked 'needs_replacement' (the care provider cancelled it). Each result carries its id (the shiftId) and status — use that id for manage_booking (cancel_visit/propose_reschedule) and, for a needs_replacement visit, for get_callout_backups.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID" },
      },
      required: ["clientId"],
    },
  },
  {
    name: "find_nearby_caregivers",
    description:
      "The website's Find Care Providers page (Find Care), exactly: the same care provider pool, the same filter panel and " +
      "the same sort. Call it ANY time a family asks to see, browse or find care providers — browsing is not gated on " +
      "identity or membership (only Message / Request Interview are, and those tools gate themselves). Filters mirror " +
      "the page: query (name, city or zip search box), maxDistanceMiles (slider, default 50), maxHourlyRate (slider, " +
      "default 75; 100 = no cap), minRating (Any/3/4/4.5), minExperienceYears (Any/1/3/5/10), transportationOnly (the Specialties › Transportation box: care providers whose Transportation is live — offered and driving record clear), specialties (any of), languages " +
      "(any of), sortBy (rating = Highest rated, the default; price-low; price-high), favoritesOnly (the Favorites tab). " +
      "Every care provider shown is already background-check cleared — never ask the family whether they want that. " +
      "It texts the family the page: a '<N> care providers found' line, then one card per care provider (name, rate, rating, " +
      "experience, location, specialties, verification, and the card's button state: Request Interview / Active " +
      "Booking / Interview requested / Re-book) with a tappable profile link, and records them in pendingMatches. It " +
      "does NOT hide anyone the family already met — same as the page; use offset (with the same filters) for 'show " +
      "me more'. Never repeat the names/rates/links in your reply; follow the instruction in its result. NOT for a " +
      "visit the care provider cancelled (a 'Needs Replacement' visit) — that is start_replacement_flow.",
    input_schema: {
      type: "object",
      properties: {
        clientId:           { type: "string", description: "The client's user ID" },
        query:              { type: "string", description: "The page's search box — matches name, city, state or zip." },
        maxDistanceMiles:   { type: "number", description: "Distance slider (default 50)." },
        maxHourlyRate:      { type: "number", description: "Max rate slider (default 75; 100 or more = no cap)." },
        minRating:          { type: "number", description: "Rating pills: 3, 4 or 4.5 (omit for Any)." },
        minExperienceYears: { type: "number", description: "Experience: 1, 3, 5 or 10 (omit for Any)." },
        transportationOnly: { type: "boolean", description: "Transportation only — care providers offering it with a cleared driving record (the page's Specialties › Transportation box)." },
        specialties:        { type: "array", items: { type: "string" }, description: `Care services — any from either list. Senior care: ${CARE_TYPE_LABELS.join(", ")}. Child care: ${CHILD_SERVICE_LABELS.join(", ")}.` },
        careType:           { type: "string", enum: ["senior", "child"], description: "The optional Care type view filter at the top of the panel, for anyone: only care providers whose services cover senior care, or only those whose services cover child care. Leave it out to see everyone (the default)." },
        languages:          { type: "array", items: { type: "string" }, description: "Languages — any of." },
        sortBy:             { type: "string", enum: ["rating", "price-low", "price-high"], description: "Sort by: Highest rated (default), Price: Low to High, Price: High to Low." },
        favoritesOnly:      { type: "boolean", description: "The Favorites tab — only care providers the family has hearted." },
        offset:             { type: "number", description: "Skip this many results — for 'show me more' with the SAME filters." },
        limit:              { type: "number", description: "Cards to text this turn (default 4, max 10)." },
      },
      required: ["clientId"],
    },
  },
  {
    // Merged with the former get_caregiver_reviews (2026-09-03, to make room
    // for find_nearby_caregivers under OpenAI's 128-tool cap) — reviews are
    // now always included alongside the profile fields, one lookup instead
    // of two for what's almost always wanted together.
    name: "get_caregiver_info",
    description:
      "The website's care provider profile page (/client/care-provider/{id}) as data, exactly as this family sees it: header (name, rating or 'No reviews yet', badges, city, " +
      "$rate/hr · $billed/hr), About + languages, Care Services, Rates (1 / 2 / 3+ people, each with the billed figure), experience, Weekly Availability blocks, Background, " +
      "Location & Travel, recent Reviews, and the buttons the page shows this family (Active Booking / Re-book / Interview Requested / Request Interview; Message; Leave a Review). " +
      "Use for any question about a specific care provider. Quote only what is in the result; `summary` is the page in one paragraph.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's ID" },
        clientId:    { type: "string", description: "The family viewing the page (auto-injected) — decides which buttons the page shows them" },
        reviewLimit: { type: "number", description: "Max recent reviews to include (default 5, max 20 — the page lists 20)" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "contact_support",
    description:
      "Put the person in touch with RosalyCares' human team — the website's 'Message our team' button. Use it the moment someone asks for a person, a human, " +
      "support, a manager, or to complain about RosalyCares; or when they raise something you must not handle yourself (a safety worry about a care provider, a billing " +
      "dispute you cannot settle, an accusation). Pass their words as `message`. It writes into their support room (the same room the website button opens); " +
      "the team is alerted and replies are texted back to them. Then tell them, in one line, that the team has it and will reply here by text — do NOT promise a time.",
    input_schema: {
      type: "object",
      properties: {
        userId:  { type: "string", description: "The person's user ID (client or care provider)" },
        message: { type: "string", description: "What they want the team to know — their own words, verbatim where possible" },
      },
      required: ["userId", "message"],
    },
  },
  {
    name: "get_notifications",
    description:
      "The website's notification bell as data, for a family OR a care provider: their notifications newest first (chat messages excluded — the Inbox owns them), the unread count, and for each one the " +
      "page the bell opens (page.label / page.path) — the care provider's pages for a care provider (My Bookings, Jobs › Interviews, Payments, Account Settings), the family's for a family. Use when they ask what's new, what a notification was about, or to clear the bell. action: list (default) | mark_all_read " +
      "(the bell's Mark all read) | mark_read (one, needs notificationId) | delete (the trash icon on one, needs notificationId).",
    input_schema: {
      type: "object",
      properties: {
        userId:         { type: "string", description: "The user's ID — the family's userId or the care provider's caregiverId (the same uid; auto-injected)" },
        role:           { type: "string", enum: ["client", "caregiver"], description: "Whose bell: 'caregiver' in a care provider conversation. Defaults to the user's recorded role." },
        action:         { type: "string", enum: ["list", "mark_all_read", "mark_read", "delete"], description: "Default list" },
        notificationId: { type: "string", description: "For mark_read / delete: the id from a previous list" },
        show:           { type: "number", description: "How many to include in the summary line (default 5; items always has all of them)" },
      },
      required: ["userId"],
    },
  },
  {
    name: "get_account_settings",
    description:
      "The website's Account Settings page as data, row by row: profile photo, name + joined date, membership plan, identity check, recovery email, mobile phone, location, " +
      "blocked users, and delete account — each with the tool that is that row's Edit (actions[]). Use before answering anything about the family's own account details " +
      "or before changing one, and quote only what it returns.",
    input_schema: { type: "object", properties: { userId: { type: "string", description: "The family's user ID (auto-injected)" } }, required: ["userId"] },
  },
  {
    name: "get_membership_page",
    description:
      `The website's Membership page exactly: the plan card (Standard Plan, ${clientMonthlyDisplay()}), status, next billing date — or the end date once ` +
      "a cancel is scheduled — and the buttons for that state (Select a plan / Cancel + Manage / Reactivate + Manage). Use for any question " +
      "about the membership: is it active, when it renews, when it ends, what it costs. 'manage' (card, invoices) is get_payment_update_link; " +
      "cancel/reactivate is set_subscription_status; 'select_plan' is send_onboarding_link (payment).",
    input_schema: {
      type: "object",
      properties: {
        userId: { type: "string", description: "The user's ID" },
      },
      required: ["userId"],
    },
  },
  {
    name: "get_caregiver_booking_rate",
    description: "Look up a care provider's name and hourly rate. Read-only — books nothing. Use this when the family asks what a care provider charges, before quoting or committing a booking.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "start_replacement_flow",
    description:
      "THE way to handle a visit marked 'Needs Replacement' (the care provider cancelled it): starts RosalyCares' own scripted " +
      "flow that walks the website's Find Replacement modal step for step — it texts the family each candidate's " +
      "profile card (Care Team first, then nearby matches, never the care provider who cancelled), asks which one and " +
      "whether to keep the visit's date/time or change it, shows a recap, and only on the family's YES sends the " +
      "replacement booking request (the same booking_requests write the modal's Request button makes). No interview " +
      "step exists in this flow. Get the shiftId from get_upcoming_appointments (the visit whose status is " +
      "'needs_replacement') if you don't have it. This tool ALREADY TEXTS THE FAMILY itself — send NOTHING else this " +
      "turn. The flow then owns the conversation until it finishes or the family backs out.",
    input_schema: {
      type: "object",
      properties: {
        shiftId: { type: "string", description: "The shift (visit) that needs a replacement — status 'needs_replacement'." },
      },
      required: ["shiftId"],
    },
  },
  {
    name: "start_cancel_flow",
    description:
      "Cancel something on the family's My Bookings page — the website's own cancel buttons, step for step: it reads " +
      "what can be cancelled right now (an upcoming visit, a Needs Replacement visit = Skip, a whole active booking, a " +
      "pending booking request, a pending replacement request, a pending schedule-change request), asks which one if " +
      "more than one could be meant, confirms with the site's own dialog wording, and only on YES makes the site's " +
      "own write. Pass initialText = the family's message so 'cancel Thursday's visit' picks the right one. This tool " +
      "ALREADY TEXTS THE FAMILY — send NOTHING else this turn. For an interview, use cancel_interview instead.",
    input_schema: {
      type: "object",
      properties: {
        initialText: { type: "string", description: "The family's own message asking to cancel, verbatim." },
      },
    },
  },
  {
    name: "start_correction_flow",
    description:
      "Correct a care provider's submitted timesheet — clock-in/out AND the additional charges (adjust an amount or remove one, exactly what the modal allows) — the website's Timesheets 'Review submitted hours' modal, step for " +
      "step. Starts RosalyCares' scripted flow: which timesheet (only if more than one is waiting), the proposed clock-in (KEEP = as " +
      "submitted), the proposed clock-out, an optional reason, a recap with the proposed total and pay, then YES sends the " +
      "SAME propose_correction write the modal makes (the care provider has 24h to accept or counter; silence auto-accepts). If the " +
      "care provider already sent a COUNTER, the flow offers exactly the modal's two buttons: ACCEPT or ESCALATE. Use this the " +
      "moment a family says any clock-in/out, hours or pay on a submitted timesheet is wrong ('change the clock in time', " +
      "'she left at 10:30 not 10:38', 'the hours are off') — pass initialText = their message so times they already gave are " +
      "used. This tool ALREADY TEXTS THE FAMILY — send NOTHING else this turn. review_shift_hours stays for a plain approve.",
    input_schema: {
      type: "object",
      properties: {
        initialText:   { type: "string", description: "The family's own message about the timesheet, verbatim." },
        appointmentId: { type: "string", description: "Optional — the shiftHours id if the family named a specific timesheet." },
      },
      required: [],
    },
  },
  {
    name: "start_visit_request_flow",
    description:
      "Add an extra visit (a new day, or new days, and times) to a booking the care provider has already accepted — the " +
      "website's 'Request Visit' button (My Calendar header, My Bookings header and each Active Bookings card), step for step. Starts RosalyCares' scripted flow: which care provider (only " +
      "those with an active booking), which booking if they have more than one, the day(s), the time(s) per day " +
      "(refusing anything that overlaps an existing visit with that care provider or a time they're booked elsewhere, and " +
      "flagging times outside their usual availability), start date, ongoing or end date, an optional note, then a " +
      "recap; only on YES does it write the booking_amendments request the care provider must accept. Pass initialText = " +
      "the family's own message so a day/time they already said is used. This tool ALREADY TEXTS THE FAMILY — send " +
      "NOTHING else this turn. Do NOT call request_schedule_amendment yourself for a family's ask.",
    input_schema: {
      type: "object",
      properties: {
        initialText: { type: "string", description: "The family's own message asking for the visit, verbatim." },
        caregiverId: { type: "string", description: "Optional — the care provider the family named." },
        bookingRequestId: { type: "string", description: "Optional — the booking the family means (from get_active_bookings), e.g. when they point at one booking; the flow then skips the care provider and booking questions like the card's own Request Visit button." },
      },
    },
  },
  {
    name: "get_calendar",
    description:
      "The family's My Calendar page for a date range, exactly: every visit (shifts, all statuses) in the range with the " +
      "page's display status (scheduled / in-progress / overdue / completed / cancelled — 'overdue' is a scheduled visit whose " +
      "time has passed with no check-in) plus every interview the page shows (requested/accepted/in-progress/completed). Each " +
      "visit carries what the page's click-through popover shows — care provider, time, address, care recipients, care needs vs " +
      "tasksCompleted, actual start/end and completion notes once done — and 'actions' = its buttons (scheduled: message, " +
      "cancel; completed: message). Each interview carries type, the page's status label (requested → Pending), the linked " +
      "job title/location, the Google Meet link, and 'actions' (join_video_call, message, cancel while pending/accepted). Use " +
      "for 'what's on my calendar this week / next week / in October', 'how many visits in September', 'what happened last " +
      "week'. Defaults to today through the next 6 days; max 62 days. Adding a visit is start_visit_request_flow (the page's " +
      "'+ Request Visit' button).",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string" },
        fromDate: { type: "string", description: "YYYY-MM-DD (default today)" },
        toDate:   { type: "string", description: "YYYY-MM-DD (default fromDate + 6 days)" },
      },
      required: ["clientId"],
    },
  },
  {
    name: "start_reschedule_flow",
    description:
      "THE way to move an existing scheduled VISIT (paid care at the home — never an interview; for an interview use list_interviews + reschedule_interview) to a different day/time (the website's own Reschedule button on " +
      "My Bookings > Active Bookings > UPCOMING SHIFTS): starts RosalyCares' scripted flow, which reads the family's REAL " +
      "upcoming scheduled visits fresh from the database (never from memory), asks which one if more than one could " +
      "be meant, asks the new day + start/end time if not already given, checks it doesn't overlap another visit " +
      "with the same care provider that day (same check as the site), shows a recap, and only on the family's YES writes " +
      "the proposal (reschedulePending*; the real time changes only when the care provider accepts). Pass initialText = " +
      "the family's own message so their visit choice and new time are read from what they actually said; pass shiftId " +
      "only when you are certain which visit (a 'scheduled' one — never a 'needs_replacement' one). This tool ALREADY " +
      "TEXTS THE FAMILY itself — send NOTHING else this turn. The flow then owns the conversation until it finishes.",
    input_schema: {
      type: "object",
      properties: {
        initialText: { type: "string", description: "The family's own message asking for the move, verbatim." },
        shiftId:     { type: "string", description: "Optional — the scheduled visit's id from get_upcoming_appointments, only when unambiguous." },
        date:        { type: "string", description: "Optional YYYY-MM-DD the family asked to move it to." },
        startTime:   { type: "string", description: "Optional HH:MM 24-hour new start." },
        endTime:     { type: "string", description: "Optional HH:MM 24-hour new end." },
      },
    },
  },
  {
    name: "start_resend_booking_flow",
    description:
      "Resend a booking request the care provider declined or the family cancelled — the website's own 'Resend' row on " +
      "Care Requests > Interviews ('Visit cancelled' / 'Care Provider declined' + Resend). Starts RosalyCares' scripted booking " +
      "flow PRE-FILLED from that request (same as the site's 'Resend Booking Request' modal): the family sees the full " +
      "recap, can change rate/schedule/location/recipients/note, and on YES the SAME booking_requests doc goes back to " +
      "'pending' (isResend: true). Pass caregiverId when the family named one; omit it to consider every resendable " +
      "request. If more than one could be resent, the flow asks which with a numbered list. This tool ALREADY TEXTS THE " +
      "FAMILY — send NOTHING else this turn. Never use start_booking_flow for a resend.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:      { type: "string", description: "Optional — the care provider the family named." },
        bookingRequestId: { type: "string", description: "Optional — only when you already know the exact declined/cancelled booking_requests id." },
      },
    },
  },
  {
    name: "start_booking_flow",
    description:
      "Start RosalyCares' own scripted, step-by-step booking flow — the PREFERRED way to send a booking request once " +
      "the family is ready to move forward (e.g. right after a 'strong' submit_interview_feedback result, or when " +
      "they ask to book/hire a care provider). Every booking must trace back to a completed interview, same as the " +
      "site (there is no 'Send Booking' button without one) — this tool finds and, if needed, asks which one. " +
      "Both caregiverId and interviewId are OPTIONAL: pass caregiverId when a specific care provider was named (still " +
      "narrows to that care provider's own eligible interviews); omit it entirely when the family hasn't named one " +
      "yet ('let's send a booking') and this will show every completed-interview-ready option across ALL their " +
      "care providers to pick from. Pass interviewId only when you already have the exact id (e.g. right after " +
      "submit_interview_feedback) — otherwise leave it out and this resolves/asks for it itself. This tool then " +
      "asks every remaining question (rate, schedule, care location if ambiguous) one at a time and shows a full " +
      "recap matching the website's 'Send Booking Request' modal before sending — you do NOT need to collect any " +
      "of that yourself. On YES it performs the exact write the website's 'Send Booking' button performs. This tool ALREADY TEXTS " +
      "THE FAMILY the first question itself — do not send anything else this turn beyond a brief acknowledgment " +
      "that you're setting up the booking, if anything at all.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider being booked, if the family named one. Omit when they haven't — RosalyCares will show every eligible care provider+interview to pick from." },
        interviewId: { type: "string", description: "Pass this only when you already have the exact interview id (e.g. right after submit_interview_feedback). Omit otherwise — this tool resolves or asks for it itself from completed interviews." },
      },
    },
  },
  {
    name: "get_callout_backups",
    description: "THE tool for a visit marked 'Needs Replacement' (the care provider cancelled it): find and TEXT the family replacement candidates — matches the website's own Find Replacement picker exactly: your Care Team first (anyone you've booked before), then other bookable care providers ranked by care-needs match, distance, and rating, and it EXCLUDES the care provider who cancelled. The family's pick then goes to select_callout_backup, which sends that candidate a real replacement booking request for this visit — no interview step, exactly like the website's Request button. Get the shiftId from get_upcoming_appointments (the visit whose status is 'needs_replacement') if you don't already have it. This tool ALREADY SENDS each candidate's profile card itself (same tappable photo-preview link format as find_nearby_caregivers) — do not repeat their names/rates yourself, just follow the instruction in its result. clientId and phone are injected automatically — only the visit's owner may view its candidates.",
    input_schema: {
      type: "object",
      properties: { shiftId: { type: "string", description: "The shift (visit) that needs a replacement." } },
      required: ["shiftId"],
    },
  },
  {
    name: "select_callout_backup",
    description: "Send a new booking request to a chosen backup care provider for a visit that needs replacement — matches the website's own flow exactly: this creates a real booking request (the candidate gets the normal accept/decline text) rather than reassigning the visit outright. Omit date/startTime/endTime to keep the same day/time as the original visit; pass them only if the family wants a different day/time for the replacement. clientId is injected automatically.",
    input_schema: {
      type: "object",
      properties: {
        shiftId:           { type: "string", description: "The shift (visit) that needs a replacement." },
        backupCaregiverId: { type: "string", description: "id of the backup care provider to send the request to (from get_callout_backups)" },
        date:              { type: "string", description: "YYYY-MM-DD. Optional — defaults to the original visit's own date." },
        startTime:         { type: "string", description: "HH:MM 24-hour. Optional — defaults to the original visit's own start time." },
        endTime:           { type: "string", description: "HH:MM 24-hour. Optional — defaults to the original visit's own end time." },
      },
      required: ["shiftId", "backupCaregiverId"],
    },
  },
  {
    name: "update_preferences",
    description: "Update RosalyCares' notification preferences for the user (DND, active hours, etc.).",
    input_schema: {
      type: "object",
      properties: {
        userId:     { type: "string" },
        dndEnabled: { type: "boolean" },
        dndStart:   { type: "string", description: "HH:MM e.g. '22:00'" },
        dndEnd:     { type: "string", description: "HH:MM e.g. '08:00'" },
      },
      required: ["userId"],
    },
  },
  {
    name: "read_memory_file",
    description: "Read one of RosalyCares' long-term memory files for a user. Canonical files: profile, family, recent_episodes, procedural. May also be an ad-hoc slug returned by another tool (e.g. an offloaded large result like \"tool_get_pending_timesheets_...\").",
    input_schema: {
      type: "object",
      properties: {
        userId: { type: "string", description: "The user's ID" },
        file:   { type: "string", description: "One of: profile, family, recent_episodes, procedural" },
      },
      required: ["userId", "file"],
    },
  },
  {
    name: "update_memory_file",
    description: "Append new information to one of RosalyCares' long-term memory files for a user.",
    input_schema: {
      type: "object",
      properties: {
        userId:  { type: "string", description: "The user's ID" },
        file:    { type: "string", description: "One of: profile, family, recent_episodes, procedural" },
        content: { type: "string", description: "Markdown content to append to the file" },
      },
      required: ["userId", "file", "content"],
    },
  },
  {
    name: "edit_memory_file",
    description:
      "Surgically correct a stored fact in one of RosalyCares' memory files by find/replace, instead of appending a duplicate. " +
      "Use when a previously stored detail changes (e.g. the family says 'Mom is 82, not 78'). Returns how many occurrences were replaced.",
    input_schema: {
      type: "object",
      properties: {
        userId:  { type: "string", description: "The user's ID" },
        file:    { type: "string", description: "Memory file slug (e.g. profile, family, recent_episodes, procedural)" },
        find:    { type: "string", description: "Exact text currently in the file to replace" },
        replace: { type: "string", description: "Replacement text" },
      },
      required: ["userId", "file", "find", "replace"],
    },
  },
  {
    name: "search_memory",
    description:
      "Search across all of a user's long-term memory files for a keyword or phrase and return the matching sections. " +
      "Use to retrieve a specific remembered detail without loading every memory file.",
    input_schema: {
      type: "object",
      properties: {
        userId: { type: "string", description: "The user's ID" },
        query:  { type: "string", description: "Keyword or phrase to search for" },
      },
      required: ["userId", "query"],
    },
  },
  {
    name: "write_todos",
    description:
      "Scaffold a checklist of the steps you intend to take in this conversation. Use when the family's request has 3+ distinct steps " +
      "(e.g. 'cancel Thursday, find a replacement for Friday, and let Marco know'). " +
      "Items persist across turns until cleared, so on subsequent turns you can update statuses or add steps. " +
      "Pass the full updated list each time — it overwrites the prior list. Don't use for simple single-step asks.",
    input_schema: {
      type: "object",
      properties: {
        phone: { type: "string", description: "Conversation key — the family member's phone number from the system context" },
        items: {
          type: "array",
          description: "Ordered checklist. Each item: { task: short imperative description, status: 'pending' | 'in_progress' | 'completed' }",
          items: {
            type: "object",
            properties: {
              task:   { type: "string" },
              status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            },
            required: ["task", "status"],
          },
        },
      },
      required: ["phone", "items"],
    },
  },
  {
    name: "cara_knows",
    description:
      "Return a clean digest of everything RosalyCares remembers about this family — senior profile, " +
      "health, family relationships, recent episodes, procedural notes. " +
      "Call when the family asks 'what do you know about Mom?', 'what's on file?', 'remind me what we've told you', " +
      "'do you remember [topic]?', or any variation that asks RosalyCares to surface her stored memory. " +
      "Returns the raw memory context so you can summarize it warmly in 2–3 sentences (never as a bulleted list).",
    input_schema: {
      type: "object",
      properties: {
        userId: { type: "string", description: "The family member's user ID" },
      },
      required: ["userId"],
    },
  },
  {
    name: "task",
    description: buildTaskToolDescription(),
    input_schema: {
      type: "object",
      properties: {
        description:   { type: "string", description: "The specific work the sub-agent should do. Include all the context the sub-agent needs — it does not see the conversation history." },
        subagent_type: { type: "string", enum: getPublicSubAgentNames(), description: "Which sub-agent to delegate to." },
      },
      required: ["description", "subagent_type"],
    },
  },
  {
    // Consolidated (rather than 5 separate tools) to stay under OpenAI's
    // 128-tool-per-role hard cap enforced by parity.test.ts — one schema
    // covering every family-side booking_requests/shifts/booking_amendments
    // cancel-or-resend action, matching My Bookings / Calendar exactly.
    name: "manage_booking",
    description:
      "Cancel or resend a booking, a single visit, or a pending schedule-change request. Always confirm with the family before calling.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID (for ownership check)" },
        action: {
          type: "string",
          enum: [
            "cancel_pending_request", "cancel_whole_booking", "cancel_visit", "cancel_pending_amendment",
            "withdraw_replacement_request", "propose_reschedule", "accept_reschedule", "clear_reschedule",
          ],
          description:
            "cancel_pending_request — withdraw a booking still awaiting the care provider's YES/NO (needs bookingRequestId). " +
            "cancel_whole_booking — cancel an accepted booking, every still-scheduled visit under it (needs bookingRequestId). " +
            "cancel_visit — cancel ONE visit, leaving the rest of the booking active (needs shiftId). Also works on a " +
            "'Needs Replacement' visit (the family deciding they don't need a replacement after all — matches the " +
            "website's own Skip button). " +
            "cancel_pending_amendment — withdraw a schedule-change request still awaiting the care provider's response (needs amendmentId). " +
            "withdraw_replacement_request — cancel a pending replacement booking request you sent to a backup care provider, so a " +
            "different one can be chosen instead (needs bookingRequestId — the id select_callout_backup returned). " +
            "propose_reschedule — propose moving ONE existing scheduled visit to a new day/time, in place (needs shiftId, " +
            "date, startTime, endTime) — the care provider gets a text to confirm or counter; the visit's real time does NOT " +
            "change until they accept. Use this instead of cancelling and re-requesting a visit. " +
            "accept_reschedule — confirm a new day/time the CARE PROVIDER proposed for one of your visits (needs shiftId) — " +
            "only valid when the pending proposal came from the care provider, not from you. " +
            "clear_reschedule — decline the care provider's proposed new time (the original time stands), OR withdraw your " +
            "own proposal before they've responded — either way just needs shiftId.",
        },
        bookingRequestId: { type: "string", description: "The booking_requests document ID — required for cancel_pending_request, cancel_whole_booking, withdraw_replacement_request" },
        shiftId:          { type: "string", description: "The shifts document ID — required for cancel_visit, propose_reschedule, accept_reschedule, clear_reschedule" },
        amendmentId:      { type: "string", description: "The booking_amendments document ID — required for cancel_pending_amendment" },
        date:             { type: "string", description: "YYYY-MM-DD — required for propose_reschedule" },
        startTime:        { type: "string", description: "HH:MM 24-hour — required for propose_reschedule" },
        endTime:          { type: "string", description: "HH:MM 24-hour — required for propose_reschedule" },
      },
      required: ["clientId", "action"],
    },
  },
  {
    name: "request_schedule_amendment",
    description:
      "LOW-LEVEL write behind the website's Calendar '+ Request Visit' modal — prefer start_visit_request_flow for a " +
      "family's ask (it picks the care provider/booking, checks availability, and confirms). Adds day(s)/time(s) to an " +
      "ACCEPTED booking as a booking_amendments request the care provider must accept. Either pass newDays (the modal's " +
      "full shape: 3-letter day → list of {start,end} blocks) with startDate and ongoing/endDate, or the older single " +
      "date + startTime + endTime. Refuses a block that overlaps an existing visit with that care provider or a time they're " +
      "booked elsewhere (the same checks the modal enforces).",
    input_schema: {
      type: "object",
      properties: {
        bookingRequestId: { type: "string", description: "The ACCEPTED booking_requests document ID this amendment applies to" },
        clientId:         { type: "string", description: "The client's user ID" },
        newDays:          { type: "object", description: "{ \"Tue\": [{ \"start\": \"09:00\", \"end\": \"13:00\" }], ... } — the modal's own shape" },
        startDate:        { type: "string", description: "YYYY-MM-DD first date the new day(s) apply (default today)" },
        endDate:          { type: "string", description: "YYYY-MM-DD last date, when not ongoing" },
        date:             { type: "string", description: "Legacy single-day form: YYYY-MM-DD" },
        startTime:        { type: "string", description: "Legacy single-day form: HH:MM" },
        endTime:          { type: "string", description: "Legacy single-day form: HH:MM" },
        notes:            { type: "string", description: "Optional note to the care provider" },
        ongoing:          { type: "boolean", description: "true for a standing recurring day (default when newDays is given), false for a one-off" },
      },
      required: ["bookingRequestId", "clientId"],
    },
  },
  {
    name: "manage_shift_reschedule",
    description:
      "The reschedule strip on an Active Bookings visit (CaregiverBookingsPage.tsx) — proposes moving ONE existing scheduled " +
      "visit to a new day/time in place (the page's Reschedule button), or answers a day/time the FAMILY proposed for one of " +
      "your visits (Accept new time / Decline), or withdraws a proposal you sent (Withdraw). Same writes as the page, same " +
      "checks, same refusal text; the family is told by the site's own notification — send nothing yourself. Not for " +
      "cancelling a shift (the cancel-a-shift flow) or adding a brand-new recurring day.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        shiftId:     { type: "string", description: "The shifts document ID. For accept / decline right after the proposal notice it may be omitted — the visit that notice was about is used." },
        action: {
          type: "string",
          enum: ["propose", "accept", "decline", "withdraw"],
          description:
            "propose — suggest a new day/time for this visit (needs date, startTime, endTime); the family gets a text " +
            "to confirm or counter, the visit's real time doesn't change until they accept. " +
            "accept — the Accept new time button: confirm a day/time the FAMILY proposed (never your own). " +
            "decline — the Decline button: reject the family's proposed time (the original time stands). " +
            "withdraw — the Withdraw button: take back a proposal YOU sent before the family answers.",
        },
        date:      { type: "string", description: "YYYY-MM-DD — required for action:'propose'" },
        startTime: { type: "string", description: "HH:MM 24-hour — required for action:'propose'" },
        endTime:   { type: "string", description: "HH:MM 24-hour — required for action:'propose'" },
      },
      required: ["caregiverId", "action"],
    },
  },
  {
    name: "send_caregiver_message",
    description:
      "The website Inbox's composer: posts the family's message into their shared thread with that care provider (the same " +
      "chatRooms write the page makes). The care provider is then notified exactly like a website message — in-app and by text " +
      "with the message itself — so do NOT also text them yourself. Same paywall as the page (identity, then membership). " +
      "Call it in the same turn they give you the message (including a reply to that care provider's texted Inbox message), then say what you sent.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        message:     { type: "string", description: "The message text to send to the care provider" },
        clientId:    { type: "string", description: "The client's user ID (for audit log)" },
      },
      required: ["caregiverId", "message", "clientId"],
    },
  },
  // request_location (native one-tap location pin) REMOVED 2026-09-26 — the
  // website has no GPS/pin affordance anywhere (every address field is a plain
  // typed form), so this tool had no site equivalent and was actively
  // misleading Evia into inviting caregivers to "drop a pin" for their home
  // address, which could never satisfy the site's required street field
  // anyway. See feedback_evia_follows_site_only (memory) — remove, don't adapt.
  {
    name: "react_to_message",
    description:
      "Add an iMessage tapback reaction to the user's most recent message — silent, no text is sent. " +
      "Use it the way a person would: heart a photo of their loved one, thumbs-up a quick confirmation, laugh at a joke. " +
      "After reacting, only send a text reply if one is genuinely needed — a reaction alone is often the whole answer. " +
      "Works on iMessage only; on SMS/RCS this tool tells you to express the sentiment in your text reply instead. " +
      "Session context (phone) is injected automatically — the tool targets the user's last message by itself.",
    input_schema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["love", "like", "dislike", "laugh", "emphasize", "question", "custom"],
          description: "Tapback type: love (❤️), like (👍), dislike (👎), laugh (haha), emphasize (!!), question (?), or 'custom' for any other emoji.",
        },
        customEmoji: { type: "string", description: "Required when type is 'custom' — a single emoji character (e.g. '🎉')." },
      },
      required: ["type"],
    },
  },
  {
    name: "get_active_bookings",
    description:
      "The website's My Bookings > Active Bookings tab, exactly: one card per active booking — care provider, Ongoing or " +
      "Until <date>, Starts <date>, the weekly days/times with per-day hours and hours/week, address, rate + payment " +
      "(Card), the booking note, care recipients (with each one's care plan needs/subtasks and lifestyle), emergency " +
      "contact — plus that booking's UPCOMING SHIFTS: every visit with the page's own status pill (scheduled / overdue / " +
      "in-progress / needs_replacement), a visit-specific note, any pending reschedule proposal (who proposed it and " +
      "whether it's waiting on the family), the reschedule history, the replacement state, and 'actions' = the exact " +
      "buttons the page shows for that row (cancel_visit, propose_reschedule, accept_reschedule/decline_reschedule, " +
      "withdraw_reschedule, find_replacement/skip, choose_someone_else). Call for 'what's my schedule/booking', 'when " +
      "does X come', 'is anything waiting on me', 'how many visits are left', and BEFORE any cancel/reschedule/" +
      "replacement so you act on the real shiftId. Booking-level Cancel Booking and Message are always available.",
    input_schema: {
      type: "object",
      properties: {
        clientId:    { type: "string", description: "The client's user ID (family side)" },
        caregiverId: { type: "string", description: "The care provider's document ID — the care provider's own Active Bookings tab as data (bookings → visits with shiftId, date, time, status, tasks), for ANSWERING a question in a sentence; to show them the tab, use show_active_bookings instead" },
      },
      required: [],
    },
  },
  {
    name: "create_senior_profile",
    description:
      "Add a care recipient — the website's Care Plan page '+ Add' form, exactly. Use when a family says they care for someone " +
      "else too (\"I also look after my dad\"). The form REQUIRES first name, relationship and a care location with a street address. " +
      "The relationship is one of Myself, Parent, Spouse or Partner, Adult child (a grown son or daughter), Child (a minor), Other — the same six for every household; " +
      "there is NO care-type question or setting anywhere. The RELATIONSHIP decides which care list that person gets (Child → the child list; the rest → the senior list) — never ask which list. " +
      `For Other ALWAYS ask "${OTHER_KIND_QUESTION}" (Adult / Child) and pass careKind ('senior' for an adult, 'child' for a child) — the call is refused without it. A care location with a street address (pick one already on file from get_care_plan's locationPool, or ` +
      "give a new street/city/state/zip); it also takes care needs (the page's fixed pills — senior care: Mobility Assistance, Dementia / Memory " +
      "Care, Medication Reminders Only, Personal Care, Companionship, Transportation, Meal Preparation, Light Housekeeping; child care: Supervision, Baby Care, " +
      "Bathing & Dressing, Meals & Snacks, Activities & Play, School & Homework, Transportation, Tidying & Laundry — nothing underneath), " +
      `for a child their ${STAGE_HEADING.toLowerCase()} by name (ageRange — one per child: ${AGE_RANGES.map((a) => a.label).join(", ")}; never a number; refused for an adult), and a note. Collect what's missing conversationally, read it back, then call. Non-medical: never record ` +
      "medications, diagnoses or conditions. Only for a NEW recipient — edits go through update_care_plan.",
    input_schema: {
      type: "object",
      properties: {
        clientId:        { type: "string", description: "Injected automatically — the owning family account." },
        userId:          { type: "string", description: "Injected automatically." },
        firstName:       { type: "string", description: "The recipient's first name." },
        lastName:        { type: "string", description: "Last name (optional)." },
        name:            { type: "string", description: "Full name — alternative to firstName/lastName." },
        relationship:    { type: "string", description: "One of Myself, Parent, Spouse or Partner, Adult child, Child, Other (required)." },
        careKind:        { type: "string", enum: ["senior", "child"], description: `Required for relationship Other — "${OTHER_KIND_QUESTION}": senior = Adult, child = Child. Ignored for any other relationship.` },
        careNeeds:       { type: "array", items: { type: "string" }, description: "Care needs from the page's lists (senior or child names)." },
        ageRange:        { type: "string", description: `For a child only: their ${STAGE_HEADING.toLowerCase()} by name — ${AGE_RANGES.map((a) => a.label).join(", ")} (one per child).` },
        notes:           { type: "string", description: "The Notes section, if the family gave one." },
        location:        { type: "object", description: "Care location: { street, city, state, zipCode } — street is required.", properties: { street: { type: "string" }, city: { type: "string" }, state: { type: "string" }, zipCode: { type: "string" } } },
      },
      required: ["clientId", "relationship", "location"],
    },
  },
  {
    name: "remove_care_recipient",
    description:
      "Remove a care recipient from the household — the same as the trash icon on the website's Care Plan page. Permanent; confirm with the family before calling. " +
      "Cannot remove the only care recipient on the household (there must always be at least one).",
    input_schema: {
      type: "object",
      properties: {
        clientId:           { type: "string", description: "Injected automatically — the owning family account." },
        recipientFirstName: { type: "string", description: "First name of the care recipient to remove." },
      },
      required: ["clientId", "recipientFirstName"],
    },
  },
  {
    name: "set_recipient_photo",
    description:
      "The Care Plan page's recipient photo (the avatar on each recipient tab — click → pick a file). Over text the file is the " +
      "photo the family just attached: call this right after a message like 'this is Samira' with a picture, or when the family " +
      "sends a photo of a care recipient. With one recipient on file the name is optional; with several and no name, ask which " +
      "recipient it is before calling. Saves to the same storage folder and roster field the page uses.",
    input_schema: {
      type: "object",
      properties: {
        clientId:           { type: "string", description: "Injected automatically — the owning family account." },
        recipientFirstName: { type: "string", description: "Which care recipient the photo is of (optional when there is only one)." },
        photoUrl:           { type: "string", description: "The saved photo URL from the '[The user sent a photo … saved at …]' line; defaults to the most recent photo the family sent." },
      },
      required: ["clientId"],
    },
  },
  {
    name: "create_job_post",
    description:
      "Post a new care provider job for the family so nearby care providers can apply — matches the website's own 6-step " +
      "'Post a Job' wizard field for field. Collect care needs, schedule, a title, a description, and a 5-digit " +
      "zip code (required — never accept a typed city, the zip auto-derives it, same as onboarding); confirm, " +
      "then call. Omit hourlyRate entirely if the family wants a flexible/negotiable rate instead of a set number " +
      "— same as leaving the website's 'rate flexible' toggle on.",
    input_schema: {
      type: "object",
      properties: {
        clientId:      { type: "string", description: "Injected automatically." },
        title:         { type: "string", description: "Job title shown to care providers, 10-80 characters — same field as the website's 'Job title' box." },
        notes:         { type: "string", description: `Description of the job, 50-${JOB_DESCRIPTION_MAX_CHARS} characters — what a care provider should know (responsibilities, tasks, etc.). Same as the website's required 'Details' field; never accept phone numbers or emails here.` },
        careTypes:     { type: "array", items: { type: "string" } },
        frequency:     { type: "string", description: "e.g. 'weekly', 'one-time'" },
        days:          { type: "array", items: { type: "string" } },
        timeOfDay:     { type: "array", items: { type: "string" } },
        hourlyRate:    { type: "number", description: "Omit entirely for a flexible/negotiable rate — do not pass 0." },
        streetAddress: { type: "string", description: "Optional street address — saved to the family's care plan, not shown on the public job post" },
        zipCode:       { type: "string", description: "5-digit zip — required, city/state are auto-derived from it" },
        startDate:     { type: "string", description: "YYYY-MM-DD" },
        endDate:       { type: "string", description: "YYYY-MM-DD — only if this is a date-limited request, not ongoing" },
        careLevel:          { type: "string", description: "Optional overall care level" },
        minHoursPerWeek:    { type: "number", description: "Optional minimum hours per week" },
        caregiversNeeded:   { type: "number", description: "Optional, 1-4 — how many care providers this job is looking to hire. Defaults to 1 if not mentioned, same as the website." },
        careRecipients: {
          type: "array",
          description: "EVERY care recipient this job covers — both someone new AND anyone already on the family's roster/care plan (check the CARE PLAN section of your context first). Including an existing recipient here is safe and expected: it will NOT create a duplicate, it just keeps their care plan (care needs, notes, location) in sync with this job post.",
          items: {
            type: "object",
            properties: {
              firstName:    { type: "string" },
              lastName:     { type: "string" },
              relationship: { type: "string" },
            },
            required: ["firstName"],
          },
        },
      },
      required: ["clientId", "title", "notes", "careTypes", "zipCode"],
    },
  },
  {
    name: "schedule_followup",
    description:
      "Schedule a one-time proactive follow-up message to send to the family at a future time. " +
      "Use this when the family mentions a future event (doctor appointment, test results, family visit, procedure) and a check-in would be natural. " +
      "Examples: 'Mom has her MRI Thursday' → schedule a follow-up Friday morning. 'We're trying a new medication this week' → schedule 3 days out. " +
      "Do NOT schedule without a clear reason.",
    input_schema: {
      type: "object",
      properties: {
        phone:       { type: "string",  description: "The family's phone number" },
        userId:      { type: "string",  description: "The family's user ID" },
        message:     { type: "string",  description: "The exact text RosalyCares will send as the follow-up" },
        scheduledAt: { type: "string",  description: "ISO 8601 datetime for when to send (e.g. '2026-05-20T09:00:00.000Z')" },
        reason:      { type: "string",  description: "One-sentence reason why this follow-up makes sense (for context at fire time)" },
      },
      required: ["phone", "userId", "message", "scheduledAt", "reason"],
    },
  },
  {
    name: "resume_execution_agent",
    description:
      "Route a family message to an active background execution agent (e.g. a matching agent that presented care providers). " +
      "Use this when the family is asking a follow-up question about an ongoing task — 'tell me more about the second one', " +
      "'what's her experience with dementia?', 'what's her rate again?'. " +
      "The agent has full context of the task. Return its response EXACTLY as-is, without rephrasing or adding to it.",
    input_schema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "The execution agent document ID from ACTIVE EXECUTION AGENT context" },
        input:   { type: "string", description: "The family's message to pass to the agent" },
      },
      required: ["agentId", "input"],
    },
  },
  {
    name: "get_pending_tasks",
    description:
      "Everything the website shows the family as pending, in one read — the exact items and conditions of its pages: " +
      "booking requests and visit requests still awaiting the care provider (My Bookings > Requests), visits marked Needs Replacement " +
      "(Find Replacement / Skip) and reschedule proposals (a care provider's proposal is waiting on the family; the family's own is waiting " +
      "on the care provider), interview requests and interview reschedule proposals (Care Requests > Interviews), the Care Plan review " +
      "banner, and timesheets to review. Each item says waitingOn: 'you' (the family) or 'care provider', and which page it lives on. " +
      "Call this when the family says hello or asks 'anything going on / anything I need to do?'. Nothing else is ever pending — " +
      "if it isn't here, don't say something is waiting.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID" },
      },
      required: ["clientId"],
    },
  },
  {
    name: "get_care_plan",
    description:
      "The website's Care Plan page, exactly: every care recipient (tab) with their Care Needs & Tasks (careNeeds + sub-tasks), " +
      "Care Location, Notes, Lifestyle & Preferences ('Not specified' when empty), plus the shared locationPool, the Emergency " +
      "Contacts card (and the signup contact), whether the plan has been reviewed ('Looks good'), and the page's option lists. " +
      "Call before any care plan question or change. Non-medical — there are no medications or diagnoses on this page.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID" },
      },
      required: ["clientId"],
    },
  },
  {
    name: "update_care_plan",
    description:
      "Edit one section of the website's Care Plan page for one care recipient — the pencil on that section: " +
      "'careNeeds' (the page's pills — senior care: Mobility Assistance, Dementia / Memory Care, Medication Reminders Only, Personal Care, " +
      "Companionship, Transportation, Meal Preparation, Light Housekeeping; child care: Supervision, Baby Care, Bathing & Dressing, Meals & Snacks, " +
      `Activities & Play, School & Homework, Transportation, Tidying & Laundry; nothing underneath), 'ageRange' (a child only — their ${STAGE_HEADING.toLowerCase()} by name, ONE per child: ` +
      `${AGE_RANGES.map((a) => a.label).join(", ")}; never a number; refused for an adult), 'notes', 'lifestyle' (pass only the fields changing), ` +
      "'careLocation' (street/city/state/zipCode — an address already in locationPool is reused, a new one is geocoded and " +
      "added to the pool), 'emergencyContacts' (the Emergency Contacts card — items {name, relation, phone, isPrimary}; the " +
      "card holds at most 2 contacts including the signup contact; phone must be 10+ digits), or 'reviewed' (the 'Looks good' " +
      "button — value true). This is a non-medical marketplace: never solicit or record medications, diagnoses, or other medical " +
      "details. For every section EXCEPT 'notes' the system itself reads the change back and asks the person to confirm before " +
      "anything is saved, so call this as soon as you have the details and do NOT ask for a separate yes first (the family was " +
      "asked to say yes twice, and the first save failed, in the founders' text test 2026-11-15). For 'notes', read it back and " +
      "wait for a yes before calling. For 'emergencyContacts' with action append or remove, pass ONE contact object as value, not an array. " +
      "When the household has more than one recipient, pass recipientFirstName.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID" },
        field:    { type: "string", enum: ["careNeeds", "ageRange", "notes", "lifestyle", "careLocation", "emergencyContacts", "reviewed"], description: "Which section to edit." },
        value:    {
          description:
            "careNeeds: array of pills (set) or one pill (append/remove) — names or the family's words ('bathing' is Personal Care). ageRange: one stage name (set). " +
            "notes: string. lifestyle: partial object of {favoriteActivities[], favoriteActivitiesOther, helpActivities[], entertainment[], entertainmentOther, " +
            "enjoysConversation, prefersQuiet, familyInArea, familyVisitFreq, friendsVisitors, friendsVisitFreq, hasAppointments, appointmentsDetails}. " +
            "careLocation: {street, city, state, zipCode}. emergencyContacts: array (set) or one contact (append/remove) of {name, relation, phone, isPrimary}. reviewed: true.",
        },
        action:   { type: "string", enum: ["set", "append", "remove"], description: "set = replace, append = add, remove = remove. notes/lifestyle/careLocation/reviewed only support 'set'." },
        recipientFirstName: { type: "string", description: "Which care recipient (tab) — required when the household has more than one." },
      },
      required: ["clientId", "field", "value", "action"],
    },
  },
  {
    name: "update_caregiver_profile",
    description:
      "Update your own care provider profile — the My Profile page's fields: hourlyRate (1 person), rateFor2Seniors, rateFor3PlusSeniors (any amount above $0 — the care provider's to set), yearsExperience (one of the five buckets), " +
      "maxClients ('1' | '2' | '3+'), languages (from the page's six), jobType (occasional | part-time | full-time), serviceRadius (5 | 10 | 15 | 25 | 50 miles), bio; " +
      "and Account Settings' gender and address (street / zipCode / city / state — a 5-digit zipCode fills city and state like the page's ZIP lookup). Weekly availability goes through update_caregiver_availability. " +
      "Only you can update your own profile. Changes take effect immediately. To change your " +
      "PHONE NUMBER, pass requestPhoneChange:true instead of a new number — login here is by " +
      "phone number, so it emails a secure link to the address on file and the new number is " +
      "entered and verified there, never over SMS.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:        { type: "string",  description: "Your care provider Firestore document ID" },
        hourlyRate:         { type: "number",  description: "Rate for 1 person, in dollars — any amount above $0 (the care provider's to set)" },
        rateFor2Seniors:    { type: "number",  description: "Rate for 2 people — any amount above $0, or 0 to clear" },
        rateFor3PlusSeniors:{ type: "number",  description: "Rate for 3+ people — any amount above $0, or 0 to clear" },
        yearsExperience:    { type: "string",  description: "One of: < 1 year, 1-2 years, 3-5 years, 5-10 years, 10+ years (a number of years is bucketed)" },
        maxClients:         { type: "string",  description: "Max clients at once: '1', '2' or '3+'" },
        languages:          { type: "array", items: { type: "string" }, description: "Languages spoken — from the page's list: English, Spanish, French, Mandarin, Vietnamese, Tagalog" },
        jobType:            { type: "string",  description: "Looking for: occasional, part-time or full-time (one)" },
        serviceRadius:      { type: "number",  description: "Willing to travel within: 5, 10, 15, 25 or 50 miles" },
        bio:                { type: "string",  description: "Your updated bio (max 2500 characters)" },
        phone:              { type: "string",  description: "Your current session phone; used to verify account ownership and never changed by this tool" },
        requestPhoneChange: { type: "boolean", description: "Set true to start a phone number change (see description) — a request flag, not the new number itself" },
        city:               { type: "string",  description: "Your city" },
        gender:             { type: "string",  description: "Account Settings › Gender: Male, Female, Non-binary, or Prefer not to say" },
        street:             { type: "string",  description: "Account Settings › Address: street line" },
        zipCode:            { type: "string",  description: "Account Settings › Address: 5-digit ZIP (fills city and state when they are not given)" },
        state:              { type: "string",  description: "Account Settings › Address: two-letter state" },
      },
      required: ["caregiverId", "phone"],
    },
  },
  {
    name: "pause_account",
    description:
      "Pause your own care provider account so you stop receiving job matches (e.g. vacation, a break). " +
      "Reversible at any time with reactivate_account. Only you can pause your own account.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "Your care provider Firestore document ID" },
        until:       { type: "string", description: "When to pause until: an ISO date 'YYYY-MM-DD', or 'indefinite' for an open-ended pause" },
        phone:       { type: "string", description: "The acting care provider's phone — auto-injected; used to verify you own this account" },
      },
      required: ["caregiverId", "until"],
    },
  },
  {
    name: "reactivate_account",
    description:
      "Reactivate your own paused care provider account so you start receiving job matches again. " +
      "Only you can reactivate your own account.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "Your care provider Firestore document ID" },
        phone:       { type: "string", description: "The acting care provider's phone — auto-injected; used to verify you own this account" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "complete_task",
    description:
      "Signal that you've finished this turn — call this INSTEAD of a plain text reply when you've " +
      "achieved the outcome or are blocked. The message you pass is sent to the user as your reply. " +
      "status: 'done' (outcome achieved), 'blocked' (can't proceed — say why in the message), or " +
      "'needs_user' (waiting on the user). Do NOT use status 'done' while an action is still awaiting " +
      "the user's YES/NO confirmation.",
    input_schema: {
      type: "object",
      properties: {
        status:  { type: "string", enum: ["done", "blocked", "needs_user"], description: "Completion status" },
        message: { type: "string", description: "The user-facing message to send as your final reply this turn" },
      },
      required: ["status", "message"],
    },
  },
  {
    name: "save_onboarding_field",
    description:
      "During onboarding, persist ONE field the user just gave you (e.g. the senior's name, " +
      "the family relationship, care needs, the care provider's rate). Call this as soon as you've " +
      "confirmed a value — one call per field. It returns the fields still missing so you know " +
      "what to ask next. Do NOT use this outside an active onboarding turn.",
    input_schema: {
      type: "object",
      properties: {
        role:       { type: "string", enum: ["client", "caregiver"], description: "Which onboarding flow this is (auto-injected; pass the current role)" },
        fieldName:  { type: "string", description: "The onboardingData field to set, e.g. firstName, seniorName, careNeeds, city, daysPerWeek, timeOfDay, hourlyRate" },
        fieldValue: { description: "The value to store. Pass numbers (like daysPerWeek) as a number, lists (like careNeeds) as an array — not as strings.", oneOf: [{ type: "string" }, { type: "number" }, { type: "array" }, { type: "object" }] },
      },
      required: ["role", "fieldName", "fieldValue"],
    },
  },
  {
    name: "complete_collection",
    description:
      "Signal that you've collected every required onboarding field. It re-checks the required " +
      "set: if anything is still missing it returns the missing list and does NOT advance (keep " +
      "collecting). If complete (client role), a real care provider match preview is sent as a SEPARATE " +
      "message right after this one — so your own closing message must NEVER say or imply that " +
      "matching/searching for care providers only starts once membership is paid (that directly " +
      "contradicts the real match the family is about to see). Frame membership as what lets them " +
      "message and book someone like the match you're about to show, not as what unlocks matching " +
      "itself. Call ONLY when you believe collection is done.",
    input_schema: {
      type: "object",
      properties: {
        role: { type: "string", enum: ["client", "caregiver"], description: "Which onboarding flow this is" },
      },
      required: ["role"],
    },
  },
  {
    name: "start_review_flow",
    description:
      "Start RosalyCares' scripted Leave a Review flow for a care provider — the website's review modal, step for step (overall stars 1–5, optional category " +
      "ratings, a 10–250 character review, would-you-recommend YES/NO, a recap, then YES to post). Use when the family wants to review or rate a care provider they " +
      "have had a completed visit with; the flow checks that itself (one review per care provider per family) and tells them if they can't yet. This tool ALREADY " +
      "TEXTS THE FAMILY the first question — send NOTHING else this turn. Do not collect the rating or comment yourself.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string",  description: "The care provider being reviewed" },
        rating:      { type: "integer", minimum: 1, maximum: 5, description: "Only if the family already stated a star count in THIS message" },
      },
      required: ["caregiverId"],
    },
  },
  {
    // Cancel + reactivate merged into one tool (2026-09-02, same reasoning as
    // set_block_status's 2026-08-31 merge) to make room for delete_account
    // under OpenAI's 128-tool cap.
    name: "set_subscription_status",
    description:
      "Cancel or reactivate the family's RosalyCares membership. Cancel takes effect at end of billing period — " +
      "scheduled visits are unaffected. MANDATORY for action:'cancel': tell the family when their subscription " +
      "ends. Cancelling is confirmed by the system itself (it reads the change back and asks the person to say yes), so call it as soon as you know they want to cancel — do NOT ask for a separate yes first. Reactivate needs no confirmation.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID" },
        action:   { type: "string", enum: ["cancel", "reactivate"], description: "cancel or reactivate" },
      },
      required: ["clientId", "action"],
    },
  },
  {
    name: "delete_account",
    description: "Permanently delete the family or care provider's own RosalyCares account — cancels any active subscription, removes their data, and deletes their login. MANDATORY: this is irreversible; confirm with them explicitly (read back that this is permanent) before calling.",
    input_schema: {
      type: "object",
      properties: {
        userId: { type: "string", description: "The user's ID (client or care provider)" },
      },
      required: ["userId"],
    },
  },
  {
    name: "respond_to_job_application",
    description:
      "Accept or reject a care provider's application to your job post. The website has no direct 'accept' action — " +
      "accepting an applicant means requesting an interview with them (preferredDate/preferredTime required); " +
      "the job isn't marked filled until a booking is actually sent and accepted later. " +
      "Call this tool the moment the family states their decision — for BOTH accept and reject. " +
      "Rejecting is irreversible and the system itself will ask the family to confirm before it actually " +
      "takes effect (you'll get back a confirmation request, not a result) — do not ask them to confirm " +
      "yourself in conversation first, and do not tell them it's done until this tool actually returns success. " +
      "Never say an application was accepted/rejected/declined without this tool having returned that result. " +
      "Rejecting matches the website's Decline button exactly: the application is marked rejected and the care provider is " +
      "NOT messaged (they see it on their Job Board) — do not offer to send them a note. " +
      "MANDATORY: applicationId must come from a list_job_applicants result from THIS turn — never guess it or " +
      "reuse one from earlier in the conversation, and never substitute the applicant's caregiverId (a different " +
      "field on the same record) for applicationId; they are not interchangeable and mixing them up fails with " +
      "NOT_FOUND. If you don't already have a fresh applicationId in hand, call list_job_applicants first.",
    input_schema: {
      type: "object",
      properties: {
        applicationId:  { type: "string", description: "The job_applications document ID from list_job_applicants — NOT the applicant's caregiverId, a different field on the same record" },
        clientId:       { type: "string", description: "The client's user ID" },
        decision:       { type: "string", enum: ["accept","reject"], description: "accept (request an interview) or reject" },
        preferredDate:  { type: "string", description: "Required when accepting — e.g. '2026-09-01'" },
        preferredTime:  { type: "string", description: "Required when accepting — e.g. '14:00'" },
        interviewType:  { type: "string", description: "Optional, defaults to 'video'" },
        notes:          { type: "string", description: "Optional, accept only — anything to flag for the interview (topics to discuss, etc.). The job this interview relates to is linked automatically from the application — no need to ask for it." },
      },
      required: ["applicationId", "clientId", "decision"],
    },
  },
  {
    name: "submit_interview_feedback",
    description:
      "Submit your decision after interviewing a care provider. Also marks the interview completed (the website's own separate " +
      "'Mark as Completed' step, done automatically here since it's one turn in a conversation, not two button clicks). " +
      "Options: 'strong' (the family wants to hire), 'maybe' (keep considering), 'no' (not a fit — matches the website's 'Not Selected'). " +
      "IMPORTANT: 'strong' only RECORDS the decision — it does NOT create an actual booking and does NOT notify the " +
      "care provider of anything (no schedule, no rate, nothing for them to accept yet, and nothing sent to them at this " +
      "stage — matching the website's own 'Mark as Completed' + fit-decision step exactly: the care provider hears " +
      "nothing until the family's own 'Send Booking' button / its RosalyCares equivalent, start_booking_flow, actually creates " +
      "the real booking). On a 'strong' result, immediately call start_booking_flow with this same interviewId — it " +
      "asks every remaining question (rate, schedule, care location if ambiguous), shows the full recap matching the " +
      "website's 'Send Booking Request' modal, and on YES performs the exact write the website's 'Send Booking' " +
      "button performs — the ONLY point at which the care provider is ever notified. Never leave a 'strong' decision " +
      "without starting the booking flow in the same or next turn; if the conversation stalls first, a follow-up " +
      "nudge (bookingFollowupNudge.ts) will check back in after an hour and every ~48h until a real booking exists.",
    input_schema: {
      type: "object",
      properties: {
        interviewId: { type: "string", description: "The video_interviews document ID" },
        clientId:    { type: "string", description: "The client's user ID" },
        fitLevel:    { type: "string", enum: ["strong","maybe","no"], description: "Fit assessment" },
        notes:       { type: "string", description: "Optional notes" },
      },
      required: ["interviewId", "clientId", "fitLevel"],
    },
  },
  {
    name: "complete_interview",
    description:
      "Mark a past interview as completed (matches the website's own 'Mark as Completed' button, shown once the scheduled " +
      "time has passed). Use this when the family confirms the interview happened but hasn't given a fit decision yet — " +
      "if they're also ready to say whether it went well, use submit_interview_feedback instead, which does this automatically.",
    input_schema: {
      type: "object",
      properties: {
        interviewId: { type: "string", description: "The video_interviews document ID" },
        clientId:    { type: "string", description: "The client's user ID" },
      },
      required: ["interviewId", "clientId"],
    },
  },
  {
    name: "request_instant_payout",
    description:
      "The Payouts tab's Cash Out button — the ONLY way to cash out over text. Checks the page's preconditions (a connected, fully enabled Stripe account — else it texts the Setup Payouts link; a live instantly-available balance of $1+ — else the page's 'nothing to cash out' / 'still settling' note), " +
      "then TEXTS the Instant Payout modal itself (Available Now, Stripe's 1% fee min $0.50, You'll Receive, arrives in ~30 minutes) and waits for CASH OUT or CANCEL. Nothing is paid until they confirm; it pays the full balance like the page. Send nothing else this turn. " +
      "Regular earnings need no request: Stripe pays the balance out automatically every day (free, ~2 business days after each visit is paid).",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:  { type: "string",  description: "Your care provider document ID" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "show_payouts",
    description:
      "The care provider Payments page's Payouts tab, TEXTED by the tool itself (agents/caregiverPayouts.ts): Available to Cash Out (the live Stripe instantly-available balance — what Cash Out pays), what's still settling, what's approved but not yet charged to the family, the Bank account (Stripe) card state, and how you get paid. " +
      "Payout history, bank details and tax forms live in the care provider's own Stripe dashboard: pass dashboardLink:true to text them a one-time SIGNED-IN link to it instead ('my payout history', 'did my payout arrive', 'change my bank', 'my 1099'). Call it for 'my balance', 'my payouts', 'when do I get paid'. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:   { type: "string", description: "The care provider's Firestore document ID" },
        dashboardLink: { type: "boolean", description: "Text a signed-in link to their Stripe dashboard (payout history, bank account, tax forms) instead of the tab" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "show_membership",
    description:
      "Account Settings › Membership & verification, TEXTED by the tool itself (agents/caregiverMembership.ts; moved from the Payments page 2026-10-04): the membership (Active / Trial badge or No active membership, Annual plan, Renews <date> or ⚠ Cancels on <date>, What's included, the Manage-via-Stripe line), the background check (authorize / cleared <date> + next check with the renewal / in progress / not approved / not started), and the driving record card. " +
      "manageLink:true texts the page's Manage button — a signed-in Stripe Billing Portal link (update payment method, cancel, invoices). activate:true texts the page's Activate Membership checkout link (refused with a pointer to Manage when already active). authorizeLink:true texts the background-check card's Authorize button — the FCRA consent page (refused with the current state when no authorization is waiting). " +
      "Call it for 'my membership', 'when does my membership renew', 'cancel my membership', 'update my card', 'my invoices', 'my background check', 'when is my next background check', 'am I an approved driver'. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        manageLink:  { type: "boolean", description: "Text the signed-in Stripe Billing Portal link instead of the tab (the Manage button)" },
        activate:    { type: "boolean", description: "Text the membership checkout link instead of the section (the Activate Membership button)" },
        authorizeLink: { type: "boolean", description: "Text the background-check consent page instead of the section (the Authorize button)" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "show_my_profile",
    description:
      "The care provider's own My Profile page (/care-provider/profile), TEXTED by the tool itself (agents/caregiverMyProfile.ts): hero (photo, Verified/Pending, name, " +
      "stars, city, rate, Transportation chip), About (bio + languages), Care Services, Rates (1 / 2 / 3+ people, experience, max clients), Weekly Availability " +
      "(Looking for + the grid), Location & Travel, Reviews. Call when the care provider asks to see her profile or what families see. " +
      "edit starts the page's Edit button as a flow (texted by the tool): photo (upload link), bio, languages, services, rates, jobtype (Looking for), availability (the grid), travel. " +
      "Send nothing else that turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        edit:        { type: "string", enum: ["photo", "bio", "languages", "services", "rates", "jobtype", "availability", "travel"], description: "Start this section's Edit instead of texting the page" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "show_account_settings",
    description:
      "The care provider Account Settings page, TEXTED by the tool itself (agents/caregiverSettings.ts): Account Basics (member since, name, date of birth, gender, recovery email + confirmed or not, phone, address), Blocked Users, the Pause card, the delete line. " +
      "resendEmailLink:true texts the page's 'Resend confirmation link' result (same server function)." +
      "Edits go through the other tools: gender / address / phone → update_caregiver_profile; email → request_email_change; pause → pause_account / reactivate_account; unblock → set_block_status; delete → delete_account. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:     { type: "string",  description: "The care provider's Firestore document ID" },
        resendEmailLink: { type: "boolean", description: "Re-send the recovery-email confirmation link instead of texting the page" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "review_shift_hours",
    description:
      "Approve, correct, or resolve a dispute on a care provider's submitted shift hours — mirrors the website's Timesheets review modal exactly, action for action. " +
      "'approve' accepts the hours as submitted. 'propose_correction' proposes a different start/end time (give BOTH — a correction can fix either one independently, not just total hours). " +
      "'accept_counter'/'escalate' resolve a care provider's counter-proposal after you've already proposed a correction and they pushed back — 'accept_counter' takes their counter-offer, 'escalate' sends it to RosalyCares' team to mediate. " +
      "Only one of these four actions is valid at a time depending on the shift's current status; the tool tells you which if you pick the wrong one.",
    input_schema: {
      type: "object",
      properties: {
        clientId:          { type: "string", description: "The client's user ID" },
        appointmentId:     { type: "string", description: "The shiftHours document ID" },
        action:            { type: "string", enum: ["approve","propose_correction","accept_counter","escalate"], description: "Which action to take" },
        proposedStartTime: { type: "string", description: "Corrected start time (required for propose_correction), e.g. '2:00 PM'" },
        proposedEndTime:   { type: "string", description: "Corrected end time (required for propose_correction), e.g. '5:00 PM'" },
        proposalReason:    { type: "string", description: "Why the correction is being proposed (optional)" },
        lineItems:         { type: "array", description: "Corrected additional charges for propose_correction (the modal lets the family remove a charge); omit to keep the submitted ones", items: { type: "object" } },
      },
      required: ["clientId", "appointmentId", "action"],
    },
  },
  {
    name: "withdraw_job_application",
    description:
      "The My Applications tab's Withdraw button: withdraw your own pending application. " +
      "Only while it is still pending and no interview for it is pending or scheduled — exactly when the site shows the button. No reason is asked (the site asks none).",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:   { type: "string", description: "Your care provider document ID" },
        applicationId: { type: "string", description: "The job_applications document ID to withdraw" },
      },
      required: ["caregiverId", "applicationId"],
    },
  },
  {
    name: "respond_to_booking_request",
    description:
      "The care provider Bookings page's Requests tab, Accept / Decline buttons — the ONLY way a care provider answers a family's booking request. " +
      "Pass the request's number from show_booking_requests (accept 1, decline 2); with no number it uses the request whose details were just shown. " +
      "Accept is gated exactly like the page (membership, then background check); Decline never is. Declining asks the care provider to confirm first " +
      "(the page's confirm dialog) — you get a confirmation request back, not a result. The tool texts the page's toast itself; the family is told by the " +
      "same triggers the site's buttons fire. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:      { type: "string", description: "Your care provider document ID" },
        number:           { type: "number", description: "The request's number in the list RosalyCares texted. Preferred." },
        bookingRequestId: { type: "string", description: "The booking_requests document ID — only when you already have it." },
        decision:         { type: "string", enum: ["accept", "decline"], description: "accept or decline" },
      },
      required: ["caregiverId", "decision"],
    },
  },
  {
    name: "start_shift",
    description:
      "The Bookings page's Start Shift button — it TEXTS the confirmation and the visit's numbered task list itself. Only a SCHEDULED visit, " +
      "not overdue, from 15 minutes before its start (otherwise the care provider is told when it opens). With no shiftId it takes today's visit. " +
      "Call it for 'I'm here', 'starting', 'arrived'. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "Your care provider document ID" },
        shiftId:     { type: "string", description: "The shifts document ID — optional; today's visit when omitted" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "complete_shift",
    description:
      "The Bookings page's End button — only on the visit IN PROGRESS; writes completed + the end time and the optional closing note for the family, " +
      "then TEXTS the confirmation itself. With no shiftId it takes the visit in progress. If they say they're done but gave no closing note, " +
      "ask once whether they want to add one, then call this with notes (or without). Send nothing else the turn you call it.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "Your care provider document ID" },
        shiftId:     { type: "string", description: "The shifts document ID — optional; the visit in progress when omitted" },
        notes:       { type: "string", description: "The closing note for the family, if they gave one" },
        endTime:     { type: "string", description: "Their words when they say when they really finished (\"I left at 1pm\") — the clock-out uses it" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "update_shift_task",
    description:
      "The Bookings page's Tasks checklist — only while the visit is IN PROGRESS. Pass the task numbers from the list start_shift texted " +
      "(numbers: [1, 3]) or task keys; completed omitted = the page's toggle. It TEXTS the result itself. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string",  description: "Your care provider document ID" },
        shiftId:     { type: "string",  description: "The shifts document ID — optional; the visit in progress when omitted" },
        numbers:     { type: "array",   items: { type: "number" }, description: "Task numbers as texted by start_shift" },
        taskKey:     { type: "string",  description: "A task key (recipient_careNeed[_subtask]) instead of a number" },
        taskKeys:    { type: "array",   items: { type: "string" }, description: "Several task keys (a whole care-need row)" },
        completed:   { type: "boolean", description: "true = check off, false = uncheck; omitted = toggle like the page" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "add_visit_note",
    description:
      "The Bookings page's visit-notes box — adds one line to the visit's notes log while it is IN PROGRESS; the family sees it right away. " +
      "Call it ONLY when the care provider explicitly asks for a note or to tell the family something ('note that she ate well', 'let them know we walked twice'). " +
      "Never call it just because they described what is happening or asked what to do. With no shiftId it takes " +
      "the visit in progress. It TEXTS the confirmation itself. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "Your care provider document ID" },
        shiftId:     { type: "string", description: "The shifts document ID — optional" },
        text:        { type: "string", description: "The note, in the care provider's words" },
      },
      required: ["caregiverId", "text"],
    },
  },

  // ── Full-platform coverage tools ─────────────────────────────────────────
  {
    name: "start_interview_flow",
    description:
      "Start RosalyCares' own scripted, step-by-step interview-scheduling flow for a care provider — the PREFERRED way to " +
      "request an interview once the family is ready (e.g. after naming a care provider, or right after finding a " +
      "match). This tool itself asks the family every remaining question (related job post, if any are open — date " +
      "— time — an optional note) one at a time and shows a full recap matching the website's 'Request Interview' " +
      "modal before sending — you do NOT need to collect any of that yourself, and should NOT call " +
      "schedule_interview directly for a new request. This tool ALREADY TEXTS THE FAMILY the first question itself " +
      "— do not send anything else this turn beyond a brief acknowledgment that you're setting up the interview, " +
      "if anything at all. The flow also lets the family back out cleanly at any point (\"never mind\"/\"cancel " +
      "this\") — you don't need to handle that yourself either.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:   { type: "string", description: "The care provider being interviewed." },
        applicationId: { type: "string", description: "Pass this when the family is interviewing someone who applied to a specific job post — the job is already known and won't be asked about again. Omit for a direct/matching-flow interview with no application involved." },
        initialText:   { type: "string", description: "The family's own message asking for the interview, verbatim — a day and time they already stated (\"Monday at 10am\") are used and not asked again." },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "schedule_interview",
    description:
      "Low-level interview commit — prefer start_interview_flow instead, which handles the whole conversation for " +
      "you and matches the website's Request Interview modal exactly. Only call this tool directly for an interview " +
      "OUTSIDE the scripted flow (e.g. respond_to_job_application's accept branch, which already knows the job and " +
      "care provider deterministically). " +
      "Creates the interview record; the Google Meet link is generated and texted to both parties automatically " +
      "once the care provider confirms via respond_to_interview_request — do NOT tell the family a link exists yet. " +
      "Same rules as the website's own Request Interview modal: the care provider must be a real, currently-bookable " +
      "match, and families are capped at 5 interview requests per day — if you get a RATE_LIMITED error, tell them " +
      "honestly they've hit today's limit and to try again tomorrow. No interview-type question — the website " +
      "removed Phone/In-Person entirely (2026-09-08); every interview is video, always pass/default interviewType " +
      "to video. " +
      "The platform requires and enforces its own confirmation before this actually executes (it will show the " +
      "family the exact care provider name it resolved and ask them to confirm) — do NOT ask the family to confirm the " +
      "care provider a second time yourself first, just call it once you have the caregiverId and date/time.",
    input_schema: {
      type: "object",
      properties: {
        clientId:      { type: "string", description: "The client's user ID" },
        caregiverId:   { type: "string", description: "The care provider's Firestore document ID" },
        applicationId: { type: "string", description: "The job_applications document ID (optional)" },
        preferredDate: { type: "string", description: "Date in YYYY-MM-DD format" },
        preferredTime: { type: "string", description: "Time in HH:MM (24h) format" },
        interviewType: { type: "string", enum: ["video","phone","in_person"], description: "Default: video — the website has no selector, every interview is video." },
        jobId:         { type: "string", description: "Optional — the job_posts document ID this interview relates to, if the family mentions a specific posted job." },
        notes:         { type: "string", description: "Optional — anything the family wants to flag for the interview (topics to discuss, etc.), same as the website modal's Notes field." },
      },
      required: ["clientId", "caregiverId", "preferredDate", "preferredTime"],
    },
  },
  {
    // 2026-09-09 (live-caught): "I'd already sent their info before. Want me
    // to send their profiles again?" has been a real, standing offer in the
    // no-new-match re-offer message since 2026-09-07 with nothing behind it —
    // there was no way to actually resend a caregiver's profile, only to send
    // one for the first time as part of a fresh match. This tool delivers on
    // that promise: same caption + tappable profile-link format the initial
    // match gallery sends (services/api.ts's /p/{id} share link, which
    // previews with the caregiver's name + photo).
    name: "resend_caregiver_profile",
    description:
      "Re-send a care provider's profile card (rate, specialties, tappable link with their name + photo preview) to " +
      "the family — the same message format the initial match gallery sends. Use when the family asks to see a " +
      "care provider's profile again (e.g. after 'I'd already sent their info before — want me to send it again?'), " +
      "or wants to resend/re-share someone's info for any reason. Pass the caregiverId from pendingMatches or " +
      "reofferableCaregivers — never guess an id from a name.",
    input_schema: {
      type: "object",
      properties: {
        clientId:    { type: "string", description: "The client's user ID" },
        caregiverId: { type: "string", description: "The care provider's Firestore document ID (from pendingMatches/reofferableCaregivers, never a name)" },
      },
      required: ["clientId", "caregiverId"],
    },
  },
  {
    name: "respond_to_interview_request",
    description:
      "The Interviews tab's Accept / Decline buttons on a PENDING interview request. Accept is gated like the site (membership, then background check); " +
      "Decline never is. Not for moving the time — that is reschedule_interview (Propose new time) / accept_interview_reschedule (Accept new time); " +
      "not for an already-accepted interview — that is cancel_interview. Nothing to say to the family here: the site sends the notification.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:   { type: "string", description: "The care provider's Firestore document ID" },
        interviewId:   { type: "string", description: "The video_interviews document ID — omit for a bare \"accept\" right after an interview notice (it uses that interview). Never guess an id." },
        decision:      { type: "string", enum: ["accept","decline"], description: "accept or decline" },
      },
      required: ["caregiverId", "decision"],
    },
  },
  {
    name: "get_care_team",
    description:
      "The website's My Care Team page, exactly: the Active tab (care providers with an accepted booking that still has a scheduled " +
      "or in-progress visit) and the Past tab (cancelled/completed bookings, or accepted ones whose visits have all run out — the " +
      "most recent booking per care provider; a care provider is never in both). Each card: name, photo, 'Active booking' pill (active tab), " +
      "stars + review count or 'No reviews yet', verification, years of experience, $rate/hr (the booking's rate, else the profile " +
      "rate), the booking's schedule days, up to 3 specialties, 'Caring for: <recipients>', and its buttons — Message, Profile, and " +
      "Re-book (Past tab only, when the family already completed an interview with them). Optional query = the page's 'Search by " +
      "name…' box. Call when they ask 'who's on my team', 'my care providers', 'who do I have', 'who used to help us'. Care Provider phone " +
      "numbers are never part of this page — messaging goes through send_caregiver_message.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID" },
        tab:      { type: "string", enum: ["active", "past", "both"], description: "Which tab to return (default both)." },
        query:    { type: "string", description: "The page's Search by name… box — case-insensitive name match." },
      },
      required: ["clientId"],
    },
  },
  {
    name: "edit_job_post",
    description:
      "Edit an existing OPEN job post — the website's Edit post modal (Care Requests > Posts > ... > Edit post), same " +
      "fields, same rules: description, rate or rateFlexible (flexible stores rate 0), jobFrequency, startDate, " +
      "endDate or ongoing (ongoing clears the end date), daysOfWeek, timeOfDay, careTypes (must stay non-empty), " +
      "petsInHome, smokingHousehold, caregiversNeeded, recipientsCount. Read the post's current values back to the " +
      "family (list_client_jobs) and confirm the exact changes before calling. Cannot change status — use " +
      "cancel_job_post for that.",
    input_schema: {
      type: "object",
      properties: {
        jobId:            { type: "string", description: "The job_posts document ID" },
        clientId:         { type: "string", description: "The client's user ID (ownership check)" },
        description:      { type: "string" },
        rate:             { type: "number", description: "Hourly rate" },
        rateFlexible:     { type: "boolean", description: "true = 'Rate flexible' (rate stored as 0)" },
        jobFrequency:     { type: "string", enum: ["occasional", "part-time", "full-time"] },
        startDate:        { type: "string", description: "YYYY-MM-DD" },
        endDate:          { type: "string", description: "YYYY-MM-DD — ignored when ongoing is true" },
        ongoing:          { type: "boolean" },
        daysOfWeek:       { type: "array", items: { type: "string" } },
        timeOfDay:        { type: "array", items: { type: "string" } },
        careTypes:        { type: "array", items: { type: "string" }, description: "At least one" },
        petsInHome:       { type: "boolean" },
        smokingHousehold: { type: "boolean" },
        caregiversNeeded: { type: "number" },
        recipientsCount:  { type: "number" },
      },
      required: ["jobId", "clientId"],
    },
  },
  {
    name: "send_client_message",
    description:
      "Send a message to a client on behalf of a care provider. Delivers by text AND posts into the same chat thread the " +
      "family sees in their website Inbox, so this shows up as a real reply there, not just in this SMS conversation. " +
      "Call it in the same turn they give you the message (including a reply to a family's texted Inbox message, even \"will do\"), then say it was sent.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        clientId:    { type: "string", description: "The family's clientId from the booking / calendar / inbox data (the shift's own clientId — never typed by the care provider). Optional only when the care provider works with ONE family; with several the tool returns them and you must ask which." },
        message:     { type: "string", description: "The message to send to the client" },
      },
      required: ["caregiverId", "message"],
    },
  },
  {
    name: "get_recent_messages",
    description:
      "The website's Inbox page, exactly. Without counterpartId: the thread list — every conversation (newest first) minus " +
      "blocked or deleted ones, grouped like the page into My Care Team (care providers on an accepted booking), Other Care Providers " +
      "and Support, each with the last message (or 'Start a conversation'), its time and unread count; 'query' is the page's " +
      "search box (name or last message). With counterpartId: that conversation's messages oldest → newest (hiding anything " +
      "before the family deleted it), and it marks the thread read exactly like opening it on the page. Use for 'what did " +
      "Basra say', 'any new messages', 'catch me up'.",
    input_schema: {
      type: "object",
      properties: {
        userId:       { type: "string", description: "The current user's ID (client or care provider)" },
        counterpartId:{ type: "string", description: "Specific care provider or client ID to filter (optional)" },
        limit:        { type: "number", description: "Messages to return for one conversation (default 20, max 50)" },
        query:        { type: "string", description: "The Inbox search box — filters the thread list by contact name or last message" },
        role:         { type: "string", enum: ["client", "caregiver"], description: "Whose inbox this is (default client)" },
      },
      required: ["userId"],
    },
  },

  // ── Platform-action tools (post-onboarding) ───────────────────────────────
  {
    name: "list_client_jobs",
    description:
      "The family's Care Requests > Posts tab: every job post with exactly what its card shows — title, status, type " +
      "(jobFrequency), start/end date, location, rate (or rate flexible) with billedHourlyRate (the rate plus the service fee, what the family pays per hour), days, time of day, care types, description, " +
      "recipientsCount ('1 person'), caregiversNeeded with hiredCount ('0 of 1 hired'), and pendingApplicantCount. " +
      "status 'open' = the Open pill, 'closed' = the Closed pill (anything not open).",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID" },
        status:   { type: "string", enum: ["open","closed","filled","cancelled","all"], description: "Filter (default: all)" },
      },
      required: ["clientId"],
    },
  },
  {
    name: "cancel_job_post",
    description:
      "Close an open job post. Call it as soon as the client says they want it closed — the platform asks them to confirm before it closes, so do NOT ask for a separate yes first.",
    input_schema: {
      type: "object",
      properties: {
        jobId:    { type: "string", description: "The job_posts document ID" },
        clientId: { type: "string", description: "The client's user ID (ownership check)" },
      },
      required: ["jobId", "clientId"],
    },
  },
  {
    name: "list_job_applicants",
    description:
      "The website's View Applicants panel for one job post: pending applicants (same as the panel) with name, rate, " +
      "experience, cover note, and — exactly as the panel labels them — whether each is locked: label 'Hired' (accepted " +
      "booking), 'Booking Sent', 'Interviewed', or 'Interview Sent', else null when Request Interview / Decline are " +
      "available. Pass includeDecided:true to also see rejected/withdrawn applications.",
    input_schema: {
      type: "object",
      properties: {
        jobId:          { type: "string", description: "The job_posts document ID" },
        clientId:       { type: "string", description: "The client's user ID (access check)" },
        includeDecided: { type: "boolean", description: "Default false — pending only, like the panel" },
      },
      required: ["jobId", "clientId"],
    },
  },
  {
    name: "update_caregiver_availability",
    description:
      "The Calendar page's Update Availability modal — a 7-day × 4-block grid (Morning 6am–12pm, Afternoon 12pm–6pm, Evening 6pm–12am, Overnight 12am–6am). " +
      "Pass taps as day → blocks: set (replace a whole day; [] clears it), add (turn cells on), remove (turn cells off; [] or \"all\" clears the day). Days: monday…sunday (or mon…sun); blocks: morning/afternoon/evening/overnight/all. " +
      "Saves exactly what the modal saves: caregivers.weeklyAvailability as the whole week of canonical slots. Nothing else changes. Returns the grid as text to read back. " +
      "For a multi-step conversation about their week, prefer letting the care provider's own words start the availability flow; call this for a clear one-shot change like 'add Tuesday afternoons'.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        set:    { type: "object", description: "day → blocks to REPLACE that day with, e.g. {\"monday\":[\"morning\",\"afternoon\"],\"friday\":[]}" },
        add:    { type: "object", description: "day → blocks to add, e.g. {\"tuesday\":[\"afternoon\"]}" },
        remove: { type: "object", description: "day → blocks to remove, or \"all\" / [] to clear the day, e.g. {\"sunday\":\"all\"}" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "browse_job_board",
    description:
      "The care provider's Jobs page (Available Jobs tab), exactly as the website lists it — this tool TEXTS THE NUMBERED LIST ITSELF, say nothing else this turn. Every open job, newest first, minus the ones they already " +
      "applied to or hid, within their travel distance when set. No fit or skills ranking — the site has none. Each entry is one card (title, location, " +
      "distance, rate or Flexible, frequency, Day/Night, date, hours) plus the button the site would show (Apply Now, or the gate that replaces it). " +
      "Pass sort 'nearest' with limit 4 for the dashboard's Nearby Jobs. Pass filters = the page's sidebar, set from what they said ('morning shifts over $25 on weekends' → timeOfDay ['morning'], payMin 25, days ['Sat','Sun']); " +
      "the list header then names the filters. refine:true narrows the list they were just shown (merges with its filters); more:true keeps that list's filters. " +
      "There is NO distance filter — the page has none; the list is already within the travel distance on their profile (update_caregiver_profile changes it). " +
      "total = the page's 'N jobs found'.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        sort:        { type: "string", enum: ["newest", "nearest"], description: "newest = the Jobs page order (default); nearest = the dashboard's Nearby Jobs order" },
        limit:       { type: "number", description: "Optional cap (the dashboard shows 4); omit for the Jobs page, which is texted 2 at a time" },
        more:        { type: "boolean", description: "true when they ask for more / the next ones — continues the last list where it left off (numbers keep counting, same filters)" },
        refine:      { type: "boolean", description: "true when they are narrowing the list just shown ('only weekends') — the filters you pass are merged over that list's filters" },
        filters: {
          type: "object",
          description: "The page's sidebar filters — only the controls the care provider asked for; unknown values are dropped (never guessed)",
          properties: {
            search:    { type: "string", description: "Area or skill text (matches title, location, requirements)" },
            payMin:    { type: "number", description: "Pay Rate ($/hr) minimum — a Flexible-rate job counts as $0" },
            payMax:    { type: "number", description: "Pay Rate ($/hr) maximum" },
            timeOfDay: { type: "array", items: { type: "string", enum: ["morning", "afternoon", "evening", "overnight"] }, description: "Morning 6am–12pm, Afternoon 12pm–6pm, Evening 6pm–12am, Overnight 12am–6am" },
            days:      { type: "array", items: { type: "string", enum: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] }, description: "weekends = Sat, Sun; weekdays = Mon–Fri" },
            seniors:   { type: "array", items: { type: "string", enum: ["1", "2", "3+"] }, description: "People in the home" },
            careTypes: { type: "array", items: { type: "string", enum: [...CANONICAL_SERVICES] }, description: `Care Type — exact names from either list. Senior care: ${CARE_TYPE_LABELS.join(", ")}. Child care: ${CHILD_SERVICE_LABELS.join(", ")}.` },
            careType:  { type: "string", enum: ["senior", "child"], description: "The optional Care type view filter at the top of the panel, for any provider: only senior-care posts, or only child-care posts (read from the services on each post). Leave it out to see every post (the default)." },
          },
        },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "get_job_details",
    description:
      "The Jobs page's Details modal for ONE job: title, rate, location, frequency, care types, starting date, days, time, people in the home, hours/week, " +
      "description, and the footer the site shows (their interview or application status for it, or Apply Now / the gate). " +
      "The family's name is NOT shown until the family has accepted them — say so if asked. This tool TEXTS THE DETAILS ITSELF — say nothing else this turn. " +
      "Pass the number they said; with no number or id it shows the job just noticed / just discussed.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        number:      { type: "number", description: "The job's number in the list browse_job_board texted ('2', 'details on 3'). Preferred." },
        jobId:       { type: "string", description: "The job_posts document ID — only when you already have it." },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "hide_job",
    description:
      "The Jobs page's Hide button: hide a job from their board (shared with the website's 'View hidden jobs'). Never applies or declines anything.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        jobId:       { type: "string", description: "The job_posts document ID" },
      },
      required: ["caregiverId", "jobId"],
    },
  },
  {
    name: "unhide_job",
    description:
      "The 'View hidden jobs' tab's Unhide button: put a hidden job back on their board. Omit jobId to LIST their hidden jobs (title, location, rate) like that tab.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        jobId:       { type: "string", description: "The job_posts document ID to unhide; omit to list hidden jobs" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "start_apply_flow",
    description:
      "The Jobs page's Apply Now button, as RosalyCares' scripted step-by-step flow — the ONLY way a care provider applies to a job. " +
      "It shows them the Apply modal's contents (Your Profile, Client's budget), asks for the optional cover letter, then asks them to " +
      "say yes or no to the send question, and submits the site's exact application. This tool TEXTS THE FIRST STEP ITSELF — say nothing else this turn. " +
      "They can back out at any step. Call it as soon as they want to apply: pass the number they said ('apply to 2'); with no number or id " +
      "(\"apply\", \"I'd like to apply to this job\") it applies to the job just shown / just noticed. Never guess a job id.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        number:      { type: "number", description: "The job's number in the list browse_job_board texted. Preferred." },
        jobId:       { type: "string", description: "The job_posts document ID — only when you already have it." },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "start_interview_reschedule_flow",
    description:
      "The Interviews tab's Propose new time / Reschedule / Propose different time button, as RosalyCares' scripted step-by-step flow — the ONLY way " +
      "a care provider proposes a new interview time. Asks the date, then a time from the site's picker (9:00 AM–6:00 PM, on the hour or half hour), " +
      "then SEND or CANCEL, and writes the site's exact proposal (the family confirms; the interview's time doesn't change until they do). " +
      "This tool TEXTS THE FIRST STEP ITSELF — say nothing else this turn. They can back out at any step.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        interviewId: { type: "string", description: "The video_interviews document ID (from list_interviews)" },
      },
      required: ["caregiverId", "interviewId"],
    },
  },
  {
    name: "get_my_applications",
    description:
      "The Jobs page's My Applications tab, exactly as the site shows it: every application (Pending / Closed sub-tabs; accepted ones appear in neither), " +
      "each with the job title, location, rate, status label, any linked interview's status, frequency, care types, days, cover letter, applied date, " +
      "and canWithdraw (the site's Withdraw button: pending AND no pending/accepted/confirmed interview).",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "get_pending_timesheets",
    description:
      "The website's Timesheets page, exactly. tab 'needs_review' (default) = the Needs Review pill: the care provider's submitted hours " +
      "waiting on the family (Review & Approve), counters waiting on the family (Review & Respond), failed payments (Retry payment), " +
      "plus the ones waiting on someone else (correction sent, under review) — grouped by care provider like the page. tab 'history' = " +
      "the History pill: approved / auto-approved / paid, with an optional from/to date range and the report totals (shifts, hours, pay). " +
      "Each row is the card: care provider, date, clock in/out, hours (h:mm:ss), rate, base pay, additional charges, total, status label " +
      "and hint, correction timeline, and its button. Use for 'anything to approve', 'what did I pay Basra', 'my payment history'.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID" },
        tab:      { type: "string", enum: ["needs_review", "history"], description: "Which pill (default needs_review)" },
        from:     { type: "string", description: "History report start date, YYYY-MM-DD (optional)" },
        to:       { type: "string", description: "History report end date, YYYY-MM-DD (optional)" },
      },
      required: ["clientId"],
    },
  },
  {
    name: "get_care_journal_client",
    description: "The care provider's notes from the family's completed visits — the running notes written during the visit and the closing note, from the shift record (what the Past Bookings card shows). Use for 'what did Basra write', 'any notes from this week'. Never describe how the person is doing beyond these words.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID" },
        limit:    { type: "number", description: "Number of entries (default 5, max 20)" },
      },
      required: ["clientId"],
    },
  },
  {
    name: "get_payment_update_link",
    description:
      "The website's Timesheets > Payment Method tab: whether a card is on file (brand + last 4) and the same button the page shows — " +
      "'Add a card' (a membership-page link when the family has no billing account yet) or 'Manage payment method' (a Stripe Billing " +
      "Portal link that returns to the Timesheets page). Send the link; never ask for card details in chat.",
    input_schema: {
      type: "object",
      properties: {
        clientId: { type: "string", description: "The client's user ID" },
      },
      required: ["clientId"],
    },
  },
  {
    name: "retry_shift_payment",
    description:
      "Retry a failed visit payment. Use when the family says a payment failed and asks to run it again — " +
      "typically after they've fixed their card (get_payment_update_link). Only works on a shift whose " +
      "payment is currently in the failed state; re-charges the amount already owed for that visit. " +
      "Use get_pending_timesheets first if you don't know which visit's payment failed.",
    input_schema: {
      type: "object",
      properties: {
        appointmentId: { type: "string", description: "The appointment/shift ID whose payment failed" },
        clientId:      { type: "string", description: "The client's user ID (ownership check)" },
      },
      required: ["appointmentId", "clientId"],
    },
  },
  {
    name: "send_onboarding_link",
    description:
      "Generate AND send a tappable onboarding/signup link directly to this chat. Use this whenever a family " +
      "or care provider asks you to (re)send a subscription/payment, identity verification, profile photo, " +
      "background check, or payout-setup link. The tool sends the link itself — after it succeeds, just " +
      "briefly confirm (e.g. \"Sent! Tap the link to verify your identity\"). NEVER create a support ticket for a " +
      "link you can send with this tool. Pick the linkType that matches what they asked for. NEVER tell the user " +
      "a link is coming or being pulled up without calling this tool in the same turn — narrating a link does not " +
      "send anything.",
    input_schema: {
      type: "object",
      properties: {
        linkType: {
          type: "string",
          enum: [
            "client_payment",
            "client_identity",
            "caregiver_membership",
            "caregiver_photo",
            "caregiver_background_check",
            "caregiver_payouts",
          ],
          description:
            "Which link to send. Families: client_payment (subscription / payment method setup), client_identity " +
            "(identity verification). Care Providers: caregiver_membership (annual membership), caregiver_photo, " +
            "caregiver_background_check, caregiver_payouts (Stripe payout setup). There is no document-upload link " +
            "(transport documents were retired 2026-10-06 — Transportation is the driving record only).",
        },
      },
      required: ["linkType"],
    },
  },
  {
    name: "get_background_check_status",
    description:
      "Look up the care provider's OWN background-check status (Checkr). Use when a care provider asks \"what's the status " +
      "of my background check\", \"did my check come back\", or \"am I cleared yet\". Returns the current status so " +
      "you can answer directly instead of deflecting to support. Do not promise a specific completion time.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID (auto-injected)" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "get_payout_status",
    description:
      "Look up the care provider's OWN Stripe payout (Connect) setup status. Use when a care provider asks \"is my payout " +
      "set up\", \"can I get paid yet\", \"did my bank connect\", or asks you to set up / (re)send the payout link. " +
      "Returns the LIVE status so you answer truthfully — NEVER say payouts are live, ready, or set up unless " +
      "summary is \"active\". When summary is anything else, send the setup link with send_onboarding_link " +
      "(linkType caregiver_payouts) instead of claiming it's done.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID (auto-injected)" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "get_signup_completeness",
    description:
      "FINAL SIGNUP CHECK — audit the user's account for anything their signup missed. Works for BOTH roles: " +
      "care providers (profile fields, photo, membership, background check, payout setup, visibility to families) and " +
      "families (membership payment, care-recipient profile, care plan). Use right after signup wraps up, or when " +
      "anyone asks \"did I miss anything\", \"is my profile complete\", \"am I all set\". Returns `missing` (real " +
      "gaps, each with a `fix`) and `optionalGaps` (nice-to-haves — never call these missing). Ground your answer " +
      "ONLY on this result: if `complete` is true say so plainly; if not, walk through the gaps and offer the fix — " +
      "when a fix names send_onboarding_link, call that tool when they say yes.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID (auto-injected on care provider turns)" },
        clientId:    { type: "string", description: "The family/client's user ID (auto-injected on family turns)" },
      },
      required: [],
    },
  },
  // ── Account & profile ─────────────────────────────────────────────────────
  {
    name: "update_user_profile",
    description: "Update the client's own profile fields (address, photoUrl). The account holder's name cannot be changed here or on the site — a correction goes through contact_support. Confirm changes with the family by reading back the new values before calling. If they want to change their PHONE number, pass requestPhoneChange:true instead — login here is by phone number, so a change is never a simple field edit: it emails a secure link to the address on file, and the actual new number is entered and verified there, never over SMS. Tell them to check their email; do NOT ask them for the new number yourself.",
    input_schema: {
      type: "object",
      properties: {
        userId:    { type: "string", description: "The user's ID" },
        requestPhoneChange: { type: "boolean", description: "Set true to start a phone number change (see description) — this is a request flag, not the new number itself" },
        address:   { type: "string", description: "New street address (optional)" },
        city:      { type: "string", description: "New city (optional)" },
        state:     { type: "string", description: "New state (optional)" },
        zip:       { type: "string", description: "New ZIP code (optional)" },
        photoUrl:  { type: "string", description: "New profile photo URL (optional) — must be a real https link to an image. Never pass a typed word like 'skip' here; if the family declines a photo, leave it out." },
        photoFromMessage: { type: "boolean", description: "Set true to use the photo the family just attached in this conversation as their profile photo (pass phone too). Leave photoUrl out in that case." },
        phone:     { type: "string", description: "The family's phone (session id) — needed with photoFromMessage" },
      },
      required: ["userId"],
    },
  },
  {
    name: "request_email_change",
    description: "Recovery-email changes and confirmations — the same steps as the site's Account Settings. With newEmail: if the CURRENT recovery email is confirmed, an approval link goes to THAT address first (result.stage awaiting_old_approval; RosalyCares also texts them that they can reply APPROVE from this phone instead, or NO); once approved, the new address gets its confirmation link (stage awaiting_new_confirm). Nothing changes until the new inbox's link is tapped. With resend:true (no newEmail): re-sends the confirmation link for the address already on file when it is not confirmed yet.",
    input_schema: {
      type: "object",
      properties: {
        userId:   { type: "string", description: "The user's ID" },
        newEmail: { type: "string", description: "The new email address (omit when resend is true)" },
        resend:   { type: "boolean", description: "true = re-send the confirmation link for the unconfirmed address already on file" },
      },
      required: ["userId"],
    },
  },
  // ── Favorites ─────────────────────────────────────────────────────────────
  {
    name: "save_caregiver_favorite",
    description: "Save a care provider to the family's favorites list for quick access later.",
    input_schema: {
      type: "object",
      properties: {
        clientId:    { type: "string", description: "The client's user ID" },
        caregiverId: { type: "string", description: "The care provider to save" },
      },
      required: ["clientId", "caregiverId"],
    },
  },
  {
    name: "unsave_caregiver_favorite",
    description: "Remove a care provider from the family's favorites list.",
    input_schema: {
      type: "object",
      properties: {
        clientId:    { type: "string", description: "The client's user ID" },
        caregiverId: { type: "string", description: "The care provider to remove" },
      },
      required: ["clientId", "caregiverId"],
    },
  },
  // ── Safety: block + report ────────────────────────────────────────────────
  {
    name: "set_block_status",
    description: "Block, unblock, or file an abuse report against another user. For action:'block' or 'report': get who (and for 'report', what happened), then call — the system itself reads it back and asks the family to say yes before anything is saved, so do NOT ask for a separate yes first. Unblocking needs no confirmation. Reporting tells the family ops will follow up within 24 hours.",
    input_schema: {
      type: "object",
      properties: {
        userId:        { type: "string", description: "The acting user's ID (the family's userId, or the care provider's caregiverId — the same uid)" },
        targetUserId:  { type: "string", description: "The user being blocked, unblocked, or reported" },
        action:        { type: "string", enum: ["block", "unblock", "report"], description: "block, unblock, or report" },
        reason:        { type: "string", description: "Optional reason for a block (helps ops triage)" },
        category:      { type: "string", description: "Required for action:'report'. One of: harassment, scam, safety_concern, inappropriate_content, other" },
        description:   { type: "string", description: "Required for action:'report'. Short description of what happened" },
      },
      required: ["userId", "targetUserId", "action"],
    },
  },
  {
    name: "delete_conversation",
    description: "Clear a message conversation from the requesting user's own Inbox (mirrors the website's 'Delete conversation' menu action). Only hides it for this user — the other party's copy and the message history are untouched, and it resurfaces automatically the next time either side sends a new message.",
    input_schema: {
      type: "object",
      properties: {
        userId:        { type: "string", description: "The user clearing the conversation (whose Inbox this affects)" },
        counterpartId: { type: "string", description: "The other person in the conversation (care provider or client ID)" },
      },
      required: ["userId", "counterpartId"],
    },
  },
  {
    name: "mark_messages_read",
    description: "Mark all unread messages in a conversation as read and clear its unread badge (mirrors the website's Inbox automatically marking messages read when a conversation is opened). Use when the family/care provider says something like 'mark my messages as read' or 'I've seen those'.",
    input_schema: {
      type: "object",
      properties: {
        userId:        { type: "string", description: "The user marking messages as read" },
        counterpartId: { type: "string", description: "The other person in the conversation (care provider or client ID)" },
      },
      required: ["userId", "counterpartId"],
    },
  },
  {
    name: "cancel_followup",
    description: "Cancel a previously scheduled follow-up (from schedule_followup) before it fires. Use when the family says 'never mind that follow-up' or 'cancel the check-in you set'. Pass the triggerId returned by schedule_followup.",
    input_schema: {
      type: "object",
      properties: {
        triggerId: { type: "string", description: "The follow-up triggerId returned by schedule_followup" },
        userId:    { type: "string", description: "The owning user — auto-injected; used to verify you own this follow-up" },
      },
      required: ["triggerId", "userId"],
    },
  },
  {
    name: "get_pending_schedule_amendments",
    description:
      "List schedule-change requests still awaiting the care provider's answer — the OTHER kind of card on the site's " +
      "My Bookings > Requests tab (booking_amendments with status 'pending': a new recurring day or one-off visit " +
      "the family asked to add to an accepted booking via request_schedule_amendment). Pass clientId for a family's " +
      "own pending changes, or caregiverId for changes a care provider still needs to accept/decline. Each result " +
      "carries its amendmentId for manage_booking action:'cancel_pending_amendment'. get_pending_booking_requests " +
      "does NOT include these.",
    input_schema: {
      type: "object",
      properties: {
        clientId:    { type: "string", description: "The client's Firestore document ID (provide this OR caregiverId)" },
        caregiverId: { type: "string", description: "The care provider's Firestore document ID (provide this OR clientId)" },
      },
      required: [],
    },
  },
  {
    name: "get_past_visits",
    description:
      "List past visits — the site's My Bookings > Past Bookings tab exactly: this client's (or care provider's) shifts " +
      "with status 'completed' or 'cancelled', newest first, with care provider, date (and weekday), times, who cancelled, " +
      "and for completed visits the actual start/end stamps and paid flag. Use for 'when was the last visit', 'did " +
      "Tuesday's visit happen', 'which visits got cancelled', 'how many visits has Basra done'. " +
      "get_upcoming_appointments only covers scheduled/in-progress/needs_replacement visits, never these.",
    input_schema: {
      type: "object",
      properties: {
        clientId:    { type: "string", description: "The client's Firestore document ID (provide this OR caregiverId)" },
        caregiverId: { type: "string", description: "The care provider's Firestore document ID (provide this OR clientId)" },
        limit:       { type: "number", description: "Max visits to return (default 20, max 50)" },
      },
      required: [],
    },
  },
  {
    name: "get_resendable_booking_requests",
    description:
      "The website's Resend rows on Care Requests > Interviews: booking requests the care provider declined or the " +
      "family cancelled that can be resent (the latest request per care provider+job/interview, when it is declined or " +
      "cancelled — a newer pending/accepted request for the same pairing hides the row, exactly as the site does). " +
      "Call this for 'do I have a booking I can resend?', 'which requests were declined/cancelled?', or before " +
      "offering a resend. NEVER infer resendability from get_pending_booking_requests or get_past_visits — those " +
      "read different records. To actually resend, call start_resend_booking_flow.",
    input_schema: {
      type: "object",
      properties: {
        clientId:    { type: "string", description: "The client's Firestore document ID" },
        caregiverId: { type: "string", description: "Optional — only requests with this care provider" },
      },
      required: ["clientId"],
    },
  },
  {
    name: "show_active_bookings",
    description:
      "The care provider Bookings page's Active Bookings tab — this tool TEXTS the bookings itself, each card WHOLE (2 at a time, MORE for the rest): " +
      "family · Ongoing (· Schedule paused), Starts, day-by-day shift times with hours, address + lifestyle chips, $rate/hr · Card, the booking note, " +
      "the Care plan & preferences details (care recipients with relationship and the family's note, Care Plan with subtasks, Lifestyle & Preferences, Emergency Contact), " +
      "then UPCOMING SHIFTS — two per booking like the page, every one with allVisits:true (they text VISITS) — each visit: date, time, Scheduled / In Progress, tasks done, its own schedule-change note when it has one, a pending reschedule proposal. " +
      "Call it ONLY when they ask to SEE their bookings / schedule ('show my bookings', 'my schedule'); when they say MORE call it again with more:true. Send nothing else this turn. " +
      "For a QUESTION ('do I have another shift today?', 'when is my next visit?', 'what's the note for tomorrow?') use get_active_bookings with caregiverId and answer in a sentence — never text the whole tab for a question.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        more:        { type: "boolean", description: "true when they ask for more — continues the last list" },
        allVisits:   { type: "boolean", description: "true to list every upcoming visit of each booking (the page's Show more); default shows two per booking" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "show_past_bookings",
    description:
      "The care provider Bookings page's Past Bookings tab — this tool TEXTS it itself: one card per past booking (family · N completed · N missed · N cancelled), " +
      "two visits per card (a completed visit with its actual Started – Ended stamps and duration; a missed visit with 'say log n'; a cancelled visit), numbered across the tab; " +
      "2 cards per text, MORE for the rest; PAST VISITS shows every visit. Pass visitNumber to text ONE completed visit's detail (scheduled + actual times, tasks per recipient done / not done, " +
      "visit notes, closing note) — the page's click-through. Call it for 'my past visits', 'what did I do last week', 'which visits got cancelled', 'did I miss a shift'. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        more:        { type: "boolean", description: "true when they ask for more — continues the last list" },
        allVisits:   { type: "boolean", description: "true to list every visit of each booking (PAST VISITS)" },
        visitNumber: { type: "number", description: "the number of a visit from the last texted list — texts that visit's detail instead of the tab" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "start_log_hours_flow",
    description:
      "The Past Bookings tab's Log Hours button on a MISSED visit (scheduled, its time passed, never started) — the ONLY way to log it over text. Starts RosalyCares' scripted flow: " +
      "actual start, actual end, which tasks were done, a note, then LOG saves the page's exact write (completed + the times + loggedManually) and texts 'Hours logged successfully'. " +
      "Pass number = the visit's number from the last past-bookings list ('log 3'), or shiftId. Gated like the page (membership, then background check). Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        number:      { type: "number", description: "The visit number from the last texted Past Bookings list" },
        shiftId:     { type: "string", description: "The shifts document ID (instead of number)" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "show_timesheets",
    description:
      "The care provider Payments page's Timesheets tab, TEXTED by the tool itself (agents/caregiverTimesheets.ts): chip 'unsubmitted' (completed visits with no hours submitted — each numbered, with clock in/out, duration, est. pay, Not submitted), " +
      "'pending' (Pending client review / Correction Received / Counter sent / Awaiting Payment) or 'history' (Approved / Auto-approved / Paid …, grouped by month, 5 at a time, MORE → more:true). " +
      "With number it texts that row's full card (rate, clock in/out, charges, total, auto-approve time, the correction history). Call it for 'my timesheets', 'did my hours go through', 'what's pending', 'what did I get paid'. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        chip:        { type: "string", enum: ["unsubmitted", "pending", "history"], description: "Which chip to text (default unsubmitted)" },
        number:      { type: "number", description: "A row number from the last texted Timesheets list → its full card instead of a list" },
        more:        { type: "boolean", description: "History only: the next 5 older rows" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "start_submit_hours_flow",
    description:
      "The Timesheets tab's Submit hours button on an Unsubmitted completed visit — the ONLY way to submit hours over text. Starts RosalyCares' scripted flow: it texts the modal (clock in / out from the visit itself, duration, base pay), asks for additional charges (or NONE), shows the total and the page's payment note, then SUBMIT runs the site's own server write and texts 'Hours submitted — awaiting client approval'. " +
      "Pass number = the visit's number from the last texted Timesheets list ('submit 2'), or shiftId; with neither and exactly one unsubmitted visit it uses that one. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        number:      { type: "number", description: "The visit number from the last texted Timesheets list" },
        shiftId:     { type: "string", description: "The shifts document ID (instead of number)" },
        charges:     { type: "array", items: { type: "string" }, description: "Additional charges the care provider ALREADY named in their message, one string each in their own words with the amount (e.g. \"supplies 12.50 - groceries for her dinner\"). Leave out when they named none — never invent one." },
        times:       { type: "string", description: "REQUIRED whenever the care provider's message contains ANY clock time or says a time is wrong (\"submit but I finished 10:15am\", \"submit, I left at 4\", typos like \"10;15\" too): their words, copied. Without it the recorded clock-out is used and their real time is lost. Leave out only when the message has no time." },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "start_review_correction_flow",
    description:
      "The Timesheets tab's Review & Respond button on a timesheet the family corrected (Correction Received) — the ONLY way to answer a correction over text. Starts RosalyCares' scripted flow: it texts what the family proposed (time, base, charges, total, their reason), then ACCEPT runs the site's accept write and texts 'Correction accepted', or COUNTER asks start, end, charge amounts, a note, then SEND runs the site's counter write and texts 'Counter-proposal sent to client'. " +
      "Pass number from the last texted Timesheets list ('review 1'), or appointmentId; with neither and exactly one correction waiting it uses that one. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:   { type: "string", description: "The care provider's Firestore document ID" },
        number:        { type: "number", description: "The row number from the last texted Timesheets list" },
        appointmentId: { type: "string", description: "The shiftHours document ID (instead of number)" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "show_families",
    description:
      "The care provider's My Families page — this tool TEXTS it itself. tab 'active' (default): every family with an accepted booking that still has a visit; 'past': the most recent finished / cancelled booking per family not currently active. " +
      "Each card = name, Active/Past pill, $rate/hr, the schedule's days, 'Caring for: <recipients>'; 2 per text, more:true continues; query = the search box (name). Numbered so FAMILY n texts the View Details modal (per recipient: relationship, the family's note, Care Plan needs, Lifestyle; then Emergency Contact). " +
      "Pass familyNumber to text ONE family's details. The Message button = send_client_message with that family's clientId from this list. Call it for 'who do I work with', 'my families', 'which families have I worked with', 'details on the Nguyen family'. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:  { type: "string", description: "The care provider's Firestore document ID" },
        tab:          { type: "string", enum: ["active", "past"], description: "Active (default) or Past" },
        query:        { type: "string", description: "Search by family name, like the page's search box" },
        more:         { type: "boolean", description: "true to continue the last list" },
        familyNumber: { type: "number", description: "text one family's View Details from the last texted list" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "show_calendar",
    description:
      "The care provider's My Calendar page — this tool TEXTS the view itself. view: 'day' (a date; default today), 'week' (offset 0 = this week, 1 = next), 'month' (YYYY-MM; default this month; includes the page's Upcoming panel), " +
      "'list' (filter all / upcoming / this-week / this-month / last-30; 5 days per text, more:true continues). Same reads as the page: their shifts (all statuses), their interviews (pending / accepted / completed), and the Available blocks from Update Availability. " +
      "Day and Week hide cancelled visits like the page; Month and List show them. Events are numbered so VISIT n / INTERVIEW n open the detail panel. " +
      "Pass visitNumber or interviewNumber to text ONE event's detail panel (a shift: status, times, address, notes, tasks per recipient, the actions available; an interview: time, type, job details, Accept/Decline/propose/Join). " +
      "Call it for 'what's my week', 'what do I have tomorrow', 'anything on Friday', 'my calendar', 'this month'. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId:     { type: "string", description: "The care provider's Firestore document ID" },
        view:            { type: "string", enum: ["day", "week", "month", "list"], description: "Which view (default week)" },
        date:            { type: "string", description: "day view: YYYY-MM-DD (default today)" },
        offset:          { type: "number", description: "week view: 0 this week, 1 next week, -1 last week" },
        month:           { type: "string", description: "month view: YYYY-MM (default this month)" },
        filter:          { type: "string", enum: ["all", "upcoming", "this-week", "this-month", "last-30"], description: "list view filter (default upcoming)" },
        more:            { type: "boolean", description: "list view: continue the last list" },
        visitNumber:     { type: "number", description: "text one visit's detail panel from the last calendar list" },
        interviewNumber: { type: "number", description: "text one interview's detail panel from the last calendar list" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "show_booking_requests",
    description:
      "The care provider Bookings page's Requests tab — this tool TEXTS the requests itself, each one WHOLE (2 at a time, MORE for the rest): the card (family, client rating, Pending, " +
      "Starts / One visit, Ongoing / Ends, day-by-day shift times with hours and the weekly total, address + lifestyle chips, rate · Card (agreed rate)) AND its full details " +
      "(care recipients with relationship and the family's note, Care Plan with subtasks, Lifestyle & Preferences, Emergency Contact, Notes), then the buttons. " +
      "Call it whenever the care provider asks about booking requests / who booked them / what they need to answer; when they say MORE call it again with more:true. Send nothing else this turn.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
        more:        { type: "boolean", description: "true when they ask for more — continues the last list" },
      },
      required: ["caregiverId"],
    },
  },
  {
    name: "get_pending_booking_requests",
    description:
      "FAMILY side: booking requests this family sent that the care provider hasn't accepted or declined yet " +
      "(booking_requests with status 'pending'), matching the family's My Bookings > Requests view. Includes shift-replacement requests (isShiftReplacement:true). " +
      "Use when a family asks 'did they respond yet?' / 'what am I still waiting on?'. (A care provider's own Requests tab is show_booking_requests.)",
    input_schema: {
      type: "object",
      properties: {
        clientId:    { type: "string", description: "The client's Firestore document ID (provide this OR caregiverId) — requests THIS FAMILY sent" },
        caregiverId: { type: "string", description: "The care provider's Firestore document ID (provide this OR clientId) — requests sent TO this care provider" },
      },
      required: [],
    },
  },
  {
    name: "get_caregiver_availability",
    description:
      "Read the care provider's weekly availability as the Calendar page's Update Availability grid reads it (Sun → Sat, each day's blocks: Morning / Afternoon / Evening / Overnight). " +
      "Returns grid (day → blocks) and text (one line per day). Call before update_caregiver_availability so you change only what they asked.",
    input_schema: {
      type: "object",
      properties: {
        caregiverId: { type: "string", description: "The care provider's Firestore document ID" },
      },
      required: ["caregiverId"],
    },
  },
  // ── CRUD/parity gap closures (agent-native audit 2026-07) ─────────────────
  {
    name: "list_interviews",
    description:
      "List scheduled/pending video or phone interviews for the caller. Pass clientId for a family's interviews or " +
      "caregiverId for a care provider's. Use before cancel_interview/reschedule_interview or when someone asks 'when " +
      "is my interview?'. Each result's scheduledTimeLocal is already in the family's local time (e.g. 'Monday, " +
      "September 7 at 5:00 PM') — always read dates/times from scheduledTimeLocal, never compute them yourself " +
      "from the raw scheduledTime (a UTC timestamp); converting several of these by hand is exactly how a real " +
      "reply once spliced one interview's real date onto a different interview's real time. If " +
      "reschedulePendingTimeLocal is set, someone (rescheduledBy) has proposed moving THIS interview to that time " +
      "— the real scheduledTime is still what's actually confirmed until accept_interview_reschedule is called by " +
      "the OTHER party (never the same party named in rescheduledBy).",
    input_schema: {
      type: "object",
      properties: {
        clientId:    { type: "string", description: "The client's user ID (provide this OR caregiverId)" },
        caregiverId: { type: "string", description: "The care provider's Firestore document ID (provide this OR clientId)" },
        // 2026-09-09 (live-caught): the old description listed "scheduled,
        // confirmed, cancelled" as valid values — none of those are real.
        // An interview is "requested" until the other side responds, then
        // "accepted" (not "confirmed", not "scheduled") or "declined". A
        // model call filtering on "scheduled" silently got zero results and
        // told the family "I don't see a scheduled interview" for one that
        // was actually sitting right there, accepted.
        status: {
          type: "string",
          enum: ["requested", "accepted", "declined", "completed", "cancelled"],
          description: "Optional filter. These are the ONLY real values — there is no 'scheduled' or 'confirmed' " +
            "status. requested = proposed, awaiting the other side's response. accepted = confirmed and upcoming " +
            "(this is what an interview you can still reschedule or join looks like). declined, completed, cancelled " +
            "are terminal.",
        },
      },
      required: [],
    },
  },
  {
    name: "cancel_interview",
    description:
      "The site's Cancel button on an interview. Either participant can cancel their own interview; the other side gets the site's own " +
      "notification (bell + text) — nothing to send or explain yourself, and no reason is asked (the site asks none). " +
      "Call this as soon as they've expressed clear intent to cancel (e.g. 'cancel it', 'yes') — do NOT ask them " +
      "to confirm again yourself first. The platform already requires and enforces an explicit confirmation before " +
      "this executes, so asking twice just makes them confirm the same thing a second time. " +
      "To move the interview to a different time instead of cancelling, use reschedule_interview.",
    input_schema: {
      type: "object",
      properties: {
        interviewId: { type: "string", description: "The video_interviews document ID" },
        clientId:    { type: "string", description: "The client's user ID (when the family cancels)" },
        caregiverId: { type: "string", description: "The care provider's Firestore document ID (when the care provider cancels)" },
      },
      required: ["interviewId"],
    },
  },
  {
    name: "reschedule_interview",
    description:
      "THE way a family or care provider moves an interview ('reschedule the interview', 'move my interview with Imran'): call list_interviews first to get the interviewId, then this. Propose a new date/time for an already-scheduled interview (status requested or accepted) — the SAME " +
      "interview record, no cancellation, no new doc, same video call link. Matches the website's own Reschedule / " +
      "Propose different time button exactly. This only PROPOSES the new time — the real scheduled time does not " +
      "change until the other party confirms via accept_interview_reschedule. Use this instead of cancelling and " +
      "calling schedule_interview again, which loses the interview's history and sends a duplicate request. If the " +
      "other party already has a proposal pending on this interview, calling this again replaces it with a " +
      "counter-proposal (mirrors the website's 'Propose different time').",
    input_schema: {
      type: "object",
      properties: {
        interviewId: { type: "string", description: "The video_interviews document ID" },
        clientId:    { type: "string", description: "The client's user ID (when the family proposes)" },
        caregiverId: { type: "string", description: "The care provider's Firestore document ID (when the care provider proposes)" },
        newDate:     { type: "string", description: "Proposed new date, YYYY-MM-DD" },
        newTime:     { type: "string", description: "Proposed new time, HH:MM (24h)" },
      },
      required: ["interviewId", "newDate", "newTime"],
    },
  },
  {
    name: "accept_interview_reschedule",
    description:
      "Answer the OTHER party's pending proposed interview time (sent via reschedule_interview). action \"accept\" " +
      "(default) is the Interviews tab's Accept new time — the moment the interview's real scheduled time actually " +
      "changes. action \"keep\" is the tab's Keep current time — the proposal is dropped, the interview stays at its " +
      "confirmed time, and the other side is told it isn't moving (use it when they say the new time doesn't work " +
      "but the original one still does; never cancel the interview or re-propose the original time for that). " +
      "Use list_interviews first if it's unclear whether a proposal is pending or who proposed it — you cannot " +
      "accept or keep against your own proposal, only the other party's.",
    input_schema: {
      type: "object",
      properties: {
        interviewId: { type: "string", description: "The video_interviews document ID — omit for a bare \"yes confirm\" / \"accept\" / \"keep it\" right after the proposal notice (it uses that interview). Never guess an id." },
        clientId:    { type: "string", description: "The client's user ID (when the family answers)" },
        caregiverId: { type: "string", description: "The care provider's Firestore document ID (when the care provider answers)" },
        action:      { type: "string", enum: ["accept", "keep"], description: "accept = Accept new time (default); keep = Keep current time (decline the proposed time, the confirmed time stands)" },
      },
      required: [],
    },
  },
  {
    name: "delete_memory_file",
    description:
      "Delete one of RosalyCares' memory files for a user entirely — the file content AND its search index. Permanent. " +
      "Use when the family asks you to forget a whole topic/file, or to clean up an ad-hoc offloaded file. " +
      "For correcting a single fact use edit_memory_file instead. " +
      "The platform asks for the confirmation before it deletes, so call as soon as you know which file — do NOT ask for a separate yes first.",
    input_schema: {
      type: "object",
      properties: {
        userId: { type: "string", description: "The user's ID" },
        file:   { type: "string", description: "Memory file slug (e.g. profile, family, recent_episodes, procedural, or an ad-hoc slug)" },
      },
      required: ["userId", "file"],
    },
  },
  {
    name: "list_blocked_users",
    description:
      "List the users this family has blocked (via set_block_status), with names where available. " +
      "Use before calling set_block_status or when they ask 'who have I blocked?'.",
    input_schema: {
      type: "object",
      properties: {
        userId: { type: "string", description: "The user's ID" },
      },
      required: ["userId"],
    },
  },
];

// Tools available to caregivers — scoped to what's relevant to their role
const CAREGIVER_TOOL_NAMES = new Set([
  "get_current_visit",
  "show_active_bookings",
  "show_calendar",
  "show_families",
  "show_past_bookings",
  "start_log_hours_flow",
  "get_active_bookings",
  "add_visit_note",
  "get_caregiver_info",
  "get_upcoming_appointments",
  "get_senior_profile",
  "read_memory_file",
  "update_memory_file",
  "edit_memory_file",
  "search_memory",
  "show_membership",
  "show_account_settings",
  "show_my_profile",
  "request_email_change",
  "contact_support",
  "get_notifications",
  "get_account_settings",
  "update_caregiver_profile",
  "pause_account",
  "reactivate_account",
  "complete_task",
  "request_instant_payout",
  "show_payouts",
  "update_caregiver_availability",
  "browse_job_board",
  "get_job_details",
  "hide_job",
  "unhide_job",
  "get_my_applications",
  "respond_to_interview_request",
  "send_client_message",
  "get_recent_messages",
  "delete_conversation",
  "mark_messages_read",
  // The Inbox's ⋮ menu for caregivers too (2026-09-30): Block / Report + the Account Settings Blocked list.
  "set_block_status",
  "list_blocked_users",
  "send_onboarding_link",
  "get_background_check_status",
  "get_payout_status",
  "get_signup_completeness",
  // U2 — caregiver action parity
  "withdraw_job_application",
  "respond_to_booking_request",
  "start_shift",
  "complete_shift",
  "update_shift_task",
  "show_timesheets", "start_submit_hours_flow", "start_review_correction_flow",
  "get_caregiver_availability",
  // Requests-tab Q&A parity (2026-09-14) — matches CaregiverBookingsPage's
  // own Requests tab (booking_requests where caregiverId + status:'pending').
  "show_booking_requests",
  // Requests/Past Bookings parity (2026-09-16): pending schedule changes and
  // completed/cancelled visits, both sides.
  "get_past_visits",
  // CRUD/parity gap closures (agent-native audit 2026-07)
  "list_interviews",
  "cancel_interview",
  // The Interviews tab's Accept new time (2026-09-27). Propose new time /
  // Reschedule and Apply Now run as scripted flows (caregiverJobFlows.ts) —
  // the modal step for step, Submit/Cancel at the end.
  "accept_interview_reschedule",
  "start_apply_flow",
  "start_interview_reschedule_flow",
  // Outbound iMessage tapbacks (Linq reactions, 2026-07) — shared with clients
  "react_to_message",
  // Booking-pipeline parity (2026-08-30) — the caregiver's own accept/decline
  // of a family's schedule-change request.
  // The Active Bookings visit's reschedule strip (caregiver sweep B1 + B4,
  // 2026-10-11): propose a new time, Accept new time / Decline a family's
  // proposal, Withdraw your own. It sat only on CAREGIVER_ONLY_TOOL_NAMES
  // before, so the model could never call it.
  "manage_shift_reschedule",
  // Account Settings phone-recovery audit (2026-09-02) — delete_account looks
  // the account up in whichever collection has it, so it works for either
  // role. The phone-change entry point didn't need a new tool slot — it's
  // update_caregiver_profile's own phone:true flag (mirrors update_user_profile).
  "delete_account",
]);
export const CAREGIVER_TOOLS: McpTool[] = MCP_TOOLS.filter(t => CAREGIVER_TOOL_NAMES.has(t.name));

// Tools that exist ONLY for the caregiver role. Excluded from client turns so the
// client surface stays under OpenAI's 128-tool hard cap (otherwise capToolsForOpenAi
// drops an arbitrary tail — which silently hid set_block_status and the 2026-07
// CRUD tools from clients). Shared tools (memory, web, reminders, messaging reads,
// send_onboarding_link, get_caregiver_info/reviews) stay client-visible.
const CAREGIVER_ONLY_TOOL_NAMES = new Set([
  "show_active_bookings",
  "show_calendar",
  "show_families",
  "show_past_bookings",
  "start_log_hours_flow",
  "add_visit_note",
  "update_caregiver_profile",
  // Scoping fix 2026-09-05 (client-tool capability audit): both operate on
  // "your own caregiver account" per their own descriptions — were reachable
  // from a client conversation too since neither was ever added here.
  "pause_account",
  "reactivate_account",
  "start_apply_flow",
  "start_interview_reschedule_flow",
  "request_instant_payout",
  "show_payouts",
  "update_caregiver_availability",
  "browse_job_board",
  "get_job_details",
  "hide_job",
  "unhide_job",
  "get_my_applications",
  "respond_to_interview_request",
  "send_client_message",
  "get_background_check_status",
  "get_payout_status",
  "withdraw_job_application",
  "respond_to_booking_request",
  "start_shift",
  "complete_shift",
  "update_shift_task",
  "show_timesheets", "start_submit_hours_flow", "start_review_correction_flow",
  "get_caregiver_availability",
  // Booking-pipeline parity (2026-08-30) — caregiver-only accept/decline.
  // Caregiver's own reschedule proposals / journal writes — were reachable from
  // a client conversation because the filter is subtractive (2026-09-23 sweep).
  "manage_shift_reschedule",
]);
export const CLIENT_TOOLS: McpTool[] = MCP_TOOLS.filter(t => !CAREGIVER_ONLY_TOOL_NAMES.has(t.name));

export async function handleToolCallForCaregiver(
  name: string,
  input: Record<string, unknown>,
  shadowMode = false,
): Promise<unknown> {
  // Claude-scheduled follow-ups are a family-only feature (2026-10-11).
  if (name === "schedule_followup" || name === "cancel_followup") {
    return toolError("PERMISSION_DENIED", "Follow-ups are scheduled for families only — not for care providers.");
  }
  return handleToolCall(name, input, shadowMode);
}

// ── MCP Resources ─────────────────────────────────────────────────────────────

export interface McpResource {
  uri: string;
  name: string;
  description: string;
  mimeType: "application/json";
}

export const MCP_RESOURCE_TEMPLATES: McpResource[] = [
  {
    uri: "cara://user/{userId}/preferences",
    name: "User Preferences",
    description: "Notification preferences, DND settings, and timezone for the user.",
    mimeType: "application/json",
  },
  {
    uri: "cara://senior/{seniorId}/profile",
    name: "Senior Profile",
    description: "Name and care needs for the care recipient (non-medical).",
    mimeType: "application/json",
  },
  {
    uri: "cara://user/{userId}/memory/{file}",
    name: "Memory File",
    description: "RosalyCares' long-term memory file: profile, family, recent_episodes, or procedural.",
    mimeType: "application/json",
  },
];

export async function handleResourceRead(
  uri: string,
  params: Record<string, string>
): Promise<{ uri: string; mimeType: "application/json"; text: string } | null> {
  // cara://user/{userId}/preferences
  const prefMatch = uri.match(/^cara:\/\/user\/([^/]+)\/preferences$/);
  if (prefMatch) {
    const userId = params.userId ?? prefMatch[1];
    const prefs  = await getPreferences(userId).catch(() => null);
    if (!prefs) return null;
    return { uri, mimeType: "application/json", text: JSON.stringify(prefs) };
  }

  // cara://senior/{seniorId}/profile
  const seniorMatch = uri.match(/^cara:\/\/senior\/([^/]+)\/profile$/);
  if (seniorMatch) {
    const seniorId = params.seniorId ?? seniorMatch[1];
    // U6 (R17): this resource used to read legacy `seniors` only — the one
    // remaining legacy-first senior read in MCP. Same repository order as
    // get_senior_profile now: canonical senior_profiles, legacy fallback.
    const { profile } = await getSeniorProfileWithSource(seniorId, db);
    if (!profile) return null;
    return { uri, mimeType: "application/json", text: JSON.stringify(profile) };
  }

  // cara://user/{userId}/memory/{file}
  const memMatch = uri.match(/^cara:\/\/user\/([^/]+)\/memory\/([^/]+)$/);
  if (memMatch) {
    const userId = params.userId ?? memMatch[1];
    const file   = (params.file ?? memMatch[2]) as MemoryFile;
    const VALID  = new Set(["profile", "health", "family", "recent_episodes", "procedural"]);
    if (!VALID.has(file)) return null;
    const content = await readMemoryFile(userId, file).catch(() => null);
    if (content == null) return null;
    return { uri, mimeType: "application/json", text: JSON.stringify({ file, content }) };
  }

  return null;
}

// ── MCP Prompts ───────────────────────────────────────────────────────────────

export interface McpPrompt {
  name: string;
  description: string;
  arguments: Array<{ name: string; description: string; required: boolean }>;
}

// (The only prompt, "morning-caregiver-briefing", was removed 2026-10-11 with
// the caregiver morning briefing itself — founder decision, caregiver sweep A3.)
export const MCP_PROMPTS: McpPrompt[] = [];

export function handlePromptGet(name: string, _args: Record<string, string>): string {
  return `Prompt "${name}" not found.`;
}

// Structured error response so Claude can reason about failures rather than hallucinating
/** The care provider's message this turn (agent_sessions.lastInboundText), when it arrived in the last 3 minutes. */
function fresh(session: Record<string, unknown>): string {
  const at = Date.parse(String(session.lastInboundAt ?? ""));
  const text = typeof session.lastInboundText === "string" ? session.lastInboundText.trim() : "";
  return text && Number.isFinite(at) && Date.now() - at < 3 * 60_000 ? text : "";
}
async function freshInboundText(phone: string): Promise<string> {
  const snap = await db.collection("agent_sessions").doc(phone).get().catch(() => null);
  return fresh((snap?.data() ?? {}) as Record<string, unknown>);
}

function toolError(code: ToolErrorCode, message: string) {
  return { _toolError: true, success: false, code, message };
}

// Mirrors the website's own paywall (hooks/useAccessGates.tsx `gate(action, ...)`)
// exactly — identity verification first, then an active membership — for the
// SAME three action types the site gates: message, booking, interview. General
// browsing/Q&A was never gated on the site either, so this is deliberately NOT
// called from read-only or conversational paths. The rule itself lives in
// agents/clientAccessGate.ts (shared with the scripted flows). When the
// family's conversation can be found, the block is texted the way the site
// shows its modal (the modal's copy + its CTA link) and the tool result tells
// the agent to add nothing.
async function checkClientAccessGate(
  clientId: string | undefined,
  action: "message" | "booking" | "interview",
  opts: { phone?: unknown; caregiverName?: string } = {},
): Promise<ReturnType<typeof toolError> | null> {
  if (!clientId) return toolError("PERMISSION_DENIED", "Cannot verify who this is for — clientId is required.");
  const { checkClientAccess, textClientGateBlock, findClientSession } = await import("../agents/clientAccessGate");
  const res = await checkClientAccess(clientId, action, opts.caregiverName);
  if (res.ok) return null;
  const doing = action === "message" ? "messaging a care provider" : action === "booking" ? "booking a care provider" : "scheduling an interview";
  const code: ToolErrorCode = res.block === "identity" ? "IDENTITY_REQUIRED" : "MEMBERSHIP_REQUIRED";
  const need = res.block === "identity" ? "needs to complete identity verification" : "needs an active membership";
  const conv = await findClientSession(clientId, opts.phone).catch(() => null);
  if (conv) {
    await textClientGateBlock(conv.phone, conv.chatId, res.block, action, opts.caregiverName);
    return toolError(code, `This family ${need} before ${doing}. RosalyCares has ALREADY texted them the ${res.block === "identity" ? "identity check" : "plan selection"} link — send NOTHING else this turn.`);
  }
  return toolError(code, res.block === "identity"
    ? `This family needs to complete identity verification before ${doing} — send them the identity verification link.`
    : `This family's membership isn't active — they need an active membership before ${doing}. Offer to send the membership payment link.`);
}

// The website's caregiver gate (hooks/useCaregiverGate.tsx) for Evia's caregiver
// ACTION tools — the site never gates viewing, so read tools never call this.
// Order: membership → background check → (transport jobs only) transport
// documents + MVR; `membershipOnly` = the site's gateMembership (messaging).
// On a block the caregiver is texted the modal's copy + the same CTA link the
// site's button gives, and the tool returns a structured error telling the
// model to add nothing.
async function checkCaregiverAccessGate(
  caregiverId: string | undefined,
  doing: string,
  opts: { phone?: unknown; transport?: boolean; membershipOnly?: boolean } = {},
): Promise<ReturnType<typeof toolError> | null> {
  if (!caregiverId) return toolError("PERMISSION_DENIED", "Cannot verify who this is for — caregiverId is required.");
  const { checkCaregiverAccess, textCaregiverGateBlock, findCaregiverSession } = await import("../agents/caregiverAccessGate");
  const res = await checkCaregiverAccess(caregiverId, { transport: opts.transport, membershipOnly: opts.membershipOnly });
  if (res.ok) return null;
  const code: ToolErrorCode = res.block === "membership" ? "MEMBERSHIP_REQUIRED"
    : res.block === "background" ? "BACKGROUND_REQUIRED" : "TRANSPORT_REQUIRED";
  const need = res.block === "membership" ? "needs an active membership"
    : res.block === "background" ? "needs a cleared background check"
    : "needs Transportation on their profile and a cleared driving-record check";
  const conv = await findCaregiverSession(caregiverId, opts.phone).catch(() => null);
  if (conv) {
    await textCaregiverGateBlock(conv.phone, conv.chatId, res.block, res.caregiver);
    return toolError(code, `This care provider ${need} before ${doing} — the website blocks it the same way. RosalyCares has ALREADY texted them the step and its link — send NOTHING else this turn.`);
  }
  return toolError(code, `This care provider ${need} before ${doing} — the website blocks it the same way. Tell them that in one line and offer the next step (${res.block === "membership" ? "send_onboarding_link caregiver_membership" : res.block === "background" ? "send_onboarding_link caregiver_background_check" : "show_membership — Settings › Membership & verification shows where the driving record stands"}).`);
}

// Ownership gate for senior PHI reads. The owning client is recorded on
// senior_profiles as `userId` (new direct-onboarding docs) OR `clientId` (the
// household back-reference written by migrateSeniorsToHousehold — those docs
// have NO userId). Check both: a recorded owner that doesn't match the session
// client is denied. When NEITHER owner field is present the doc is genuinely
// owner-less; rather than leaving PHI readable by anyone (the prior behavior),
// fail closed — except for the legacy single-senior model where the profile was
// keyed by the client's own uid (seniorId === sessionClientId), which stays
// reachable by its rightful owner. Returns a toolError on denial, or null when
// access is allowed.
async function assertSeniorAccess(seniorId: string, sessionClientId: unknown) {
  const data = (await db.collection("senior_profiles").doc(seniorId).get()).data();
  const ownerId = data?.userId ?? data?.clientId;
  if (ownerId) {
    if (ownerId !== sessionClientId) {
      return toolError("PERMISSION_DENIED", "Not authorized to access this senior's data");
    }
    return null;
  }
  // No recorded owner — allow only the legacy self-owned case, else fail closed.
  if (seniorId !== sessionClientId) {
    return toolError("PERMISSION_DENIED", "Not authorized to access this senior's data");
  }
  return null;
}

// Is this tool call a CAREGIVER's turn? qaAgent injects the speaker's identity
// last (authoritative): a caregiver turn carries userId = the caregiver's uid
// and caregiverId = that same uid, never a clientId; a family turn carries
// clientId = userId. A model-supplied caregiverId on a family turn therefore
// never equals userId, and a caregiver turn with no session userId still
// counts as the caregiver (fail-safe: the narrower read).
function isCaregiverCaller(input: Record<string, unknown>): boolean {
  const cg = input.caregiverId;
  return typeof cg === "string" && cg.length > 0 && (input.userId === undefined || input.userId === cg);
}

// The site's rule for what a caregiver may see of a family: the Bookings and
// My Families pages read booking_requests + shifts where caregiverId is hers —
// an accepted booking request with that family, or a visit (scheduled,
// in-progress or completed) with them. Same query shapes as loadFamilies /
// send_client_message (caregiverId equality, then filtered here) so no new
// composite index is needed.
async function caregiverWorksWithClient(caregiverId: string, clientId: string): Promise<boolean> {
  if (!caregiverId || !clientId) return false;
  const [bookingsSnap, shiftsSnap] = await Promise.all([
    db.collection("booking_requests").where("caregiverId", "==", caregiverId).limit(100).get(),
    db.collection("shifts").where("caregiverId", "==", caregiverId).where("status", "in", ["scheduled", "in-progress", "completed"]).get(),
  ]);
  const accepted = bookingsSnap.docs.some((d) => { const b = d.data(); return b.caregiverId === caregiverId && b.clientId === clientId && b.status === "accepted"; });
  if (accepted) return true;
  return shiftsSnap.docs.some((d) => { const s = d.data(); return s.caregiverId === caregiverId && s.clientId === clientId && ["scheduled", "in-progress", "completed"].includes(String(s.status)); });
}

// R11 (memory-grounding U4b): memory MUTATION tools must never trust a
// model-supplied userId. The dispatcher's caller (qaAgent) injects `phone`
// authoritatively after the model input spread, and agent_sessions/{phone}
// carries the verified account identity for that session — so the check is:
// input.userId must equal the session doc's userId. Fail closed: no phone, no
// session, no session userId, or a read error all refuse the mutation.
async function verifyMemoryToolIdentity(input: Record<string, unknown>) {
  const userId = stringInput(input, "userId");
  const phone  = stringInput(input, "phone");
  if (!userId) return toolError("INVALID_INPUT", "userId is required");
  if (!phone) {
    return toolError("PERMISSION_DENIED", "Memory changes require a verified session and cannot run without one.");
  }
  try {
    const session = await db.collection("agent_sessions").doc(phone).get();
    const sessionUserId = session.exists ? (session.data()?.userId as string | undefined) : undefined;
    if (!sessionUserId || sessionUserId !== userId) {
      return toolError("PERMISSION_DENIED", "Not authorized to change this user's memory.");
    }
  } catch {
    return toolError("UNAVAILABLE", "Could not verify the session identity — memory change refused.");
  }
  return null;
}

// MCP file mutations stage a pending fact-change operation before touching
// Storage. The worker owns cross-store cleanup and completion; a stage or audit
// failure leaves Storage untouched and the already-created operation retryable.
async function stageMcpMemoryFileChange(params: {
  kind: "correction" | "forget";
  userId: string;
  phone?: string;
  fileSlug: string;
  source: string;
  /** Retired text for tombstone stamping (edit path). NEVER persisted raw. */
  retiredText: string;
}): Promise<void> {
  const { stageMcpMemoryFileChange: stage } = await import("../memory/learnedFacts");
  const staged = await stage({
    kind: params.kind,
    userId: params.userId,
    phone: params.phone,
    fileSlug: params.fileSlug,
    retiredText: params.retiredText,
  });
  if (!staged.ok) throw new Error(`mcp_memory_change_stage_${staged.reason}`);

  // This is deliberately awaited. A missing audit write must not be hidden by
  // a successful Storage mutation; the staged operation remains pending for
  // worker reconciliation and the caller gets a retryable tool failure.
  await logAudit({
    eventType: params.kind === "forget" ? "memory_fact_forgotten" : "memory_fact_corrected",
    userId: params.userId,
    data: { source: params.source, file: params.fileSlug },
  });
}

function shouldTrackMcpTool(name: string): boolean {
  if (/^(get|list|search|read)_/.test(name)) return false;
  if (name === "find_nearby_caregivers") return false;
  if (name === "resume_execution_agent") return false;
  return true;
}

function stringInput(input: Record<string, unknown>, key: string): string | undefined {
  const value = input[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function targetDocIdFromToolInput(input: Record<string, unknown>): string | undefined {
  return stringInput(input, "appointmentId") ??
    stringInput(input, "bookingRequestId") ??
    stringInput(input, "shiftId") ??
    stringInput(input, "seniorId") ??
    stringInput(input, "caregiverId") ??
    stringInput(input, "clientId") ??
    stringInput(input, "referralId") ??
    stringInput(input, "invoiceId") ??
    stringInput(input, "ticketId");
}

function toolFailureReason(result: unknown): string | undefined {
  if (!result || typeof result !== "object") return undefined;
  const data = result as Record<string, unknown>;
  // Some tools signal failure with a bare `{ error: true, message }` (e.g.
  // perform_web_action's catch) rather than _toolError/success:false — treat
  // that as a failure too, or it gets mis-recorded as "executed".
  if (data._toolError !== true && data.success !== false && data.error !== true) return undefined;
  const code = typeof data.code === "string" ? data.code : "TOOL_FAILED";
  // Sanitize the tool's message before it's persisted to the ledger/ops alerts
  // (same redaction applied to thrown exceptions on the catch path).
  const message = sanitizeErrorReason(typeof data.message === "string" ? data.message : "Tool returned failure");
  return `${code}: ${message}`.slice(0, 200);
}

// Raw exception messages can carry PII or secrets (a failed credential/login
// web action, a Stripe error echoing a customer email, a provider token in a
// URL). These reasons are persisted to the ledger / admin alerts AND fed back
// into Evia's operational context, so redact common sensitive patterns first.
function sanitizeErrorReason(reason: string): string {
  return reason
    .replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, "[email]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+/gi, "Bearer [token]")
    .replace(/\b(?:sk|pk|rk|whsec|xox[abprs]|gh[pousr]|AKIA)[-_]?[A-Za-z0-9][A-Za-z0-9_-]{7,}/g, "[secret]")
    .replace(/\b(password|passwd|pwd|token|secret|api[_-]?key)\b(\s*[:=]\s*)\S+/gi, "$1$2[redacted]")
    .replace(/\b[A-Za-z0-9_-]{40,}\b/g, "[token]")
    .replace(/(?:\+?\d[\s().-]?){10,}/g, "[phone]")
    .slice(0, 200);
}

function shouldAlertForToolFailure(reason: string | undefined): boolean {
  if (!reason) return false;
  // Case-insensitive so casing variations in tool messages (e.g. "Payment
  // provider unavailable") still match the alert-worthy keywords.
  const r = reason.toLowerCase();
  return r.startsWith("unavailable") ||
    r.startsWith("conflict") ||
    r.includes("temporarily unavailable") ||
    r.includes("linq_send_failed") ||
    r.includes("payment") ||
    r.includes("healthcare");
}

async function recordMcpToolStatus(params: {
  name: string;
  input: Record<string, unknown>;
  status: "proposed" | "executed" | "failed";
  errorReason?: string;
}): Promise<void> {
  const { name, input, status, errorReason } = params;
  const phone = stringInput(input, "phone");
  const userId = stringInput(input, "userId") ?? stringInput(input, "clientId") ?? stringInput(input, "caregiverId");
  const role = stringInput(input, "userType") ?? stringInput(input, "role");
  await logAgentAction({
    actionType: "mcp_tool",
    status,
    userId,
    phone,
    role,
    sourceMessageId: stringInput(input, "sourceMessageId"),
    toolName: name,
    targetDocId: targetDocIdFromToolInput(input),
    ...(errorReason ? { errorReason } : {}),
    metadata: {
      trackedBy: "mcp_dispatcher",
    },
  });
}

// ── Tool executor ─────────────────────────────────────────────────────────────

// U11: shadow/dry-run isolation. When the shadow harness (U6) runs runQaAgent
// in parallel with a live handler, its tool calls must have ZERO side effects.
// This is the structural guarantee (KTD-9): only explicitly read-only tools run
// for real under shadowMode; EVERYTHING ELSE is synthesized (fail-closed), so a
// mutating tool — or the pending-action gate it would hit — can never execute.
// Conservative allowlist: a tool omitted here is treated as mutating (safe); a
// mutating tool must never be added here.
const READ_ONLY_TOOLS = new Set<string>([
  "get_senior_profile", "list_household_seniors", "get_pending_tasks",
  "get_care_team", "cara_knows",
  "get_upcoming_appointments", "get_current_visit", "get_caregiver_info",
  "get_pending_booking_requests",
  "get_pending_schedule_amendments", "get_past_visits", "get_calendar", "get_resendable_booking_requests",
  // find_nearby_caregivers is NOT here (2026-09-14): it took over the removed
  // find_replacement_caregivers' job of texting the family each caregiver's
  // profile card and writing pendingMatches, so it sends real SMS and must be
  // synthesized under shadow — the same double-send-audit lesson (2026-07-06)
  // that got the old tool off this list.
  "get_active_bookings",
  "get_membership_page", "contact_support",
  "get_pending_timesheets",
  "get_care_journal_client", "get_care_plan",
  "get_recent_messages",
  "read_memory_file", "search_memory",
  "list_client_jobs", "list_job_applicants", "browse_job_board", "get_job_details",
  "get_my_applications", "get_background_check_status",
  "get_payout_status", "get_signup_completeness",
  // CRUD/parity gap closures (agent-native audit 2026-07) — pure reads only
  "list_interviews", "list_blocked_users",
]);

export function isReadOnlyTool(name: string): boolean {
  return READ_ONLY_TOOLS.has(name);
}

// Shared by schedule_interview and respond_to_job_application's "accept"
// branch — the website has no direct "accept this applicant" action at all;
// requesting an interview IS how a client shows interest in an applicant.
// Creates the video_interviews doc at status:"requested" (the website's own
// not-yet-agreed status — nothing, link or reminder, goes out until the
// caregiver confirms via respond_to_interview_request, same as a website-
// created request) and links it to the application WITHOUT touching the
// application's own status field: the website only ever sets job_applications
// status to 'pending'/'accepted'/'rejected' (accepted only at actual
// hire/booking time, in PostsPage.tsx's handleSendBooking) — a job_applications
// doc that leaves 'pending' any earlier than that would vanish from the
// client's own Applicants panel, which filters on status=='pending'.
// Delegates to the SAME shared implementation the website's own
// ScheduleInterviewModal → createVideoInterviewRequest callable uses
// (agents/videoInterviewRequest.ts) — same caregiver-eligibility check
// (publicCaregiverProfiles), same job-ownership check, same 5/day rate
// limit. Evia used to have its own independent write here with none of
// those checks (2026-09-06 parity fix).
// Shared by reschedule_interview / accept_interview_reschedule. Interviews
// live in video_interviews only — the site's collection. (The retired
// Evia-SMS `interviews` twin collection and its linkedInterviewId mirror were
// removed 2026-09-17; nothing writes it any more.)
// A bare "accept" / "yes confirm" after a notice: no id (or a guessed id that
// doesn't exist) → the interview that notice was about (notificationTriggers
// stamps lastNoticedInterviewId on the session). 2026-09-27 live fix.
async function interviewIdOrNoticed(interviewId: unknown, phone: unknown): Promise<string | null> {
  if (typeof interviewId === "string" && interviewId.trim()) {
    const snap = await db.collection("video_interviews").doc(interviewId.trim()).get();
    if (snap.exists) return interviewId.trim();
  }
  if (typeof phone !== "string" || !phone) return typeof interviewId === "string" && interviewId.trim() ? interviewId.trim() : null;
  const sess = await db.collection("agent_sessions").doc(phone).get().catch(() => null);
  const noticed = sess?.data()?.lastNoticedInterviewId;
  return typeof noticed === "string" && noticed ? noticed : (typeof interviewId === "string" && interviewId.trim() ? interviewId.trim() : null);
}

async function resolveInterview(interviewId: string): Promise<{
  primary: FirebaseFirestore.DocumentSnapshot;
  iv:      FirebaseFirestore.DocumentData;
} | null> {
  const primary = await db.collection("video_interviews").doc(interviewId).get();
  if (!primary.exists) return null;
  return { primary, iv: primary.data()! };
}

// Shared error mapping for a VideoInterviewRequestError thrown either by the
// standalone resolve-only step (propose path) or by requestVideoInterview's
// full commit (confirmed path) — same shape either way.
function mapVideoInterviewRequestError(
  err: unknown,
  ctx: { clientId: string; caregiverId: string; scheduledTime: string; jobId?: string; applicationId?: string },
): Record<string, unknown> {
  if (err instanceof VideoInterviewRequestError) {
    // 2026-09-09: only a toolErrors COUNT was ever visible in turn metrics —
    // the actual reason had to be reconstructed from screenshots + guesswork
    // live-debugging a real failure. Log the real code/message server-side
    // so the next one is diagnosable directly from Cloud Functions logs.
    console.error("schedule_interview: caregiver resolution failed", {
      code: err.code, message: err.message, ...ctx,
    });
    // 2026-09-09: a name-fallback lookup matching MORE than one caregiver
    // this family was shown used to collapse into the same flat "not
    // available" error as a genuine no-match — leaving the agent nothing
    // to ask the family other than a dead end. Surface the tied candidates
    // (id + rate, the same shape the agent already shows families for
    // matches) so it can ask which one, then retry with the real id.
    if (err.code === "ambiguous") {
      return {
        success: false,
        ambiguous: true,
        candidates: err.candidates ?? [],
        message: err.message,
        note: "Do not guess which one they mean. Ask the family to distinguish between these care providers (e.g. by their rate, or how you discussed each of them), then call this tool again with the correct caregiverId — always their real id from the candidates list, never their name.",
      };
    }
    const codeMap: Record<string, ToolErrorCode> = {
      "invalid-argument":     "INVALID_INPUT",
      "failed-precondition":  "NOT_FOUND",
      "permission-denied":    "PERMISSION_DENIED",
      "resource-exhausted":   "RATE_LIMITED",
    };
    return toolError(codeMap[err.code] ?? "INVALID_INPUT", err.message);
  }
  throw err;
}

async function createVideoInterviewRequestForTool(params: {
  clientId: string; caregiverId: string; applicationId?: string;
  preferredDate: string; preferredTime: string; interviewType?: string;
  jobId?: string; notes?: string;
  /** Resolves any open "interview" commitment (interviewPromiseNet.ts) the
   *  instant a real schedule_interview call actually succeeds. */
  phone?: string;
  /** Set by the MCP gate's confirmed re-dispatch — already validated against
   *  the stored pending action (tool name, phone, AND this exact input) by
   *  handleToolCall before execution ever reaches here. */
  confirmedActionId?: string;
  /** True for callers where the caregiverId is already deterministically
   *  known — not the model picking a name off a rendered list — so the
   *  confirm-the-real-name checkpoint below has nothing to protect against.
   *  respond_to_job_application sets this: its caregiverId comes straight
   *  from the specific job_applications doc being processed, never a name
   *  the model has to correctly match. Only schedule_interview (the model
   *  picks a caregiverId itself, from a list it saw earlier) needs the gate. */
  skipConfirmationGate?: boolean;
}): Promise<Record<string, unknown>> {
  const { clientId, caregiverId, applicationId, preferredDate, preferredTime, interviewType, jobId, notes, phone, confirmedActionId, skipConfirmationGate } = params;
  const { parseScheduledTimeMs } = await import("../utils/scheduledTime");
  const startMs = parseScheduledTimeMs(`${preferredDate}T${preferredTime}:00`);
  if (Number.isNaN(startMs)) return toolError("INVALID_INPUT", "preferredDate/preferredTime could not be parsed");
  const scheduledTime = new Date(startMs).toISOString();

  // 2026-09-12 live incident: the family asked to interview "Basra Yousuf" —
  // named from a list Evia had just shown them, each entry correctly paired
  // with its real caregiverId in Evia's own context — but the model's
  // schedule_interview call carried a DIFFERENT caregiver's id anyway. The
  // data was right; the model's own tool-argument selection was not.
  // Deliberately NOT routed through the generic ALWAYS_CONFIRM gate (which
  // intercepts before ANY tool-specific validation runs, masking
  // IDENTITY_REQUIRED/MEMBERSHIP_REQUIRED/INVALID_INPUT/ambiguous/NOT_FOUND
  // behind a flat PERMISSION_DENIED) — instead, resolve the caregiver FIRST
  // (identical validation to before, same errors, unchanged), and only once
  // that succeeds, show the family the REAL resolved name and require an
  // explicit confirmation before the interview actually gets created.
  if (!skipConfirmationGate && !confirmedActionId) {
    let resolved;
    try {
      resolved = await resolveCaregiverForInterview(caregiverId, phone);
    } catch (err) {
      return mapVideoInterviewRequestError(err, { clientId, caregiverId, scheduledTime, jobId, applicationId });
    }
    if (!phone) {
      // Mirrors the generic gate's own "no phone, can't confirm" refusal.
      return toolError("PERMISSION_DENIED", "This action requires explicit confirmation and cannot be executed without an SMS session.");
    }
    const action = await proposePendingAction({
      phone,
      userId: clientId,
      toolName: "schedule_interview",
      toolInput: {
        clientId, caregiverId: resolved.resolvedCaregiverId, applicationId, jobId, notes, phone,
        preferredDate, preferredTime, interviewType,
      },
    });
    return buildPendingActionStub(action);
  }

  try {
    const interview = await requestVideoInterview({
      clientId, caregiverId, scheduledTime, applicationId, interviewType, jobId, notes,
      source: "mcp:schedule_interview", phone,
    });
    if (phone) {
      const { resolveCommitment } = await import("../agents/commitmentTracker");
      await resolveCommitment(phone, "interview", "scheduled").catch(() => {});
    }
    return {
      success: true,
      interviewId: interview.id,
      caregiverId: interview.caregiverId,
      caregiverName: interview.caregiverName,
      scheduledTime: interview.scheduledTime,
      interviewType: interview.interviewType,
      note: "The interview request has been sent to the care provider — I'll share the video link with both of you the moment they confirm. Do not tell the family a link exists yet.",
    };
  } catch (err) {
    return mapVideoInterviewRequestError(err, { clientId, caregiverId, scheduledTime, jobId, applicationId });
  }
}

export async function handleToolCall(
  name: string,
  input: Record<string, unknown>,
  shadowMode = false,
): Promise<unknown> {
  // Common model slips in the arguments (a one-item list for an object, "3" for 3, …) are repaired from the tool's own
  // declared schema first, so a handler never answers with a validation error for a shape mistake (2026-11-15).
  input = coerceToolInput(input, (MCP_TOOLS.find((t) => t.name === name)?.input_schema ?? undefined) as Parameters<typeof coerceToolInput>[1]);
  // U11: under shadow, never execute a non-read-only tool — return a synthetic
  // "would-have-run" result the harness records as the shadow end-state.
  if (shadowMode && !READ_ONLY_TOOLS.has(name)) {
    return { _shadow: true, simulated: name, wouldRun: true, input };
  }
  // Runtime-enforced confirmation gate. High-risk tool calls (cancel_job_post,
  // delete_account, etc.) are intercepted on the
  // first call and turned into a pending-action stub for Claude to read.
  // The re-run from approvalHandler sets _confirmedActionId to bypass the gate.
  // See pendingActions.ts for the full design.
  const confirmedActionId = input._confirmedActionId as string | undefined;
  if (confirmedActionId) {
    delete input._confirmedActionId;
    // Validate the confirmation against the pending doc so the gate's safety
    // lives HERE, not in caller discipline: a forged, expired, already-resolved,
    // wrong-phone, or wrong-tool id is refused instead of blindly bypassing.
    // The legit re-run (approvalHandler) dispatches after claimPendingAction (a real user YES), so
    // the doc is "executing" at this point — an "awaiting" one has had no confirmation and is refused.
    const pending = await getPendingActionById(confirmedActionId);
    // Pass the current input so a valid confirmation id can't be reused to commit
    // a DIFFERENT action than the one that was proposed/approved.
    const valid = isConfirmedActionValid(pending, name, input.phone as string | undefined, Date.now(), input);
    if (!valid) {
      console.warn("MCP gate: rejected invalid _confirmedActionId", {
        name, confirmedActionId, status: pending?.status,
      });
      return toolError("PERMISSION_DENIED", "This confirmation is no longer valid. Please try the action again.");
    }
  } else if (isHighRisk(name, input)) {
    const phone = input.phone as string | undefined;
    if (!phone) {
      // No phone means we can't enforce confirmation through the SMS round-trip
      // (e.g. a future web-callable code path). Refuse rather than execute,
      // since the safety guarantee is the whole point of the gate.
      console.warn("MCP gate: high-risk tool called without phone — refusing", { name });
      return toolError("PERMISSION_DENIED", "This action requires explicit confirmation and cannot be executed without an SMS session.");
    }
    let action;
    try {
      action = await proposePendingAction({
        phone,
        userId:    input.userId as string | undefined,
        toolName:  name,
        toolInput: input,
      });
    } catch (err) {
      // Fail closed: a healthcare action with no resolvable account holder is
      // refused, never executed (H-U4). Never fall back to the triggering phone.
      console.warn("MCP gate: proposePendingAction failed (fail-closed)", { name, err: sanitizeErrorReason(err instanceof Error ? err.message : String(err)) });
      return toolError("PERMISSION_DENIED",
        "I couldn't verify the primary account holder for this action, so I can't proceed. " +
        "Please have the account holder text me directly.");
    }
    console.info("MCP gate: proposed pending action", {
      phone,
      actionId: action.id,
      toolName: name,
      preview:  action.preview,
    });
    return buildPendingActionStub(action);
  }

  // U6: confirmed money-moving tools execute at most once per confirmation. A
  // replay returns the cached result instead of re-firing the charge/payout.
  // (The full ToolHandler/runTool descriptor migration of every tool is the
  // deferred long tail; the production money-safety guarantee lands here.)
  if (confirmedActionId && IDEMPOTENT_CONFIRMED_TOOLS.has(name)) {
    const idemKey = toolExecutionKey(confirmedActionId, name, input);
    const claim = await claimToolExecution(idemKey);
    if (claim.cached) return claim.result;
    try {
      const r = await executeToolCall(name, input, confirmedActionId);
      const isErr = !!(r && typeof r === "object" && (r as { _toolError?: boolean })._toolError);
      await settleToolExecution(idemKey, isErr ? { ok: false } : { ok: true, result: r });
      return r;
    } catch (e) {
      await settleToolExecution(idemKey, { ok: false });
      throw e;
    }
  }
  return executeToolCall(name, input, confirmedActionId);
}

// The tool-execution body (the ~3,000-line switch), split from the confirmation
// gate so the gate + idempotency wrap live in handleToolCall and this stays a
// pure executor. `confirmedActionId` is threaded only to suppress the duplicate
// "proposed" audit entry on a confirmed re-run.
async function executeToolCall(
  name: string,
  input: Record<string, unknown>,
  confirmedActionId?: string,
): Promise<unknown> {
  const nowIso = new Date().toISOString();
  const trackTool = shouldTrackMcpTool(name) && !confirmedActionId;
  if (trackTool) {
    // Await so the "proposed" audit entry is durably persisted BEFORE the tool's
    // (consequential, possibly non-idempotent) side effect runs — otherwise a
    // crash/early-return after execution could leave an executed action with no
    // preceding audit record. The .catch keeps a write failure non-blocking.
    await recordMcpToolStatus({ name, input, status: "proposed" }).catch((err) => {
      console.warn("MCP ledger proposed write failed", { name, err: sanitizeErrorReason(err instanceof Error ? err.message : String(err)) });
    });
  }

  try {
    const result = await (async (): Promise<unknown> => {
    switch (name) {
      case "get_senior_profile": {
        if (!input.seniorId) return toolError("INVALID_INPUT", "seniorId is required");
        if (isCaregiverCaller(input)) {
          // A caregiver (2026-10-11): the owner check used to compare the
          // senior's owning client against the caregiver's own uid — denied
          // every time, or, when the model passed a clientId, trusted it. The
          // site shows a caregiver the care recipient of a family she has an
          // accepted booking or a visit with (the Bookings page's cards) — so
          // that relationship, against the caregiver's authoritative id, is the
          // rule here; everyone else is denied.
          const spData = (await db.collection("senior_profiles").doc(input.seniorId as string).get()).data();
          const ownerId = (spData?.userId ?? spData?.clientId ?? input.seniorId) as string; // legacy profiles are keyed by the client's uid
          if (!(await caregiverWorksWithClient(input.caregiverId as string, ownerId))) {
            return toolError("PERMISSION_DENIED", "Not authorized to access this senior's data");
          }
        } else {
          const denied = await assertSeniorAccess(input.seniorId as string, input.clientId ?? input.userId);
          if (denied) return denied;
        }
        logHealthDataAccessed(input.seniorId as string, input.seniorId as string, "mcp:get_senior_profile").catch(() => {});
        // Canonical-first via the shared repository (U6/R17): senior_profiles —
        // the collection assertSeniorAccess authorized against — wins, so a
        // migrated household senior (random-id profile doc with no matching
        // `seniors` doc) doesn't return a false NOT_FOUND; the legacy `seniors`
        // collection is consulted only when no profile doc exists.
        const { profile } = await getSeniorProfileWithSource(input.seniorId as string, db);
        if (!profile) return toolError("NOT_FOUND", "Senior profile not found");
        return { success: true, results: profile, hasMore: false };
      }

      case "list_household_seniors": {
        const clientId = input.clientId as string;
        if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
        logAudit({ eventType: "health_data_accessed", userId: clientId, data: { source: "mcp:list_household_seniors" } }).catch(() => {});
        // The Care Plan page's recipient tabs (job_postings roster + orphaned plans).
        const page = await readCarePlanPage(clientId);
        return {
          success: true,
          relationships: page.options.relationships,
          results: page.recipients.map((r) => ({ key: r.key, name: r.name, firstName: r.firstName, lastName: r.lastName, relationship: r.relationship, kind: CARE_KIND_LABEL[r.kind], stage: r.stageLabel, isPrimary: r.isPrimary })),
          hasMore: false,
        };
      }

      case "get_current_visit": {
        // A care provider (caregiverId, and userId absent or equal) sees only HER visits — optionally narrowed to one family;
        // otherwise the caller is the family asking about their own.
        const asCaregiver = isCaregiverCaller(input) ? (input.caregiverId as string) : null;
        const ownerId = asCaregiver ?? (input.clientId as string | undefined);
        if (!ownerId) return toolError("INVALID_INPUT", "clientId (family) or caregiverId (care provider) is required");
        const ownerField = asCaregiver ? "caregiverId" : "clientId";
        const { buildCurrentVisitFacts } = await import("../agents/currentVisit");
        // In progress: no date filter — an overnight visit started yesterday is still the one happening now.
        const liveSnap = await db.collection("shifts").where(ownerField, "==", ownerId).where("status", "==", "in-progress").limit(3).get();
        const today = businessTodayStr();
        const nextSnap = await db.collection("shifts").where(ownerField, "==", ownerId).where("status", "==", "scheduled")
          .where("date", ">=", today).orderBy("date", "asc").limit(3).get();
        const next = nextSnap.docs
          .map((d) => ({ id: d.id, data: d.data() as Record<string, unknown> }))
          .sort((a, b) => `${a.data.date}${a.data.startTime ?? ""}`.localeCompare(`${b.data.date}${b.data.startTime ?? ""}`))[0] ?? null;
        const onlyFamily = asCaregiver && typeof input.clientId === "string" ? input.clientId : null;
        const facts = buildCurrentVisitFacts(
          liveSnap.docs.filter((d) => !onlyFamily || d.data().clientId === onlyFamily).map((d) => ({ id: d.id, data: d.data() as Record<string, unknown> })),
          next && (!onlyFamily || next.data.clientId === onlyFamily) ? next : null,
          asCaregiver ? "caregiver" : "family",
        );
        return {
          success: true, ...facts,
          instruction: "Answer from `sentence`. It is complete and correct: do not add a time, a count, a name or an offer that is not in it.",
        };
      }

      case "get_upcoming_appointments": {
        if (!input.clientId) return toolError("INVALID_INPUT", "clientId is required");
        logAudit({ eventType: "health_data_accessed", userId: input.clientId as string, data: { source: "mcp:get_upcoming_appointments" } }).catch(() => {});
        // Business-timezone today — UTC drops tonight's visit during PT evenings
        const today = businessTodayStr();
        // The site's My Bookings > UPCOMING SHIFTS reads `shifts` only. The
        // legacy Evia-only `appointments` collection used to be merged in here
        // (2026-08-30) — live-caught 2026-09-17: Evia told a family "Thursday
        // 9/24 has two visits" that existed nowhere on the site, because old
        // `appointments` docs (written by the retired recurring_schedules
        // extender) were still being read. Evia reads what the site reads.
        // 'needs_replacement' included (2026-09-14): the site's list shows a
        // cancelled-by-caregiver visit alongside the scheduled ones (with its
        // Find Replacement / Skip buttons), and the agent needs its shiftId.
        // A caregiver's turn (2026-10-11): the site lets a caregiver read only
        // the visits that are HERS (firestore.rules shifts: caregiverId == uid;
        // her Bookings page's own query, loadCaregiverActiveShifts' shape) — so
        // with a family's clientId she gets that family's upcoming visits with
        // her, never the family's whole schedule (this used to return any
        // family's visits to any caregiver who named a clientId). A
        // needs_replacement visit is one she cancelled — not hers any more.
        const callerCaregiverId = isCaregiverCaller(input) ? (input.caregiverId as string) : null;
        const shiftDocs = callerCaregiverId
          ? (await db.collection("shifts")
              .where("caregiverId", "==", callerCaregiverId)
              .where("status", "in", ["scheduled", "in-progress"])
              .get()).docs.filter((d) => d.data().clientId === input.clientId && String(d.data().date ?? "") >= today && d.data().caregiverId === callerCaregiverId && ["scheduled", "in-progress"].includes(String(d.data().status)))
          : (await db.collection("shifts")
              .where("clientId", "==", input.clientId)
              .where("status", "in", ["scheduled", "in-progress", "needs_replacement"])
              .where("date", ">=", today)
              .orderBy("date", "asc")
              .limit(6)
              .get()).docs;
        // id is returned so the agent can pass a real shiftId to manage_booking /
        // get_callout_backups — data() alone left it with nothing to act on.
        const merged = shiftDocs
          // displayStatus = the page's pill (Overdue for a scheduled visit whose time passed).
          .map((d): Record<string, unknown> => ({ id: d.id, ...d.data(), displayStatus: shiftDisplayStatus(d.data()), dayOfWeek: weekdayForDate(String(d.data().date ?? "")) }))
          .sort((a, b) => `${a.date}${a.startTime ?? ""}`.localeCompare(`${b.date}${b.startTime ?? ""}`));
        const docs = merged.slice(0, 5);
        return { success: true, results: docs, hasMore: merged.length > 5 };
      }

      case "find_nearby_caregivers": {
        const { clientId, phone } = input as Record<string, unknown>;
        if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
        const arr = (v: unknown) => Array.isArray(v) ? (v as unknown[]).map(String).filter(Boolean) : undefined;
        const num = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : undefined;
        const filters = {
          query:              typeof input.query === "string" ? input.query : undefined,
          maxDistanceMiles:   num(input.maxDistanceMiles),
          maxHourlyRate:      num(input.maxHourlyRate),
          minRating:          num(input.minRating),
          minExperienceYears: num(input.minExperienceYears),
          transportationOnly: input.transportationOnly === true,
          specialties:        arr(input.specialties),
          careType:           (input.careType === "senior" || input.careType === "child" ? input.careType : undefined) as "senior" | "child" | undefined,
          languages:          arr(input.languages),
          sortBy:             (["rating", "price-low", "price-high"].includes(String(input.sortBy)) ? String(input.sortBy) : undefined) as "rating" | "price-low" | "price-high" | undefined,
          favoritesOnly:      input.favoritesOnly === true,
        };
        const sessionSnap = phone ? await db.collection("agent_sessions").doc(phone as string).get().catch(() => null) : null;
        const chatId = sessionSnap?.data()?.chatId as string | undefined;
        if (phone && chatId) {
          const shown = await presentCaregiverSearch({
            phone: phone as string, chatId, clientId: clientId as string, filters,
            offset: num(input.offset), limit: num(input.limit), source: "mcp:find_nearby_caregivers",
          });
          if (shown.status === "no_client") return toolError("NOT_FOUND", "No client account on this conversation");
          if (shown.status === "empty") {
            return {
              success: true, total: 0, sent: true,
              instruction: "This tool already texted the family the page's empty-state message (" +
                (shown.hasFilters ? "no care providers match their filters — it suggested widening distance/rate or dropping a specialty" : "no care providers available yet — it offered to post a care request") +
                "). Do NOT repeat it; your entire reply is at most one short line, or nothing.",
            };
          }
          return {
            success: true, total: shown.total, shownCount: shown.shown.length, offset: shown.offset, hasMore: shown.hasMore,
            shown: shown.shown.map((c) => ({ id: c.id, name: c.name, hourlyRate: c.hourlyRate, state: c.state })),
            instruction:
              "This tool already texted the family the '<N> care providers found' line and each care provider's card (name, rate, rating, experience, location, specialties, button state, tappable profile link) — do NOT repeat any of it. " +
              "Your entire reply is ONE short closing line asking which care provider they'd like to meet (reply with a name or number); a pick goes to start_interview_flow with that caregiverId (or, for someone showing Re-book, start_booking_flow). " +
              (shown.hasMore ? "If they ask for more, call this again with the SAME filters and offset = " + (shown.offset + shown.shown.length) + "." : "That was everyone matching — if they ask for more, offer to widen the filters."),
          };
        }
        // No live chat (e.g. web chat) — return the page's data for the agent to describe.
        const result = await searchCaregivers(clientId as string, filters);
        return {
          success: true, total: result.total, hasLocation: result.hasLocation, filters: result.filters,
          caregivers: result.caregivers.slice(num(input.offset) ?? 0, (num(input.offset) ?? 0) + Math.min(Math.max(Math.trunc(num(input.limit) ?? 4), 1), 10)),
        };
      }

      case "get_caregiver_info": {
        // The caregiver profile page as data (agents/caregiverProfilePage.ts):
        // the same users/{id} + publicCaregiverProfiles/{id} merge the page
        // reads, its reviews query, and its six relationship queries for the
        // buttons. Before 2026-09-19 this read the raw `caregivers` doc, which
        // the site never shows a family.
        if (!input.caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
        logAudit({ eventType: "health_data_accessed", userId: input.caregiverId as string, data: { source: "mcp:get_caregiver_info" } }).catch(() => {});
        const { readCaregiverProfilePage } = await import("../agents/caregiverProfilePage");
        const reviewLimit = Math.min((input.reviewLimit as number) ?? 5, 20);
        const page = await readCaregiverProfilePage(String(input.caregiverId), typeof input.clientId === "string" && input.clientId ? input.clientId : null, reviewLimit);
        if (!page) return toolError("NOT_FOUND", "Care Provider not found");
        return {
          success: true,
          results: {
            ...page,
            // Kept for callers/tests that read the pre-page shape.
            averageRating: page.rating,
            totalReviews:  page.reviewCount,
            recentReviews: page.reviews,
          },
          instruction: page.published
            ? "This is the profile page as the family sees it. Answer only what they asked, from these fields; money = the page's figures (rate and billed). Offer the page's buttons for this family (actions), nothing else."
            : "This care provider is not listed on the site yet (no published profile) — only their account record exists. Do not quote a rate, skills, or availability as facts; say the profile isn't published yet.",
        };
      }

      case "contact_support": {
        const { userId, message } = input as Record<string, unknown>;
        if (!userId || typeof message !== "string" || !message.trim()) return toolError("INVALID_INPUT", "userId and message are required");
        const { relayToTeam } = await import("../utils/supportRoom");
        const { roomId } = await relayToTeam({ userId: String(userId), text: message.trim().slice(0, 2000) });
        logAudit({ eventType: "support_message_relayed", userId: String(userId), data: { source: "mcp:contact_support", roomId } }).catch(() => {});
        // 2026-10-22: they asked for a person — the team holds the thread from here (admin "Needs a human" list).
        import("../agents/humanMode").then((m) => m.setHumanMode({ uid: String(userId), on: true, reason: "asked_for_human", by: "evia" }))
          .catch((err) => console.warn("contact_support setHumanMode failed (non-fatal)", err instanceof Error ? err.message : err));
        return { success: true, roomId, instruction: "Tell them in one line that our team has their message and will reply here by text. Do not promise a time, and do not keep answering the thing they asked the team about." };
      }

      case "get_notifications": {
        // The bell as data (agents/notificationsPage.ts): the hook's query and
        // filter, its three writes, and the same destination per type as the
        // site (utils/notificationRoutes.ts). 2026-09-19.
        if (!input.userId) return toolError("INVALID_INPUT", "userId is required");
        const { readNotificationsPage, markNotificationsRead, deleteNotification } = await import("../agents/notificationsPage");
        const nfUid = String(input.userId);
        const nfAction = typeof input.action === "string" ? input.action : "list";
        if (nfAction === "mark_all_read" || nfAction === "mark_read") {
          if (nfAction === "mark_read" && !input.notificationId) return toolError("INVALID_INPUT", "notificationId is required for mark_read");
          const marked = await markNotificationsRead(nfUid, nfAction === "mark_read" ? String(input.notificationId) : undefined);
          return { success: true, marked, instruction: marked ? `Marked ${marked} as read — confirm in a few words.` : "Nothing was unread — say so." };
        }
        if (nfAction === "delete") {
          if (!input.notificationId) return toolError("INVALID_INPUT", "notificationId is required for delete");
          await deleteNotification(nfUid, String(input.notificationId));
          return { success: true, instruction: "Removed from their bell — confirm in a few words." };
        }
        // Whose bell: the role the agent passes, else the user's recorded role —
        // a caregiver's items open caregiver pages (2026-09-30; this was hard-coded "client").
        const nfRole: "client" | "caregiver" = input.role === "caregiver" || input.role === "client"
          ? input.role
          : ((await db.collection("users").doc(nfUid).get().catch(() => null))?.data()?.userType === "caregiver" ? "caregiver" : "client");
        const nfPage = await readNotificationsPage(nfUid, nfRole, { show: typeof input.show === "number" ? input.show : 5 });
        logAudit({ eventType: "health_data_accessed", userId: nfUid, data: { source: "mcp:get_notifications", total: nfPage.total, unread: nfPage.unreadCount } }).catch(() => {});
        return { success: true, results: nfPage, instruction: "This is the bell exactly as the site shows it. Answer from items; when you mention one, name the page it opens (page.label). Never invent a notification." };
      }

      case "get_account_settings": {
        // Account Settings as data (agents/accountSettingsPage.ts): Auth user +
        // users doc + the Membership page's record, the page's own fallbacks.
        if (!input.userId) return toolError("INVALID_INPUT", "userId is required");
        logAudit({ eventType: "health_data_accessed", userId: input.userId as string, data: { source: "mcp:get_account_settings" } }).catch(() => {});
        const { readAccountSettingsPage } = await import("../agents/accountSettingsPage");
        const acct = await readAccountSettingsPage(String(input.userId));
        if (!acct) return toolError("NOT_FOUND", "Account not found");
        return { success: true, results: acct, instruction: "This is the Account Settings page as the family sees it. Answer from these rows; to change one, use the tool named in actions[] for that row and nothing else. Never quote a value that is not here." };
      }

      case "get_membership_page": {
        // The Membership page as data (agents/membershipPage.ts) — same record the
        // page reads (customers/{uid}/subscriptions), same card, same buttons.
        if (!input.userId) return toolError("INVALID_INPUT", "userId is required");
        logAudit({ eventType: "health_data_accessed", userId: input.userId as string, data: { source: "mcp:get_membership_page" } }).catch(() => {});
        const { readMembershipPage } = await import("../agents/membershipPage");
        // Families only — the caregiver's Settings › Membership & verification is show_membership.
        const page = await readMembershipPage(input.userId as string);
        return {
          success: true, ...page, page: "Membership", url: `${getAppUrl()}/client/membership`,
          serviceFeeNote: `Plus a ${SERVICE_FEE_PERCENT_LABEL} service fee on each visit (minimum $1), covering payment processing and coordinating the visit. Care Providers keep 100% of their rate.`,
        };
      }
      case "get_caregiver_booking_rate": {
        // U9b: read-only rate lookup extracted from request_booking. No write.
        const rate = await resolveCaregiverRate(String(input.caregiverId ?? ""));
        if (!rate.ok) return toolError(rate.code, rate.message);
        // The profile shows the billed rate next to the caregiver's (2026-09-19 fee): quote both.
        const { SHIFT_PLATFORM_FEE_RATE: feeRate, SHIFT_PLATFORM_FEE_MIN_DOLLARS: feeMin } = await import("../billing/config");
        return {
          success: true, caregiverId: String(input.caregiverId), caregiverName: rate.caregiverName, hourlyRate: rate.hourlyRate,
          serviceFeeRate: feeRate, serviceFeeMinDollars: feeMin,
          billedHourlyRate: Math.round(Number(rate.hourlyRate) * (1 + feeRate) * 100) / 100,
          note: `The care provider keeps $${rate.hourlyRate}/hr; the family is billed $${(Number(rate.hourlyRate) * (1 + feeRate)).toFixed(2)}/hr (rate + ${SERVICE_FEE_PERCENT_LABEL} service fee).`,
        };
      }

      case "start_interview_flow": {
        const { clientId, caregiverId, applicationId, phone, initialText } = input as Record<string, unknown>;
        if (!clientId || !caregiverId) return toolError("INVALID_INPUT", "clientId and caregiverId are required");
        if (!phone) return toolError("INVALID_INPUT", "phone is required (auto-injected from session)");
        const ivSessSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const ivSessionData = ivSessSnap.data();
        const ivChatId = ivSessionData?.chatId as string | undefined;
        if (!ivChatId || !ivSessionData) return toolError("NOT_FOUND", "No active conversation to start the interview flow in");
        const { startInterviewFlow } = await import("../agents/interviewFlow");
        const ivResult = await startInterviewFlow(phone as string, ivChatId, ivSessionData as any, {
          caregiverId: caregiverId as string,
          ...(applicationId ? { applicationId: applicationId as string } : {}),
          ...(typeof initialText === "string" && initialText ? { initialText } : {}),
        });
        if (!ivResult.started) {
          return {
            success: false, reason: ivResult.reason ?? "failed_to_start",
            instruction: "The family has already been told what went wrong (or asked who to interview) — do not repeat or add anything else this turn.",
          };
        }
        return {
          success: true,
          instruction: "This tool already texted the family to start the interview flow, in one message. Send NOTHING else this turn — not even a brief acknowledgment — it can arrive out of order against the flow's own message. The flow now owns the conversation until it finishes.",
        };
      }

      case "start_replacement_flow": {
        const { clientId, shiftId, phone } = input as Record<string, unknown>;
        if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
        if (!shiftId) return toolError("INVALID_INPUT", "shiftId is required");
        if (!phone) return toolError("INVALID_INPUT", "phone is required (auto-injected from session)");
        const sessSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const sessionData = sessSnap.data();
        const chatId = sessionData?.chatId as string | undefined;
        if (!chatId || !sessionData) return toolError("NOT_FOUND", "No active conversation to start the replacement flow in");
        const { startReplacementFlow } = await import("../agents/replacementFlow");
        const result = await startReplacementFlow(phone as string, chatId, sessionData as any, { shiftId: shiftId as string });
        if (!result.started) {
          return {
            success: false, reason: result.reason ?? "failed_to_start",
            instruction: "The family has already been told what went wrong — do not repeat or add anything else this turn.",
          };
        }
        return {
          success: true,
          instruction: "This tool already texted the family the candidates and the one question that starts the flow. Send NOTHING else this turn — not even an acknowledgment. The flow now owns the conversation until it finishes.",
        };
      }

      case "start_cancel_flow": {
        const { clientId, phone, initialText } = input as Record<string, unknown>;
        if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
        if (!phone) return toolError("INVALID_INPUT", "phone is required (auto-injected from session)");
        const sessSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const sessionData = sessSnap.data();
        const chatId = sessionData?.chatId as string | undefined;
        if (!chatId || !sessionData) return toolError("NOT_FOUND", "No active conversation to start the cancel flow in");
        const { startCancelFlow } = await import("../agents/cancelFlow");
        const result = await startCancelFlow(phone as string, chatId, sessionData as any, {
          ...(typeof initialText === "string" && initialText ? { initialText } : {}),
        });
        if (!result.started) {
          return { success: false, reason: result.reason ?? "failed_to_start", instruction: "The family has already been told what was found (or not found) — do not repeat or add anything else this turn." };
        }
        return { success: true, instruction: "This tool already texted the family the next step. Send NOTHING else this turn — not even an acknowledgment. The flow now owns the conversation until it finishes." };
      }

      case "start_correction_flow": {
        const { clientId, phone, appointmentId, initialText } = input as Record<string, unknown>;
        if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
        if (!phone) return toolError("INVALID_INPUT", "phone is required (auto-injected from session)");
        const sessSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const sessionData = sessSnap.data();
        const chatId = sessionData?.chatId as string | undefined;
        if (!chatId || !sessionData) return toolError("NOT_FOUND", "No active conversation to start the correction in");
        const { startCorrectionFlow } = await import("../agents/correctionFlow");
        const result = await startCorrectionFlow(phone as string, chatId, sessionData as any, {
          ...(typeof appointmentId === "string" && appointmentId ? { appointmentId } : {}),
          ...(typeof initialText === "string" && initialText ? { initialText } : {}),
        });
        if (!result.started) {
          return {
            success: false, reason: result.reason ?? "failed_to_start",
            instruction: "The family has already been told what was found (or not found) — do not repeat or add anything else this turn.",
          };
        }
        return { success: true, instruction: "This tool already texted the family the first step of the correction — do not send anything else this turn." };
      }
      case "start_visit_request_flow": {
        const { clientId, phone, caregiverId, bookingRequestId, initialText } = input as Record<string, unknown>;
        if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
        if (!phone) return toolError("INVALID_INPUT", "phone is required (auto-injected from session)");
        const sessSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const sessionData = sessSnap.data();
        const chatId = sessionData?.chatId as string | undefined;
        if (!chatId || !sessionData) return toolError("NOT_FOUND", "No active conversation to start the visit request in");
        const { startVisitRequestFlow } = await import("../agents/visitRequestFlow");
        const result = await startVisitRequestFlow(phone as string, chatId, sessionData as any, {
          ...(typeof caregiverId === "string" && caregiverId ? { caregiverId } : {}),
          ...(typeof bookingRequestId === "string" && bookingRequestId ? { bookingRequestId } : {}),
          ...(typeof initialText === "string" && initialText ? { initialText } : {}),
        });
        if (!result.started) {
          return {
            success: false, reason: result.reason ?? "failed_to_start",
            instruction: "The family has already been told what was found (or not found) — do not repeat or add anything else this turn.",
          };
        }
        return {
          success: true,
          instruction: "This tool already texted the family the next step of the visit request. Send NOTHING else this turn — not even an acknowledgment. The flow now owns the conversation until it finishes.",
        };
      }

      case "get_calendar": {
        const { clientId: calClientId, fromDate: rawFrom, toDate: rawTo } = input as Record<string, unknown>;
        if (!calClientId) return toolError("INVALID_INPUT", "clientId is required");
        const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
        const from = isDate(rawFrom) ? rawFrom : businessTodayStr();
        const addDays = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
        let to = isDate(rawTo) ? rawTo : addDays(from, 6);
        if (to < from) return toolError("INVALID_INPUT", "toDate must be on or after fromDate");
        if (to > addDays(from, 62)) to = addDays(from, 62);
        const [shiftSnap, ivSnap] = await Promise.all([
          db.collection("shifts").where("clientId", "==", calClientId).where("date", ">=", from).where("date", "<=", to).orderBy("date", "asc").limit(400).get(),
          db.collection("video_interviews").where("clientId", "==", calClientId).get(),
        ]);
        const visits = shiftSnap.docs.map((d): Record<string, unknown> => {
          const s = d.data();
          const recipients = (Array.isArray(s.careRecipients) ? s.careRecipients : []) as Array<{ firstName?: string; name?: string }>;
          // The popover's buttons: scheduled → Message + Cancel; completed → Message.
          const actions = s.status === "scheduled" ? ["message", "cancel"] : s.status === "completed" ? ["message"] : [];
          return {
            id: d.id, date: s.date ?? null, dayOfWeek: weekdayForDate(String(s.date ?? "")),
            startTime: s.startTime ?? null, endTime: s.endTime ?? null,
            status: s.status ?? null,
            displayStatus: isShiftOverdue(s) ? "overdue" : (s.status ?? null),
            caregiverId: s.caregiverId ?? null, caregiverName: s.caregiverName ?? null,
            bookingRequestId: s.bookingRequestId ?? null,
            address: s.address ?? null,
            notes: s.notes || null,
            careRecipients: recipients.map((r) => r.firstName || r.name || "Recipient"),
            careNeeds: Array.isArray(s.careNeeds) ? s.careNeeds : [],
            tasksCompleted: Array.isArray(s.tasksCompleted) ? s.tasksCompleted : [],
            startedAt: s.startedAt ?? null, completedAt: s.completedAt ?? null, completionNotes: s.completionNotes ?? null,
            notesLog: Array.isArray(s.notesLog) ? s.notesLog : [],
            actions,
            ...(s.reschedulePendingDate ? { reschedulePendingDate: s.reschedulePendingDate, reschedulePendingStartTime: s.reschedulePendingStartTime ?? null, reschedulePendingEndTime: s.reschedulePendingEndTime ?? null, rescheduledBy: s.rescheduledBy ?? null } : {}),
          };
        }).sort((a, b) => `${a.date}${a.startTime}`.localeCompare(`${b.date}${b.startTime}`));
        const CAL_IV_STATUSES = new Set(["requested", "accepted", "scheduled", "confirmed", "in-progress", "completed"]);
        const CAL_IV_CANCELLABLE = new Set(["requested", "accepted", "scheduled", "confirmed"]);
        const ivRows = ivSnap.docs.map((d) => ({ id: d.id, ...d.data() } as Record<string, unknown>))
          .filter((iv) => CAL_IV_STATUSES.has(String(iv.status ?? "")))
          .map((iv) => {
            const ms = typeof iv.scheduledTime === "string" ? parseScheduledTimeMs(iv.scheduledTime) : NaN;
            const dateStr = Number.isFinite(ms) ? businessTodayStr(undefined, new Date(ms)) : null;
            const status = String(iv.status ?? "");
            const interviewType = String(iv.interviewType ?? "video");
            const meet = typeof iv.callUrl === "string" && iv.callUrl.startsWith("https://meet.google.com/");
            return {
              id: iv.id, caregiverId: iv.caregiverId ?? null, caregiverName: iv.caregiverName ?? null, status: status || null,
              // The popover's labels.
              statusLabel: status === "requested" ? "Pending" : status === "in-progress" ? "In Progress" : status.charAt(0).toUpperCase() + status.slice(1),
              interviewType, typeLabel: interviewType === "phone" ? "Phone Call" : interviewType === "in-person" ? "In Person" : "Video Call",
              date: dateStr, dayOfWeek: dateStr ? weekdayForDate(dateStr) : null,
              scheduledTime: iv.scheduledTime ?? null, scheduledTimeLocal: Number.isFinite(ms) ? formatInterviewTime(ms) : null,
              callUrl: meet ? String(iv.callUrl) : null,
              jobId: (iv.jobId as string | undefined) ?? null, jobTitle: (iv.jobTitle as string | undefined) ?? null, jobLocation: null as string | null,
              actions: [...(meet ? ["join_video_call"] : []), "message", ...(CAL_IV_CANCELLABLE.has(status) ? ["cancel"] : [])],
            };
          })
          .filter((iv) => iv.date && iv.date >= from && iv.date <= to)
          .sort((a, b) => String(a.scheduledTime).localeCompare(String(b.scheduledTime)));
        // The popover's job banner (title + location) from the linked post.
        const jobIds = Array.from(new Set(ivRows.map((iv) => iv.jobId).filter((j): j is string => !!j)));
        const jobDocs = await Promise.all(jobIds.map((j) => db.collection("job_posts").doc(j).get().catch(() => null)));
        const jobsById = new Map<string, Record<string, unknown>>();
        jobIds.forEach((j, idx) => { const d = jobDocs[idx]; if (d && d.exists) jobsById.set(j, (d.data() ?? {}) as Record<string, unknown>); });
        const interviews = ivRows.map((iv) => {
          const job = iv.jobId ? jobsById.get(iv.jobId) : undefined;
          if (!job) return iv;
          return { ...iv, jobTitle: iv.jobTitle ?? (job.title as string | undefined) ?? null, jobLocation: (job.location as string | undefined) || (job.city ? [job.city, job.state].filter(Boolean).join(", ") : null) };
        });
        return { success: true, fromDate: from, toDate: to, visits, interviews, visitCount: visits.length, interviewCount: interviews.length };
      }

      case "start_reschedule_flow": {
        const { clientId, phone, shiftId, date, startTime, endTime, initialText } = input as Record<string, unknown>;
        if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
        if (!phone) return toolError("INVALID_INPUT", "phone is required (auto-injected from session)");
        const sessSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const sessionData = sessSnap.data();
        const chatId = sessionData?.chatId as string | undefined;
        if (!chatId || !sessionData) return toolError("NOT_FOUND", "No active conversation to start the reschedule flow in");
        const { startRescheduleFlow } = await import("../agents/rescheduleFlow");
        const result = await startRescheduleFlow(phone as string, chatId, sessionData as any, {
          ...(typeof shiftId === "string" && shiftId ? { shiftId } : {}),
          ...(typeof date === "string" && date ? { date } : {}),
          ...(typeof startTime === "string" && startTime ? { startTime } : {}),
          ...(typeof endTime === "string" && endTime ? { endTime } : {}),
          ...(typeof initialText === "string" && initialText ? { initialText } : {}),
          quiet: true,
        });
        if (!result.started) {
          if (result.reason === "no_visits") {
            // The family may mean an INTERVIEW (the word "reschedule" is shared). Look them up here, in code, and hand
            // them back, so the answer never rests on the model choosing the right tool (live bug 2026-11-14: "reschedule
            // the interview" got "I don't see any upcoming scheduled visits").
            const ivRows = await listClientInterviews(clientId as string).catch(() => [] as Awaited<ReturnType<typeof listClientInterviews>>);
            const movable = ivRows.filter((r) => r.displayStatus === "pending" || r.displayStatus === "accepted");
            const interviews = movable.slice(0, 5).map((r) => ({
              interviewId: r.interviewId, careProvider: r.caregiverName, when: r.scheduledTimeLocal ?? r.scheduledTime, status: r.displayStatus,
            }));
            if (movable.length) {
              return {
                success: false, reason: "no_visits_but_interviews", nothingSent: true, interviews,
                instruction: "The family has NO scheduled visits, but they DO have the interview(s) listed in `interviews`. If they asked to reschedule / move / change \"the interview\", use reschedule_interview with the interviewId " +
                  "(if more than one could be meant, ask which care provider; if they have not given a new day and time, ask for them first). Never tell them there is nothing to reschedule, and never say it is done until reschedule_interview returns success.",
              };
            }
            return {
              success: false, reason: "no_visits", nothingSent: true, interviews: [],
              instruction: "The family has NO scheduled visits and NO scheduled interviews, so there is nothing to reschedule and NOTHING was texted. " +
                "If they were actually asking to set up a NEW interview with a care provider, call start_interview_flow now. " +
                "Otherwise tell them once, in plain words, what they asked about has nothing to move: if they said interview, \"you don't have an interview scheduled right now\"; if they said visit, \"you don't have an upcoming scheduled visit\" (a visit still waiting on a care provider's acceptance or a replacement can't be rescheduled yet).",
            };
          }
          return {
            success: false, reason: result.reason ?? "failed_to_start",
            instruction: "The family has already been told what was found (or not found) — do not repeat or add anything else this turn.",
          };
        }
        return {
          success: true,
          instruction: "This tool already texted the family the next step of the reschedule flow. Send NOTHING else this turn — not even an acknowledgment. The flow now owns the conversation until it finishes.",
        };
      }

      case "start_resend_booking_flow": {
        const { clientId, phone, caregiverId, bookingRequestId } = input as Record<string, unknown>;
        if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
        if (!phone) return toolError("INVALID_INPUT", "phone is required (auto-injected from session)");
        const sessSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const sessionData = sessSnap.data();
        const chatId = sessionData?.chatId as string | undefined;
        if (!chatId || !sessionData) return toolError("NOT_FOUND", "No active conversation to start the resend in");
        const { startResendBookingFlow } = await import("../agents/bookingFlow");
        const result = await startResendBookingFlow(phone as string, chatId, sessionData as any, {
          ...(typeof caregiverId === "string" && caregiverId ? { caregiverId } : {}),
          ...(typeof bookingRequestId === "string" && bookingRequestId ? { bookingRequestId } : {}),
        });
        if (!result.started) {
          return {
            success: false, reason: result.reason ?? "failed_to_start",
            instruction: "The family has already been told what was found (or not found) — do not repeat or add anything else this turn.",
          };
        }
        return {
          success: true,
          instruction: "This tool already texted the family the pre-filled recap (or the pick list). Send NOTHING else this turn — not even an acknowledgment. The booking flow now owns the conversation until it finishes.",
        };
      }

      case "start_booking_flow": {
        const { clientId, caregiverId, interviewId, phone } = input as Record<string, unknown>;
        if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
        if (!phone) return toolError("INVALID_INPUT", "phone is required (auto-injected from session)");
        const sessSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const sessionData = sessSnap.data();
        const chatId = sessionData?.chatId as string | undefined;
        if (!chatId || !sessionData) return toolError("NOT_FOUND", "No active conversation to start the booking flow in");
        const { startBookingFlow } = await import("../agents/bookingFlow");
        const result = await startBookingFlow(phone as string, chatId, sessionData as any, {
          ...(caregiverId ? { caregiverId: caregiverId as string } : {}),
          ...(interviewId ? { interviewId: interviewId as string } : {}),
        });
        if (!result.started) {
          return {
            success: false, reason: result.reason ?? "failed_to_start",
            instruction: "The family has already been told what went wrong (or asked who to book) — do not repeat or add anything else this turn.",
          };
        }
        return {
          success: true,
          instruction: "This tool already texted the family to start the booking flow, in one message. Send NOTHING else this turn — not even a brief acknowledgment — it can arrive out of order against the flow's own message. The flow now owns the conversation until it finishes.",
        };
      }

      // 2026-09-14 (Hamse's call): rebuilt against the REAL data model. The
      // old implementation queried `appointments` — a legacy collection no
      // current visit (site or Evia) is written to anymore; a "Needs
      // Replacement" card lives on a `shifts` doc. Candidate search is a
      // faithful port of the site's own ReplacementPickerModal (see
      // agents/shiftReplacement.ts's header comment) rather than a stored
      // `backupCaregiverOptions` field, which the current pipeline never
      // populates.
      // 2026-09-14 (Hamse's call): sends the SAME profile-card gallery
      // format the initial matching flow sends (matchingAgent.ts's
      // runMatchingForClient / resend_caregiver_profile) — a tappable link
      // per candidate that auto-previews their name + photo, not just a
      // plain text list. Also writes pendingMatches/shownCaregiverIds/
      // knownNames the same way, so a later "send me Maria's profile again"
      // or "book Sam" resolves through the exact same machinery every other
      // caregiver-search path already uses — this flow was missing that
      // entirely before, unlike find_nearby_caregivers/find_replacement_
      // caregivers, which already send real profile cards.
      // Thin wrapper over the shared Find-Replacement building blocks in
      // agents/shiftReplacement.ts — the scripted replacementFlow.ts (the
      // preferred path) uses the exact same helpers, so both write the same thing.
      case "get_callout_backups": {
        const { clientId, shiftId, phone } = input;
        if (!clientId || !shiftId) return toolError("INVALID_INPUT", "shiftId is required");
        if (!phone) return toolError("INVALID_INPUT", "phone is required (auto-injected from session)");
        const { loadReplacementShift, findReplacementCandidates, sendReplacementCandidateCards, describeVisitWindow } = await import("../agents/shiftReplacement");
        const loaded = await loadReplacementShift(clientId as string, shiftId as string);
        if (!loaded.ok) return toolError(loaded.code, loaded.message);
        const shift = loaded.shift;
        const sessSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const chatId = sessSnap.data()?.chatId as string | undefined;
        if (!chatId) return toolError("NOT_FOUND", "No active conversation to send the candidates to");
        const candidates = await findReplacementCandidates(clientId as string, shift.caregiverId as string, shift as { careRecipients?: Array<{ careNeeds?: string[] }> });
        if (candidates.length === 0) {
          return { success: true, shiftId, caregivers: [], count: 0, instruction: "No candidates were found — tell the family plainly and ask if they'd like to search more broadly, or skip the replacement." };
        }
        await sendReplacementCandidateCards(phone as string, chatId, shiftId as string, candidates, nowIso);
        logAudit({ eventType: "message_sent", userId: clientId as string, data: { source: "mcp:get_callout_backups", shiftId, count: candidates.length } }).catch(() => {});
        // Same two fields the website's Find Replacement modal shows alongside
        // the candidate list (Date / Start / End, pre-filled from the visit):
        // the family confirms or changes them in the same breath as the pick.
        const visitWhen = describeVisitWindow(shift);
        return {
          success: true, shiftId, caregivers: candidates, count: candidates.length,
          originalVisit: { date: shift.date ?? null, startTime: shift.startTime ?? null, endTime: shift.endTime ?? null, display: visitWhen },
          instruction:
            "This tool already texted the family each candidate's profile card (tappable link with photo preview) — do not repeat their names/rates yourself. " +
            `Your ONE reply: ask which one they'd like to send the request to, and whether to keep the visit as is (${visitWhen}) or change the day/time — the same two choices the website's Find Replacement modal shows. ` +
            "Then call select_callout_backup with that caregiverId (from this result or pendingMatches, never guessed from a name); omit date/startTime/endTime to keep the original, pass them only if they asked for a change. No interview step — this sends a replacement booking request.",
        };
      }

      // Matches the site's own handleConfirmReplacement EXACTLY: creates a
      // real NEW booking_requests doc (the candidate gets the normal
      // accept/decline text, same as any fresh booking) rather than
      // reassigning the visit outright — the original shift stays
      // 'needs_replacement' until the candidate actually accepts. Only
      // bookkeeping (replacementRequestId/replacementCaregiverName) is
      // written onto the original shift here.
      case "select_callout_backup": {
        const { clientId, shiftId, backupCaregiverId, date, startTime, endTime } = input;
        if (!clientId || !shiftId || !backupCaregiverId) return toolError("INVALID_INPUT", "shiftId and backupCaregiverId are required");
        const { loadReplacementShift, createReplacementRequest } = await import("../agents/shiftReplacement");
        const loaded = await loadReplacementShift(clientId as string, shiftId as string);
        if (!loaded.ok) return toolError(loaded.code, loaded.message);
        const created = await createReplacementRequest({
          clientId: clientId as string, shiftId: shiftId as string, shift: loaded.shift, shiftRef: loaded.ref,
          backupCaregiverId: backupCaregiverId as string,
          ...(date ? { date: date as string } : {}),
          ...(startTime ? { startTime: startTime as string } : {}),
          ...(endTime ? { endTime: endTime as string } : {}),
          nowIso,
        });
        if (!created.ok) return toolError(created.code, created.message);
        logAudit({ eventType: "callout_backup_selected", userId: clientId as string, data: { source: "mcp:select_callout_backup", shiftId, backupCaregiverId, bookingRequestId: created.bookingRequestId } }).catch(() => {});
        return { success: true, shiftId, bookingRequestId: created.bookingRequestId, caregiverId: backupCaregiverId, caregiverName: created.caregiverName, status: "pending" };
      }

      case "update_preferences": {
        const { userId, ...patch } = input;
        if (!userId) return toolError("INVALID_INPUT", "userId is required");
        logAudit({ eventType: "permissions_updated", userId: userId as string, data: { source: "mcp:update_preferences", patch } }).catch(() => {});
        await db.collection("user_preferences").doc(userId as string).set(patch, { merge: true });
        return { success: true, updated: true };
      }

      case "read_memory_file": {
        if (!input.userId || !input.file) return toolError("INVALID_INPUT", "userId and file are required");
        const requestedFile = String(input.file);
        // Transient tool_* pointers are per-turn working data and may be read
        // exactly while durable memory reconciliation is in progress. Every
        // durable file is masked so an MCP direct read cannot bypass the shared
        // Storage-memory suppression used by prompt assembly and cara_knows.
        if (!isTransientToolFile(requestedFile)) {
          const { getMemoryReconciliationState } = await import("../memory/memoryOperations");
          const reconciliation = await getMemoryReconciliationState(input.userId as string);
          if (reconciliation.storageMasked) {
            return { success: true, content: "", empty: true, reconciliationPending: true };
          }
        }
        // Reads accept any slug (canonical or ad-hoc offloaded files); the storage
        // layer sanitizes the name so it can never escape the user's prefix.
        logHealthDataAccessed(input.userId as string, input.userId as string, "mcp:read_memory_file").catch(() => {});
        const content = await readMemoryFile(input.userId as string, input.file as MemoryFile);
        return { success: true, content: content || "", empty: !content };
      }

      case "update_memory_file": {
        if (!input.userId || !input.file || !input.content) return toolError("INVALID_INPUT", "userId, file, and content are required");
        const VALID_FILES = new Set(["profile", "health", "family", "recent_episodes", "procedural"]);
        if (!VALID_FILES.has(input.file as string)) return toolError("INVALID_INPUT", `file must be one of: ${[...VALID_FILES].join(", ")}`);
        // R11 (U4b): never trust the model-supplied userId for a memory mutation.
        const updateIdentityError = await verifyMemoryToolIdentity(input);
        if (updateIdentityError) return updateIdentityError;
        // R23: appended content that restates a forgotten/superseded fact is a
        // typed refusal, never a silent re-store — same fingerprint check the
        // fact-extraction write guard uses (fail-open inside on lookup errors).
        // The explicit re-remember confirmation is the only path back in.
        const { findTombstonedRestatement } = await import("../memory/learnedFacts");
        const tombstonedHit = await findTombstonedRestatement(input.userId as string, input.content as string);
        if (tombstonedHit) {
          return toolError(
            "CONFLICT",
            "This content restates a fact the family previously asked RosalyCares to forget or correct, so it was NOT saved. " +
            "Do not re-add it. If the user is explicitly asking to remember it again, ask them to confirm and it will be restored through the re-remember confirmation flow.",
          );
        }
        logAudit({ eventType: "health_data_accessed", userId: input.userId as string, data: { source: "mcp:update_memory_file", file: input.file } }).catch(() => {});
        const existing = await readMemoryFile(input.userId as string, input.file as MemoryFile);
        const updated  = existing
          ? `${existing.trimEnd()}\n\n${input.content}`
          : input.content as string;
        await writeMemoryFile(input.userId as string, input.file as MemoryFile, updated);
        return { success: true, updated: true };
      }

      case "edit_memory_file": {
        if (!input.userId || !input.file || !input.find) return toolError("INVALID_INPUT", "userId, file, and find are required");
        // R11 (U4b): never trust the model-supplied userId for a memory mutation.
        const editIdentityError = await verifyMemoryToolIdentity(input);
        if (editIdentityError) return editIdentityError;
        logAudit({ eventType: "health_data_accessed", userId: input.userId as string, data: { source: "mcp:edit_memory_file", file: input.file } }).catch(() => {});
        const existing = await readMemoryFile(input.userId as string, input.file as MemoryFile);
        if (!existing || !existing.includes(input.find as string)) {
          return { success: true, replaced: 0, matched: false };
        }
        await stageMcpMemoryFileChange({
          kind: String(input.replace ?? "").trim() ? "correction" : "forget",
          userId: input.userId as string,
          phone: stringInput(input, "phone"),
          fileSlug: String(input.file),
          source: "mcp:edit_memory_file",
          retiredText: input.find as string,
        });
        const replaced = await editMemoryFile(
          input.userId as string,
          input.file as MemoryFile,
          input.find as string,
          (input.replace as string) ?? ""
        );
        return { success: true, replaced, matched: replaced > 0 };
      }

      case "search_memory": {
        if (!input.userId || !input.query) return toolError("INVALID_INPUT", "userId and query are required");
        logHealthDataAccessed(input.userId as string, input.userId as string, "mcp:search_memory").catch(() => {});
        // Hybrid: substring (exact) ∪ semantic (cosine over text-embedding-3-small).
        // Falls back to substring automatically if the embedding API or key is unavailable.
        const hits = await searchMemoryHybrid(input.userId as string, input.query as string);
        return { success: true, hits, count: hits.length };
      }

      case "cara_knows": {
        // Memory transparency surface (Sprint 3 / roadmap §5.3). Returns the
        // family's full editable memory context — the same blob Evia already
        // sees in-prompt, but surfaced so they can verify or correct it.
        if (!input.userId) return toolError("INVALID_INPUT", "userId is required");
        logHealthDataAccessed(input.userId as string, input.userId as string, "mcp:cara_knows").catch(() => {});
        // U4b (KTD9/KTD10): while a correction/forget is still reconciling this
        // user's Storage memory, getMemoryContext returns "" by design — but
        // the generic "no memory files yet" fallback would read as amnesia.
        // Return the deterministic reconciliation-pending copy instead.
        try {
          const { getMemoryReconciliationState } = await import("../memory/memoryOperations");
          const reconciliation = await getMemoryReconciliationState(input.userId as string);
          if (reconciliation.storageMasked) {
            return {
              success: true,
              reconciliationPending: true,
              files: [],
              context: MEMORY_QUERY_RECONCILIATION_COPY,
            };
          }
        } catch {
          // Fail-open — the shared reader still masks the content itself.
        }
        const [context, files] = await Promise.all([
          getMemoryContext(input.userId as string),
          listMemoryFiles(input.userId as string),
        ]);
        return {
          success: true,
          files,
          context: context || "(no memory files on file yet — RosalyCares is still building her picture of this family)",
        };
      }

      case "task": {
        // DeepAgents `task` pattern — dispatch to an ephemeral, stateless
        // sub-agent (see agents/ephemeralSubAgents.ts). Sub-agent does its own
        // narrow LLM call with a focused system prompt and returns one string.
        const description   = input.description   as string | undefined;
        const subagent_type = input.subagent_type as string | undefined;
        if (!description || !subagent_type) {
          return toolError("INVALID_INPUT", "description and subagent_type are required");
        }
        if (INTERNAL_SUB_AGENT_NAMES.has(subagent_type)) {
          return toolError("INVALID_INPUT", `subagent_type "${subagent_type}" is internal-only and cannot be invoked via task.`);
        }
        const result = await runEphemeralSubAgent({ description, subagentType: subagent_type });
        return {
          success:      true,
          output:       result.output,
          subagentType: result.subagentType,
          durationMs:   result.durationMs,
          modelUsed:    result.modelUsed,
        };
      }

      case "write_todos": {
        // Working-memory checklist (DeepAgents TodoListMiddleware port). Stored on
        // agent_sessions; injected into Evia's system prompt at the start of each
        // turn so she can see what's outstanding across the conversation.
        const { phone, items } = input as { phone?: string; items?: Array<{ task: string; status: string }> };
        if (!phone || !Array.isArray(items)) {
          return toolError("INVALID_INPUT", "phone and items[] are required");
        }
        const allowed = new Set(["pending", "in_progress", "completed"]);
        const sanitized = items
          .filter((it) => it && typeof it.task === "string" && allowed.has(it.status))
          .slice(0, 20) // cap — checklists this long usually mean Claude is over-decomposing
          .map((it) => ({ task: it.task.slice(0, 200), status: it.status }));

        await admin.firestore().collection("agent_sessions").doc(phone).set({
          todos:          sanitized,
          todosUpdatedAt: new Date().toISOString(),
        }, { merge: true });

        const pending     = sanitized.filter((t) => t.status === "pending").length;
        const inProgress  = sanitized.filter((t) => t.status === "in_progress").length;
        const completed   = sanitized.filter((t) => t.status === "completed").length;
        return { success: true, count: sanitized.length, pending, inProgress, completed };
      }

      case "manage_booking": {
        const { clientId, action, bookingRequestId, shiftId, amendmentId, date, startTime, endTime } = input;
        if (!clientId || !action) return toolError("INVALID_INPUT", "clientId and action are required");

        // The cancel actions share agents/bookingCancel.ts with the scripted
        // cancelFlow (2026-09-17) — one write shape per site button.
        if (action === "cancel_pending_request") {
          if (!bookingRequestId) return toolError("INVALID_INPUT", "bookingRequestId is required for cancel_pending_request");
          const r = await cancelPendingRequest(clientId as string, bookingRequestId as string, "mcp:manage_booking");
          if (!r.ok) return toolError(r.code, r.message);
          return { success: true, action, bookingRequestId };
        }

        if (action === "cancel_whole_booking") {
          if (!bookingRequestId) return toolError("INVALID_INPUT", "bookingRequestId is required for cancel_whole_booking");
          const r = await cancelWholeBooking(clientId as string, bookingRequestId as string, "mcp:manage_booking");
          if (!r.ok) return toolError(r.code, r.message);
          return { success: true, action, bookingRequestId, shiftsCancelled: r.shiftsCancelled ?? 0, ...(r.shiftsCancelled === 0 ? { alreadyCancelled: true } : {}) };
        }

        if (action === "cancel_visit") {
          if (!shiftId) return toolError("INVALID_INPUT", "shiftId is required for cancel_visit");
          const r = await cancelVisit(clientId as string, shiftId as string, "mcp:manage_booking");
          if (!r.ok) return toolError(r.code, r.message);
          return { success: true, action, shiftId };
        }

        if (action === "cancel_pending_amendment") {
          if (!amendmentId) return toolError("INVALID_INPUT", "amendmentId is required for cancel_pending_amendment");
          const r = await cancelPendingAmendment(clientId as string, amendmentId as string, "mcp:manage_booking");
          if (!r.ok) return toolError(r.code, r.message);
          return { success: true, action, amendmentId };
        }

        if (action === "withdraw_replacement_request") {
          if (!bookingRequestId) return toolError("INVALID_INPUT", "bookingRequestId is required for withdraw_replacement_request");
          const r = await withdrawReplacementRequest(clientId as string, bookingRequestId as string, "mcp:manage_booking");
          if (!r.ok) return toolError(r.code, r.message);
          return { success: true, action, bookingRequestId };
        }

        // Proposes a new date/time for an EXISTING shift IN PLACE — matches
        // the website's own reschedulePendingDate/StartTime/EndTime pattern
        // exactly (ClientVisitsPage.tsx's handleProposeReschedule). The
        // real date/startTime/endTime are untouched until the caregiver
        // accepts; onShiftStatusChanged (notificationTriggers.ts) already
        // watches for this exact field combination and texts the caregiver
        // automatically — no manual send here.
        if (action === "propose_reschedule") {
          if (!shiftId || !date || !startTime || !endTime) {
            return toolError("INVALID_INPUT", "shiftId, date, startTime, and endTime are required for propose_reschedule");
          }
          // Shared with rescheduleFlow.ts (agents/shiftReschedule.ts): same
          // status gate, same own-visit double-booking check the site runs
          // (fetchOwnShiftsForDate + rangeConflicts), same write.
          const loaded = await loadReschedulableShift(clientId as string, shiftId as string);
          if (!loaded.ok) return toolError(loaded.code, loaded.message);
          const proposed = await proposeShiftReschedule({
            clientId: clientId as string, shiftId: shiftId as string, shift: loaded.shift, shiftRef: loaded.ref,
            date: date as string, startTime: startTime as string, endTime: endTime as string,
            nowIso, source: "mcp:manage_booking",
          });
          if (!proposed.ok) {
            if (proposed.code === "CONFLICT") {
              return toolError("INVALID_INPUT",
                `That overlaps another visit with the same care provider at ${formatHHMMForDisplay(proposed.conflict.startTime)}` +
                `${proposed.conflict.endTime ? `–${formatHHMMForDisplay(proposed.conflict.endTime)}` : ""} that day — ask the family for a different time`);
            }
            return toolError("INVALID_INPUT", proposed.message);
          }
          return { success: true, action, shiftId, date, startTime, endTime };
        }

        // Accept new time / Decline / Withdraw — the page's handleAcceptReschedule
        // and handleClearReschedule, via the shared helpers in shiftReschedule.ts
        // (accept re-runs the page's own-shift conflict check first).
        if (action === "accept_reschedule" || action === "clear_reschedule") {
          if (!shiftId) return toolError("INVALID_INPUT", `shiftId is required for ${action}`);
          const r = action === "accept_reschedule"
            ? await acceptRescheduleProposal(clientId as string, shiftId as string, nowIso, "mcp:manage_booking")
            : await clearRescheduleProposal(clientId as string, shiftId as string, "mcp:manage_booking");
          if (!r.ok) {
            if (r.code === "CONFLICT") {
              return toolError("INVALID_INPUT",
                `You already have another visit with the same care provider at ${formatHHMMForDisplay(r.conflict.startTime)}` +
                `${r.conflict.endTime ? `–${formatHHMMForDisplay(r.conflict.endTime)}` : ""} that day — decline this proposal and suggest another time`);
            }
            return toolError(r.code, r.message);
          }
          return action === "accept_reschedule"
            ? { success: true, action, shiftId, date: r.date, startTime: r.startTime, endTime: r.endTime }
            : { success: true, action, shiftId };
        }

        return toolError("INVALID_INPUT", `Unknown action: ${action}`);
      }

      case "request_schedule_amendment": {
        const { bookingRequestId, clientId, date, startTime, endTime, notes, ongoing, newDays: rawNewDays, startDate: rawStart, endDate: rawEnd } = input as Record<string, unknown>;
        if (!bookingRequestId || !clientId) return toolError("INVALID_INPUT", "bookingRequestId and clientId are required");
        const brSnap = await db.collection("booking_requests").doc(bookingRequestId as string).get();
        if (!brSnap.exists) return toolError("NOT_FOUND", "Booking not found");
        const br = brSnap.data()!;
        if (br.clientId !== clientId) return toolError("PERMISSION_DENIED", "Booking does not belong to this client");
        if (!br.caregiverId) return toolError("INVALID_INPUT", "Booking has no care provider");

        // Schedule.tsx: "+ Request Visit" and the modal's submit both run gate('booking', caregiverName).
        const amendGateError = await checkClientAccessGate(clientId as string, "booking", { phone: (input as Record<string, unknown>).phone, caregiverName: (br.caregiverName as string | undefined) ?? undefined });
        if (amendGateError) return amendGateError;

        // The modal's shape (newDays) or the legacy single-day form.
        const newDays: Record<string, VisitTimeBlock[]> = {};
        if (rawNewDays && typeof rawNewDays === "object") {
          for (const [k, v] of Object.entries(rawNewDays as Record<string, unknown>)) {
            const abbr = normDayAbbr(k);
            if (!abbr || !Array.isArray(v)) continue;
            const blocks = (v as Array<{ start?: unknown; end?: unknown }>).map((b) => ({ start: String(b?.start ?? ""), end: String(b?.end ?? "") }));
            if (blocks.some((b) => !blockToRange(b))) return toolError("INVALID_INPUT", `Each block needs HH:MM start/end with end after start (${abbr})`);
            if (blocks.length) newDays[abbr] = blocks;
          }
        } else if (date && startTime && endTime) {
          const block = { start: String(startTime), end: String(endTime) };
          if (!blockToRange(block)) return toolError("INVALID_INPUT", "startTime/endTime must be HH:MM with end after start");
          const abbr = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][new Date(`${date}T12:00:00Z`).getUTCDay()];
          newDays[abbr] = [block];
        }
        if (!Object.keys(newDays).length) return toolError("INVALID_INPUT", "Provide newDays, or date + startTime + endTime");
        const startDateStr = typeof rawStart === "string" && rawStart ? rawStart : (typeof date === "string" && date ? date : businessTodayStr());
        const isOngoing = rawNewDays ? ongoing !== false : Boolean(ongoing);
        const endDateStr = isOngoing ? null : (typeof rawEnd === "string" && rawEnd ? rawEnd : (typeof date === "string" ? date : null));

        // The modal's checks: overlap with the booking's own schedule / this
        // family's shifts with the caregiver, or a time the caregiver is
        // booked elsewhere — both refused, as the modal refuses them.
        const avail = await loadCaregiverAvailability(clientId as string, br.caregiverId as string);
        const schedule: Record<string, VisitTimeBlock[]> = {};
        for (const [k, v] of Object.entries((br.schedule?.dayShiftTimes ?? {}) as Record<string, unknown>)) {
          const abbr = normDayAbbr(k);
          if (!abbr) continue;
          const blocks = (Array.isArray(v) ? v : [v]) as Array<{ start?: string; end?: string }>;
          schedule[abbr] = blocks.filter((b) => b?.start && b?.end).map((b) => ({ start: String(b.start), end: String(b.end) }));
        }
        const bookingForCheck = { bookingId: brSnap.id, jobTitle: String(br.jobTitle ?? ""), address: String(br.address ?? ""), schedule };
        const warnings: string[] = [];
        for (const [abbr, blocks] of Object.entries(newDays)) {
          for (const block of blocks) {
            const c = checkVisitBlock(abbr as any, block, bookingForCheck, avail);
            if (c.overlap) return toolError("INVALID_INPUT", `${VISIT_DAY_FULL[abbr]} ${describeBlock(block)} overlaps a visit the family already has with ${br.caregiverName ?? "this care provider"} (${describeBlock(c.overlap)}) — ask for a different time`);
            if (c.busy) return toolError("INVALID_INPUT", `${br.caregiverName ?? "The care provider"} is already booked ${VISIT_DAY_FULL[abbr]} ${describeRange(c.busy)} — ask for a different time`);
            if (c.outsidePreferred) warnings.push(`${VISIT_DAY_FULL[abbr]} ${describeBlock(block)} is outside the care provider's usual availability`);
          }
        }

        const { amendmentId } = await createScheduleAmendment({
          clientId: clientId as string,
          bookingRequestId: bookingRequestId as string,
          caregiverId: br.caregiverId as string,
          caregiverName: String(br.caregiverName ?? ""),
          newDays,
          notes: typeof notes === "string" ? notes : "",
          startDate: startDateStr,
          endDate: endDateStr,
          ongoing: isOngoing,
          source: "mcp:request_schedule_amendment",
        });
        return { success: true, amendmentId, ...(warnings.length ? { warnings } : {}) };
      }


      // Caregiver-side counterpart to manage_booking's propose/accept/
      // clear_reschedule — same underlying shift-doc mechanism
      // (reschedulePendingDate/StartTime/EndTime, rescheduledBy), just
      // scoped by caregiverId instead of clientId. onShiftStatusChanged
      // (notificationTriggers.ts) already watches this field combination
      // and texts the family automatically — no manual send needed here.
      case "manage_shift_reschedule": {
        const { caregiverId, action, date, startTime, endTime } = input;
        if (!caregiverId || !action) return toolError("INVALID_INPUT", "caregiverId and action are required");
        // A bare "accept" / "decline" after the proposal notice: no id → the visit
        // the notice was about (notificationTriggers stamps lastNoticedShiftId).
        let shiftId = typeof input.shiftId === "string" && input.shiftId.trim() ? input.shiftId.trim() : "";
        if (!shiftId && typeof (input as Record<string, unknown>).phone === "string") {
          const sess = await db.collection("agent_sessions").doc(String((input as Record<string, unknown>).phone)).get().catch(() => null);
          const noticed = sess?.data()?.lastNoticedShiftId;
          if (typeof noticed === "string" && noticed) shiftId = noticed;
        }
        if (!shiftId) return toolError("INVALID_INPUT", "shiftId is required (which visit?)");

        // Accept new time / Decline / Withdraw — the strip's buttons, ONE
        // implementation shared with the texted ACCEPT / DECLINE / WITHDRAW
        // replies (agents/caregiverShiftProposal.ts).
        if (action === "accept" || action === "decline" || action === "withdraw") {
          const { acceptFamilyShiftProposal, declineFamilyShiftProposal, withdrawOwnShiftProposal } = await import("../agents/caregiverShiftProposal");
          const r = action === "accept"
            ? await acceptFamilyShiftProposal(caregiverId as string, shiftId, nowIso, "mcp:manage_shift_reschedule")
            : action === "decline"
              ? await declineFamilyShiftProposal(caregiverId as string, shiftId, "mcp:manage_shift_reschedule")
              : await withdrawOwnShiftProposal(caregiverId as string, shiftId, "mcp:manage_shift_reschedule");
          if (!r.ok) return toolError(r.code === "CONFLICT" ? "INVALID_INPUT" : r.code, r.message);
          return action === "accept"
            ? { success: true, action, shiftId, clientName: r.clientName, date: r.to?.date, startTime: r.to?.startTime, endTime: r.to?.endTime }
            : { success: true, action, shiftId, clientName: r.clientName, date: r.from.date, startTime: r.from.startTime, endTime: r.from.endTime };
        }

        const shiftSnap = await db.collection("shifts").doc(shiftId).get();
        if (!shiftSnap.exists) return toolError("NOT_FOUND", "Visit not found");
        const shift = shiftSnap.data()!;
        if (shift.caregiverId !== caregiverId) return toolError("PERMISSION_DENIED", "Visit does not belong to this care provider");

        if (action === "propose") {
          if (!date || !startTime || !endTime) return toolError("INVALID_INPUT", "date, startTime, and endTime are required for action:'propose'");
          const startMin = bookingTimeToMinutes(startTime);
          const endMin   = bookingTimeToMinutes(endTime);
          if (startMin === null || endMin === null || endMin <= startMin) {
            return toolError("INVALID_INPUT", "startTime/endTime must be 'HH:MM' with end after start");
          }
          if (shift.status !== "scheduled") return toolError("INVALID_INPUT", `Only a scheduled visit can be rescheduled this way (status: ${shift.status})`);
          // The page hides Reschedule while the caregiver's own proposal is out,
          // once the visit is overdue, and inside 24h of the start (Cancel is the
          // only option that close); it also refuses a time that overlaps another
          // visit of theirs that day (2026-09-28 parity).
          if (shift.reschedulePendingDate && shift.rescheduledBy === "caregiver") return toolError("INVALID_INPUT", "Your proposal for this visit is already out — withdraw it (action:'withdraw') before proposing another time.");
          if (isShiftOverdue(shift)) return toolError("INVALID_INPUT", "This visit's time has already passed — it can't be moved.");
          {
            const startsMs = parseScheduledTimeMs(`${String(shift.date ?? "")}T${String(shift.startTime ?? "00:00").slice(0, 5)}:00`);
            if (Number.isFinite(startsMs) && startsMs > 0 && (startsMs - Date.now()) / 3600000 <= 24) {
              return toolError("INVALID_INPUT", "This visit starts within 24 hours, so it can't be moved — this close to the start the page only offers Cancel.");
            }
          }
          {
            const conflict = await findCaregiverOwnShiftConflict({ caregiverId: caregiverId as string, date: date as string, startTime: startTime as string, endTime: endTime as string, excludeShiftId: shiftId });
            if (conflict) return toolError("INVALID_INPUT", `That overlaps another shift you have at ${formatHHMMForDisplay(conflict.startTime)}${conflict.endTime ? `–${formatHHMMForDisplay(conflict.endTime)}` : ""} that day — choose a different time.`);
          }
          await shiftSnap.ref.update({
            reschedulePendingDate: date,
            reschedulePendingStartTime: startTime,
            reschedulePendingEndTime: endTime,
            reschedulePendingAt: nowIso,
            rescheduledBy: "caregiver",
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          });
          logAudit({ eventType: "shift_reschedule_proposed", userId: caregiverId as string, data: { source: "mcp:manage_shift_reschedule", shiftId } }).catch(() => {});
          return { success: true, action, shiftId, date, startTime, endTime };
        }

        return toolError("INVALID_INPUT", `Unknown action: ${action}`);
      }

      case "send_caregiver_message": {
        const { caregiverId, message, clientId } = input;
        if (!caregiverId || !message) return toolError("INVALID_INPUT", "caregiverId and message are required");
        const gateError = await checkClientAccessGate(clientId as string | undefined, "message", { phone: (input as Record<string, unknown>).phone });
        if (gateError) return gateError;
        const cgSnap = await db.collection("caregivers").doc(caregiverId as string).get();
        if (!cgSnap.exists) return toolError("NOT_FOUND", "Care Provider not found");
        // Mirrors BrowseCaregivers.tsx: a hidden profile is never surfaced to
        // browse/message on the website, so Evia shouldn't relay to one either.
        if (cgSnap.data()?.profileVisibility === "hidden") {
          return toolError("NOT_FOUND", "Care Provider not found");
        }
        // Founder, 2026-10-06: a family can do nothing with a caregiver whose background check
        // isn't clear / approved — the site hides Message and the chat rules refuse the room.
        {
          const { isCaregiverClearedForFamilies, CAREGIVER_NOT_AVAILABLE_TEXT } = await import("../utils/caregiverEligibility");
          if (!isCaregiverClearedForFamilies(cgSnap.data() as Record<string, unknown>)) {
            return toolError("UNAVAILABLE", `${CAREGIVER_NOT_AVAILABLE_TEXT} Messaging them is off, exactly as on the website. Tell the family that in one line — never say why.`);
          }
        }
        const caregiverName = (cgSnap.data()?.name as string | undefined) ?? "";
        // The Inbox composer (InboxView.tsx handleSend → chatService.sendMessage):
        // one message doc + the room update, nothing else. The caregiver is
        // notified by the SAME trigger a website-typed message fires
        // (onMessageSent: in-app bell + the message texted to them) — this tool
        // no longer sends its own SMS (2026-09-17, Inbox parity).
        const clientSnap = await db.collection("users").doc(clientId as string).get();
        const clientName = (clientSnap.data()?.name as string | undefined)
          ?? (clientSnap.data()?.firstName as string | undefined) ?? "";
        const { relayIntoSharedChatThread } = await import("../utils/chatThread");
        const { ContactUnavailableError, CONTACT_UNAVAILABLE_TOOL_TEXT } = await import("../utils/contactBlocks");
        try {
          await relayIntoSharedChatThread({
            clientId: clientId as string, clientName,
            caregiverId: caregiverId as string, caregiverName,
            senderId: clientId as string, senderName: clientName,
            text: message as string,
          });
        } catch (err) {
          if (err instanceof ContactUnavailableError) return toolError("UNAVAILABLE", CONTACT_UNAVAILABLE_TOOL_TEXT);
          throw err;
        }
        logAudit({ eventType: "health_data_accessed", userId: clientId as string, data: { source: "mcp:send_caregiver_message", caregiverId } }).catch(() => {});
        return {
          success: true, sent: true, caregiverName,
          notification: { sent: true, via: "inbox" },
          instruction: "The message is in the shared Inbox thread and the care provider is being notified exactly like a website message. Tell the family it's sent — nothing else.",
        };
      }

      case "react_to_message": {
        const { phone, type, customEmoji } = input;
        if (!phone || !type) return toolError("INVALID_INPUT", "phone and type are required");
        const VALID_REACTIONS = new Set(["love", "like", "dislike", "laugh", "emphasize", "question", "custom"]);
        if (!VALID_REACTIONS.has(type as string)) {
          return toolError("INVALID_INPUT", `type must be one of: ${[...VALID_REACTIONS].join(", ")}`);
        }
        if (type === "custom" && !customEmoji) {
          return toolError("INVALID_INPUT", "customEmoji is required when type is 'custom'");
        }
        const sessionSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const session = sessionSnap.data() as
          | { service?: string; chatId?: string; lastInboundMessageId?: string }
          | undefined;
        const textFallback = (why: string) => ({
          success:  true,
          reacted:  false,
          fallback: "express_in_text",
          message:  `${why} — express the sentiment briefly in your text reply instead.`,
        });
        // Reactions are an iMessage feature; SMS/RCS can't render a tapback.
        if (session?.service !== "iMessage") {
          return textFallback("Reactions aren't supported on this chat (iMessage only)");
        }
        const targetMessageId = session?.lastInboundMessageId;
        if (!targetMessageId) {
          return textFallback("No recent message on file to react to");
        }
        const { addReaction } = await import("../linq/client");
        try {
          await addReaction({
            messageId:   targetMessageId,
            type:        type as import("../linq/client").LinqReactionType,
            customEmoji: customEmoji as string | undefined,
          });
        } catch (err) {
          // A reaction is a nicety — soft-fall back to text rather than surfacing
          // a tool error that would trip the recovery loop.
          console.warn("react_to_message: addReaction failed", {
            phone, targetMessageId, err: err instanceof Error ? err.message : String(err),
          });
          return textFallback("Couldn't add the reaction");
        }
        await db.collection("agent_reactions").add({
          chatId:    session?.chatId ?? null,
          messageId: targetMessageId,
          reaction:  type === "custom" ? (customEmoji as string) : (type as string),
          phone,
          direction: "outbound",
          operation: "added",
          reactedAt: new Date().toISOString(),
        }).catch(() => {/* audit only */});
        return {
          success: true,
          reacted: true,
          message: "Reaction added to the user's message. Only send a text reply if one is genuinely needed — the reaction may be the whole answer.",
        };
      }

      case "get_active_bookings": {
        // Caregiver's own tab when caregiverId is given and no DIFFERENT clientId is (a clientId equal to the
        // caregiverId is the speaker's own uid, injected by an older turn shape — 2026-10-07).
        if (input.caregiverId && (!input.clientId || input.clientId === input.caregiverId)) {
          // The caregiver's tab as data (2026-09-28): "do I have another shift
          // today?" deserves a sentence, not the whole card texted twice.
          const cab = await import("../agents/caregiverActiveBookings");
          const groups = cab.groupActiveShifts(await cab.loadCaregiverActiveShifts(input.caregiverId as string));
          const today = businessTodayStr();
          const bookings = groups.map((g) => ({
            bookingRequestId: g.key, clientName: g.base.clientName ?? null, address: g.base.address ?? null, rate: g.base.rate ?? null,
            schedule: (g.base.schedule as Record<string, unknown> | undefined) ?? null, notes: g.base.notes ?? null,
            // The card's Care plan & preferences: the people and the emergency contact — so "who is the emergency contact?" is answerable (2026-10-07).
            careRecipients: Array.isArray(g.base.careRecipients) ? g.base.careRecipients : [],
            emergencyContact: (g.base.emergencyContact as Record<string, unknown> | undefined) ?? null,
            visits: g.shifts.filter((s) => cab.shiftStatusLabel(shiftDisplayStatus(s)) !== "Overdue")
              .sort((a, b) => a.date.localeCompare(b.date) || String(a.startTime ?? "").localeCompare(String(b.startTime ?? "")))
              .map((s) => ({ shiftId: s.id, date: s.date, dayOfWeek: weekdayForDate(s.date), isToday: s.date === today, startTime: s.startTime ?? null, endTime: s.endTime ?? null,
                status: shiftDisplayStatus(s), notes: s.notes ?? null, tasksCompleted: Array.isArray(s.tasksCompleted) ? s.tasksCompleted : [], startedAt: s.startedAt ?? null })),
          }));
          return { success: true, today, bookings, total: bookings.length, instruction: "Answer their question from these rows in one or two sentences (dates/times are already the family's local values). Do not list every visit unless asked; to SHOW the tab, call show_active_bookings." };
        }
        if (!input.clientId) return toolError("INVALID_INPUT", "clientId is required");
        logAudit({ eventType: "health_data_accessed", userId: input.clientId as string, data: { source: "mcp:get_active_bookings" } }).catch(() => {});
        const bookings = await listActiveBookings(input.clientId as string);
        if (bookings.length === 0) return { success: true, bookings: [], total: 0, message: "No active bookings — the Active Bookings tab is empty" };
        return { success: true, bookings, total: bookings.length };
      }

      case "schedule_followup": {
        const { phone, userId, message: followUpMsg, scheduledAt, reason } = input;
        if (!phone || !userId || !followUpMsg || !scheduledAt) {
          return toolError("INVALID_INPUT", "phone, userId, message, and scheduledAt are required");
        }
        // Families only (founder, 2026-10-11 — caregiver sweep A4): Evia never
        // schedules a model-worded follow-up to a caregiver. The tool is not in
        // CAREGIVER_TOOLS; this is the backstop for any other way in.
        const sfSessSnap = await db.collection("agent_sessions").doc(phone as string).get().catch(() => null);
        if (sfSessSnap?.data()?.userType === "caregiver") {
          return toolError("PERMISSION_DENIED", "Follow-ups are scheduled for families only — not for care providers.");
        }
        // Validate scheduledAt is in the future
        if (new Date(scheduledAt as string) <= new Date()) {
          return toolError("INVALID_INPUT", "scheduledAt must be in the future");
        }
        const { scheduleTrigger } = await import("../triggers/triggerEngine");
        const triggerId = await scheduleTrigger({
          userId:      userId      as string,
          phone:       phone       as string,
          type:        "custom",
          message:     followUpMsg as string,
          scheduledAt: scheduledAt as string,
          source:      "claude",
          intent:      reason      as string | undefined,
        } as any);
        if (!triggerId) {
          return { success: false, reason: "skipped_calibration_period" };
        }
        return { success: true, triggerId, scheduledAt };
      }

      case "get_pending_tasks": {
        // The site has no "tasks" list — what a family sees waiting on them is
        // spread across My Bookings (the Requests tab; the Review / Find
        // Replacement / Skip buttons), Care Requests > Interviews (Accept new
        // time), Care Plan (the review banner) and Payments (timesheets to
        // review). This is exactly that set, read from the same collections with
        // the same conditions — never an Evia-only queue. (It used to read
        // agent_tasks, the retired booking/replacement pipeline: live-caught
        // 2026-09-17 surfacing a "replacement choice" the site never showed.)
        const ptClientId = input.clientId as string | undefined;
        if (!ptClientId) return toolError("INVALID_INPUT", "clientId is required");
        logAudit({ eventType: "health_data_accessed", userId: ptClientId, data: { source: "mcp:get_pending_tasks" } }).catch(() => {});
        const [ptBrSnap, ptAmSnap, ptShiftSnap, ptIvRows, ptCpSnap, ptTsSnap, ptCounterSnap] = await Promise.all([
          db.collection("booking_requests").where("clientId", "==", ptClientId).where("status", "==", "pending").get(),
          db.collection("booking_amendments").where("clientId", "==", ptClientId).where("status", "==", "pending").get(),
          db.collection("shifts").where("clientId", "==", ptClientId).where("status", "in", ["scheduled", "needs_replacement"]).get(),
          listClientInterviews(ptClientId).catch(() => [] as Awaited<ReturnType<typeof listClientInterviews>>),
          db.collection("carePlans").doc(ptClientId).get(),
          db.collection("shiftHours").where("clientId", "==", ptClientId).where("status", "==", "pending_client_review").get(),
          // The page's banner counts a caregiver COUNTER awaiting the family too.
          db.collection("shiftHours").where("clientId", "==", ptClientId).where("status", "==", "caregiver_counter_proposed").get(),
        ]);
        const ptItems: Array<Record<string, unknown>> = [];
        ptBrSnap.docs.forEach((d) => {
          const r = d.data();
          ptItems.push({ kind: "booking_request_pending", waitingOn: "care provider", page: "My Bookings > Requests", bookingRequestId: d.id, caregiverName: r.caregiverName ?? null, isResend: r.isResend === true, createdAt: r.createdAt ?? null });
        });
        ptAmSnap.docs.forEach((d) => {
          const a = d.data();
          ptItems.push({ kind: "visit_request_pending", waitingOn: "care provider", page: "My Bookings > Requests", amendmentId: d.id, bookingRequestId: a.bookingRequestId ?? null, caregiverName: a.caregiverName ?? null, startDate: a.startDate ?? null, createdAt: a.createdAt ?? null });
        });
        ptShiftSnap.docs.forEach((d) => {
          const sh = d.data();
          const base = { shiftId: d.id, date: sh.date ?? null, dayOfWeek: weekdayForDate(String(sh.date ?? "")), startTime: sh.startTime ?? null, endTime: sh.endTime ?? null, caregiverName: sh.caregiverName ?? null };
          if (sh.status === "needs_replacement") {
            // ClientVisitsPage: Find Replacement always; Skip only while no replacement request is out.
            ptItems.push({ kind: "visit_needs_replacement", waitingOn: "you", page: "My Bookings > Active Bookings", actions: sh.replacementRequestId ? ["find_replacement"] : ["find_replacement", "skip"], replacementRequestId: sh.replacementRequestId ?? null, ...base });
          } else if (sh.reschedulePendingDate && sh.rescheduledBy) {
            // ClientVisitsPage: a caregiver proposal shows Review (accept/decline); the family's own proposal waits on the caregiver.
            ptItems.push({ kind: "visit_reschedule_proposal", waitingOn: sh.rescheduledBy === "caregiver" ? "you" : "care provider", page: "My Bookings > Active Bookings", proposedDate: sh.reschedulePendingDate, proposedDayOfWeek: weekdayForDate(String(sh.reschedulePendingDate)), proposedStartTime: sh.reschedulePendingStartTime ?? null, proposedEndTime: sh.reschedulePendingEndTime ?? null, ...base });
          }
        });
        ptIvRows.forEach((iv) => {
          if (iv.rescheduleWaitingOn) ptItems.push({ kind: "interview_reschedule_proposal", waitingOn: iv.rescheduleWaitingOn, page: "Care Requests > Interviews", interviewId: iv.interviewId, caregiverName: iv.caregiverName, proposedTimeLocal: iv.reschedulePendingTimeLocal, actions: iv.actions });
          else if (iv.displayStatus === "pending") ptItems.push({ kind: "interview_request_pending", waitingOn: "care provider", page: "Care Requests > Interviews", interviewId: iv.interviewId, caregiverName: iv.caregiverName, scheduledTimeLocal: iv.scheduledTimeLocal });
        });
        if (ptCpSnap.exists && !ptCpSnap.data()?.carePlanReviewedAt) ptItems.push({ kind: "care_plan_review", waitingOn: "you", page: "Care Plan", actions: ["looks_good"] });
        {
          // Same rule as the page's "N shifts to review" banner: submissions awaiting
          // the family's review + counters awaiting their answer. A correction the
          // caregiver is sitting on (Correction Sent) is NOT counted — nothing to do.
          const tsDocs = new Map<string, Record<string, unknown>>();
          for (const d of [...ptTsSnap.docs, ...ptCounterSnap.docs]) tsDocs.set(d.id, d.data());
          const awaitingReview = [...tsDocs.values()].filter((r) => r.status === "pending_client_review").length;
          const countersToAnswer = [...tsDocs.values()].filter((r) => r.status === "caregiver_counter_proposed").length;
          if (tsDocs.size) ptItems.push({ kind: "timesheets_to_review", waitingOn: "you", page: "Payments > Timesheets", count: tsDocs.size, awaitingReview, countersToAnswer });
        }
        const waitingOnYou = ptItems.filter((i) => i.waitingOn === "you").length;
        return {
          success: true,
          total: ptItems.length,
          waitingOnYou,
          items: ptItems,
          summary: ptItems.length === 0 ? "Nothing pending" : `${waitingOnYou} item(s) waiting on the family, ${ptItems.length - waitingOnYou} waiting on a care provider`,
        };
      }

      default:
        break;
    }


    if (name === "get_care_plan") {
      const { clientId } = input as { clientId: string };
      if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
      // The Care Plan page as one read (agents/carePlanPage.ts).
      const page = await readCarePlanPage(clientId);
      if (page.recipients.length === 0 && page.emergencyContacts.length === 0 && !page.setupContact) {
        return { success: true, carePlan: null, ...page, message: "No care plan on file yet — the Care Plan page is empty." };
      }
      // carePlan (raw recipientPlans + the contacts the page shows) kept for older callers.
      const carePlan: Record<string, unknown> = {
        recipientPlans: Object.fromEntries(page.recipients.map((r) => [r.key, r.plan])),
        locationPool: page.locationPool,
        emergencyContacts: page.emergencyContacts,
        carePlanReviewedAt: page.reviewed,
      };
      return { success: true, carePlan, ...page };
    }

    if (name === "update_care_plan") {
      const { clientId, field, value, action, recipientFirstName } = input as {
        clientId: string; field: string; value: unknown; action: "set" | "append" | "remove"; recipientFirstName?: string;
      };
      const ALLOWED_FIELDS = ["careNeeds", "ageRange", "notes", "lifestyle", "careLocation", "emergencyContacts", "reviewed"];
      if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
      if (!ALLOWED_FIELDS.includes(field)) {
        return { success: false, error: `Field '${field}' is not on the Care Plan page. Sections: ${ALLOWED_FIELDS.join(", ")}` };
      }

      // "Looks good" — carePlanReviewedAt (+ the page's one-time wizard-contact migration).
      if (field === "reviewed") {
        const r = await confirmCarePlanReviewed(clientId);
        logAudit({ eventType: "senior_profile_updated", userId: clientId, data: { source: "mcp:update_care_plan", field } }).catch(() => {});
        return { success: true, updated: field, action: "set", ...r };
      }

      // Emergency Contacts card — care_plans/{uid}.emergencyContacts via the page's own service write.
      if (field === "emergencyContacts") {
        const page = await readCarePlanPage(clientId);
        const digits = (p: unknown) => String(p ?? "").replace(/\D/g, "");
        const norm = (c: Record<string, unknown>) => ({
          id: typeof c.id === "string" && c.id ? c.id : randomUUID(),
          name: String(c.name ?? "").trim(), relation: String(c.relation ?? c.relationship ?? "").trim(),
          phone: String(c.phone ?? "").replace(/[^\d+\-() ]/g, "").slice(0, 16), isPrimary: c.isPrimary === true,
        });
        let next = [...page.emergencyContacts];
        // One contact or a list of one: the model sent [{...}] with "append" and was told "The contact needs a name" twice
        // before a third try worked (founders' text test 2026-11-15). Either shape is accepted now.
        const items: Array<Record<string, unknown>> = (Array.isArray(value) ? value : [value ?? {}]) as Array<Record<string, unknown>>;
        if (action === "append") {
          for (const raw of items) {
            const c = norm((raw ?? {}) as Record<string, unknown>);
            if (!c.name) return toolError("INVALID_INPUT", "The contact needs a name");
            if (digits(c.phone).length < 10) return toolError("INVALID_INPUT", "Phone number must be at least 10 digits");
            if (next.length + (page.setupContact ? 1 : 0) >= 2) return toolError("INVALID_INPUT", "The Emergency Contacts card holds at most 2 contacts (including the signup contact) — remove or edit one instead");
            next.push(c);
          }
        } else if (action === "remove") {
          const before = next.length;
          next = next.filter((c) => !items.some((v) => (v?.id && c.id === v.id) || (!v?.id && v?.name && c.name.toLowerCase() === String(v.name).toLowerCase())));
          if (next.length === before) return toolError("NOT_FOUND", "No emergency contact matched — get_care_plan lists them");
        } else {
          if (!Array.isArray(value)) return toolError("INVALID_INPUT", "emergencyContacts set needs an array of contacts");
          next = (value as Array<Record<string, unknown>>).map(norm);
          if (next.some((c) => !c.name)) return toolError("INVALID_INPUT", "Every contact needs a name");
          if (next.some((c) => c.phone && digits(c.phone).length < 10)) return toolError("INVALID_INPUT", "Phone number must be at least 10 digits");
        }
        await saveEmergencyContacts(clientId, next);
        logAudit({ eventType: "senior_profile_updated", userId: clientId, data: { source: "mcp:update_care_plan", field, action } }).catch(() => {});
        return { success: true, updated: field, action, emergencyContacts: next };
      }

      // Everything else is a section of ONE recipient's plan (the page's saveSection).
      const res = await resolveRecipient(clientId, recipientFirstName);
      if (!res.ok) {
        // INVALID_INPUT, so a confirmed action that hits this tells the person what to fix instead of "I tried, but it
        // didn't go through" (live 2026-11-20: two recipients, the family got the generic failure after saying yes).
        return toolError("INVALID_INPUT",
          res.reason === "ambiguous"
            ? "This household has more than one care recipient — say which one (recipientFirstName) before I update this."
            : res.reason === "not_found"
              ? `I don't see a care recipient named "${recipientFirstName}" on the Care Plan page.`
              : "I don't have a care recipient on file yet to attach this to.");
      }
      const { recipient, page } = res;
      const plan = recipient.plan;

      if (field === "careNeeds") {
        const pills = (Array.isArray(value) ? value : [value]).map((v) => toCareType(String(v)));
        if (pills.some((p) => !p)) return toolError("INVALID_INPUT", `Care needs must be from the page's lists — senior care: ${CARE_TYPE_LABELS.join(", ")}; child care: ${CHILD_SERVICE_LABELS.join(", ")}`);
        // This person's OWN list only (their relationship decides it) — never the other list.
        const ownList = serviceListsForKinds([recipient.kind]).flatMap((l) => l.services as readonly string[]);
        const offList = (pills as string[]).filter((p) => !ownList.includes(p));
        if (offList.length) return toolError("INVALID_INPUT", `${recipient.name} is ${recipient.kind === "child" ? "a child" : "an adult"}, so their care needs come from the ${CARE_KIND_LABEL[recipient.kind].toLowerCase()} list: ${ownList.map(careServiceLabel).join(", ")}`);
        let careNeeds: string[];
        if (action === "append") careNeeds = Array.from(new Set([...plan.careNeeds, ...(pills as string[])]));
        else if (action === "remove") careNeeds = plan.careNeeds.filter((n) => !(pills as string[]).includes(n));
        else careNeeds = Array.from(new Set(pills as string[]));
        const careNeedDetails: Record<string, string[]> = {}; // no sub-tasks since 2026-10-04
        const updated = await savePlanSection(clientId, recipient, { careNeeds, careNeedDetails });
        logAudit({ eventType: "senior_profile_updated", userId: clientId, data: { source: "mcp:update_care_plan", field, action, recipient: recipient.key } }).catch(() => {});
        return { success: true, updated: field, action, recipient: recipient.name, careNeeds: updated.careNeeds };
      }

      // ONE stage per child (2026-10-18 late): a child's plan only — one name, never a number.
      if (field === "ageRange") {
        if (recipient.kind !== "child") return toolError("INVALID_INPUT", `${STAGE_HEADING} is for a child only — ${recipient.name} is an adult.`);
        const id = ageRangeFromWords(value);
        if (!id) return toolError("INVALID_INPUT", `${STAGE_HEADING} must be one of the page's chips: ${AGE_RANGES.map((a) => a.label).join(", ")}`);
        const updated = await savePlanSection(clientId, recipient, { ageRange: id });
        logAudit({ eventType: "senior_profile_updated", userId: clientId, data: { source: "mcp:update_care_plan", field, recipient: recipient.key } }).catch(() => {});
        return { success: true, updated: field, action: "set", recipient: recipient.name, ageRange: ageRangeLabel(updated.ageRange ?? id) };
      }

      if (field === "notes") {
        if (isMedicationInstruction(value)) return { success: false, error: MEDICATION_INSTRUCTION_MESSAGE, sayVerbatim: true };
        const updated = await savePlanSection(clientId, recipient, { notes: String(value ?? "").trim() });
        logAudit({ eventType: "senior_profile_updated", userId: clientId, data: { source: "mcp:update_care_plan", field, recipient: recipient.key } }).catch(() => {});
        return { success: true, updated: field, action: "set", recipient: recipient.name, notes: updated.notes };
      }

      if (field === "lifestyle") {
        if (typeof value !== "object" || value === null || Array.isArray(value)) return toolError("INVALID_INPUT", "lifestyle requires an object of the fields to change");
        const updated = await savePlanSection(clientId, recipient, { lifestyle: { ...plan.lifestyle, ...(value as Record<string, unknown>) } as typeof plan.lifestyle });
        logAudit({ eventType: "senior_profile_updated", userId: clientId, data: { source: "mcp:update_care_plan", field, recipient: recipient.key } }).catch(() => {});
        return { success: true, updated: field, action: "set", recipient: recipient.name, lifestyle: updated.lifestyle };
      }

      // careLocation
      const loc = value as { street?: string; city?: string; state?: string; zipCode?: string } | undefined;
      if (!loc?.street?.trim()) return toolError("INVALID_INPUT", "careLocation needs a street address (the page requires one)");
      const placed = await setRecipientLocation(clientId, recipient, page, loc);
      logAudit({ eventType: "senior_profile_updated", userId: clientId, data: { source: "mcp:update_care_plan", field, recipient: recipient.key } }).catch(() => {});
      return { success: true, updated: field, action: "set", recipient: recipient.name, location: placed.location, addedToPool: placed.addedToPool };
    }

    // ── New write tools ────────────────────────────────────────────────────────

    if (name === "update_caregiver_profile") {
      const { caregiverId, hourlyRate, rateFor2Seniors, rateFor3PlusSeniors, yearsExperience, maxClients, languages, jobType, serviceRadius, bio, phone: actingPhone, requestPhoneChange, city, gender, street, zipCode, state } = input as Record<string, unknown>;
      if (!caregiverId || !actingPhone) return toolError("INVALID_INPUT", "caregiverId and phone are required");
      const caregiverRef = db.collection("caregivers").doc(caregiverId as string);
      const caregiverSnap = await caregiverRef.get();
      if (!caregiverSnap.exists) return toolError("NOT_FOUND", "Care Provider not found");
      // 2026-09-13 live incident: this used to read caregivers/{uid}.phone
      // directly, a field that never exists under the unified identity model
      // (real phone lives on users/{uid}.phone) — ownerPhone was always
      // undefined, so this check rejected EVERY caregiver unconditionally.
      const ownerPhone = await resolveCaregiverPhone(caregiverId as string);
      if (!ownerPhone || ownerPhone !== actingPhone) {
        return toolError("PERMISSION_DENIED", "You can only update your own care provider profile");
      }
      if (requestPhoneChange === true) {
        const d = caregiverSnap.data() ?? {};
        const authEmail = await (async () => { try { return (await admin.auth().getUser(caregiverId as string))?.email?.trim(); } catch { return undefined; } })();
        const email = (d.email as string | undefined)?.trim() || authEmail;
        if (!email) {
          return {
            success: false,
            noEmailOnFile: true,
            guidance: "This account has no email on file, so there's no way to send a verification link. Ask them to set a recovery email first, then try again.",
          };
        }
        {
          // An unconfirmed recovery email proves nothing, so it is never used to
          // verify a phone change (the site's page says the same and offers Resend).
          const { isEmailVerified } = await import("../accountRecovery");
          if (!isEmailVerified(d)) {
            return {
              success: false,
              emailUnverified: true,
              guidance: "Their recovery email hasn't been confirmed yet, so it can't be used to verify a phone change. Offer to resend the confirmation link (request_email_change with resend:true); once they tap it, the phone change can go ahead.",
            };
          }
        }
        const name = ((d.firstName || d.name || "there") as string).split(" ")[0];
        const { requestPhoneChangeForAccount } = await import("../accountRecovery");
        await requestPhoneChangeForAccount({ uid: caregiverId as string, role: "caregiver", name }, email);
        logAudit({ eventType: "profile_updated", userId: caregiverId as string, data: { source: "mcp:update_caregiver_profile:phone" } }).catch(() => {});
        return { success: true, sentTo: email };
      }
      if (bio && typeof bio === "string" && bio.length > 2500) return toolError("INVALID_INPUT", "bio must be 2500 characters or fewer");
      if (bio && typeof bio === "string" && containsContactDetails(bio)) return { success: false, error: CONTACT_DETAILS_MESSAGE, sayVerbatim: true };
      // The rate is the caregiver's to set (founder 2026-10-04): the 1-person rate is more than $0,
      // 2 / 3+ people may be 0 (not offered). No floor, no ceiling — same as the wizard and the page.
      const { RATE_RULE_TEXT, toExperienceBucket, toServiceRadius } = await import("../agents/onboardingContract");
      for (const [key, v] of [["hourlyRate", hourlyRate], ["rateFor2Seniors", rateFor2Seniors], ["rateFor3PlusSeniors", rateFor3PlusSeniors]] as const) {
        if (v == null) continue;
        const rate = Number(v);
        if (!Number.isFinite(rate) || rate < 0 || (key === "hourlyRate" && rate <= 0)) {
          return toolError("INVALID_INPUT", key === "hourlyRate" ? RATE_RULE_TEXT : `${key} must be 0 (not offered) or a positive amount`);
        }
      }
      const patch: Record<string, unknown> = { updatedAt: nowIso };
      if (hourlyRate          != null) patch.hourlyRate          = Number(hourlyRate);
      if (rateFor2Seniors     != null) patch.rateFor2Seniors     = Number(rateFor2Seniors);
      if (rateFor3PlusSeniors != null) patch.rateFor3PlusSeniors = Number(rateFor3PlusSeniors);
      if (yearsExperience != null) {
        const bucket = toExperienceBucket(yearsExperience);
        if (!bucket) return toolError("INVALID_INPUT", "yearsExperience must be one of the page's buckets (< 1 year, 1-2 years, 3-5 years, 5-10 years, 10+ years)");
        patch.yearsExperience = bucket; patch.experience = bucket; // the page writes both
      }
      if (maxClients != null) {
        const { MAX_CLIENTS_OPTIONS } = await import("../agents/caregiverMyProfile");
        if (!MAX_CLIENTS_OPTIONS.includes(String(maxClients))) return toolError("INVALID_INPUT", `maxClients must be one of: ${MAX_CLIENTS_OPTIONS.join(", ")}`);
        patch.maxClients = String(maxClients);
      }
      if (languages != null) {
        const { LANGUAGE_OPTIONS } = await import("../agents/caregiverMyProfile");
        const list = (Array.isArray(languages) ? languages : [languages]).map((l) => LANGUAGE_OPTIONS.find((o) => o.toLowerCase() === String(l).trim().toLowerCase()));
        if (!list.length || list.some((l) => !l)) return toolError("INVALID_INPUT", `languages must come from the page's list: ${LANGUAGE_OPTIONS.join(", ")}`);
        patch.languages = LANGUAGE_OPTIONS.filter((o) => list.includes(o));
      }
      if (jobType != null) {
        const { JOB_TYPE_OPTIONS } = await import("../agents/caregiverMyProfile");
        const id = JOB_TYPE_OPTIONS.find((j) => j.id === String(jobType).trim().toLowerCase().replace(/[\s_]+/g, "-"))?.id;
        if (!id) return toolError("INVALID_INPUT", "jobType must be occasional, part-time or full-time");
        patch.jobTypes = [id]; // the page's single-choice pills, stored as a one-element array
      }
      if (serviceRadius != null) {
        const r = toServiceRadius(serviceRadius);
        if (!r) return toolError("INVALID_INPUT", "serviceRadius must be 5, 10, 15, 25 or 50 miles");
        patch.serviceRadius = r;
      }
      if (bio                != null) patch.bio                = bio;
      // Account Settings › Gender (the page's four options) and Address (the page's
      // saveAddress: street / zipCode / city / state + the "City, ST" location label;
      // lat/lng follow from the geocodeCaregiverDoc trigger on any address change).
      if (gender != null) {
        const { GENDER_OPTIONS } = await import("../agents/caregiverSettings");
        if (!GENDER_OPTIONS.includes(String(gender))) return toolError("INVALID_INPUT", `gender must be one of: ${GENDER_OPTIONS.join(", ")}`);
        patch.gender = String(gender);
      }
      const addr: Record<string, string> = {};
      if (street  != null) addr.street  = String(street).trim();
      if (zipCode != null) {
        if (!/^\d{5}$/.test(String(zipCode).trim())) return toolError("INVALID_INPUT", "zipCode must be 5 digits");
        addr.zipCode = String(zipCode).trim();
      }
      if (city    != null) addr.city    = String(city).trim();
      if (state   != null) addr.state   = String(state).trim().toUpperCase();
      if (Object.keys(addr).length) {
        if (addr.zipCode && (!addr.city || !addr.state)) {
          const { lookupZipPlace } = await import("../utils/geocode");
          const place = await lookupZipPlace(addr.zipCode).catch(() => null);
          if (place?.city && !addr.city) addr.city = place.city;
          if (place?.state && !addr.state) addr.state = place.state;
        }
        const existing = (caregiverSnap.data() ?? {}) as Record<string, unknown>;
        const cityNow = addr.city ?? (existing.city as string | undefined);
        const stateNow = addr.state ?? (existing.state as string | undefined);
        addr.location = cityNow && stateNow ? `${cityNow}, ${stateNow}` : (cityNow ?? "");
        Object.assign(patch, addr);
      }
      if (Object.keys(patch).length === 1) return toolError("INVALID_INPUT", "At least one field to update is required");
      await caregiverRef.set(patch, { merge: true });
      logAudit({ eventType: "profile_updated", userId: caregiverId as string, data: { source: "mcp:update_caregiver_profile", fields: Object.keys(patch).filter(k => k !== "updatedAt") } }).catch(() => {});
      const updatedKeys = Object.keys(patch).filter(k => k !== "updatedAt");
      const saved: Record<string, unknown> = {}; for (const k of updatedKeys) saved[k] = patch[k];
      return {
        success: true, updated: updatedKeys, saved,
        // Live 2026-10-07: the model's own wording after a rate change drifted into family-side talk.
        instruction: "Confirm in ONE short line exactly what was saved, in the care provider's own terms (rates: 'Done — 1 person $15/hr, 2 people $35/hr, 3+ people $44/hr.'). It is their own profile: say nothing about other care providers, confirmations or references.",
      };
    }

    if (name === "pause_account") {
      const { caregiverId, until, phone: actingPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      if (!until || typeof until !== "string") return toolError("INVALID_INPUT", "until is required ('YYYY-MM-DD' or 'indefinite')");
      const snap = await db.collection("caregivers").doc(caregiverId as string).get();
      if (!snap.exists) return toolError("NOT_FOUND", "Care Provider not found");
      // Ownership: the acting phone must own this caregiver doc. Fail CLOSED unless
      // BOTH phones exist and match — a missing/empty ownerPhone must not bypass the
      // check, and we do NOT trust a model-supplied caregiverId alone.
      // 2026-09-13 live incident: this used to read caregivers/{uid}.phone
      // directly, which never exists under the unified identity model — that
      // made ownerPhone always undefined, unconditionally rejecting every
      // caregiver regardless of who was asking.
      const ownerPhone = await resolveCaregiverPhone(caregiverId as string);
      if (!actingPhone || !ownerPhone || ownerPhone !== actingPhone) {
        return toolError("PERMISSION_DENIED", "You can only pause your own account");
      }
      await pauseCaregiver(caregiverId as string, until);
      logAudit({ eventType: "profile_updated", userId: caregiverId as string, data: { source: "mcp:pause_account", until } }).catch(() => {});
      return { success: true, paused: true, until };
    }

    if (name === "reactivate_account") {
      const { caregiverId, phone: actingPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const snap = await db.collection("caregivers").doc(caregiverId as string).get();
      if (!snap.exists) return toolError("NOT_FOUND", "Care Provider not found");
      // Fail CLOSED unless BOTH phones exist and match (see pause_account above).
      // 2026-09-13: reads via resolveCaregiverPhone, not caregivers/{uid}.phone
      // directly — see pause_account's comment for why the old read always failed.
      const ownerPhone = await resolveCaregiverPhone(caregiverId as string);
      if (!actingPhone || !ownerPhone || ownerPhone !== actingPhone) {
        return toolError("PERMISSION_DENIED", "You can only reactivate your own account");
      }
      await reactivateCaregiver(caregiverId as string);
      logAudit({ eventType: "profile_updated", userId: caregiverId as string, data: { source: "mcp:reactivate_account" } }).catch(() => {});
      return { success: true, reactivated: true };
    }

    if (name === "start_review_flow") {
      // The site's Leave a Review modal in text (agents/reviewFlow.ts). Replaced
      // submit_review (2026-09-19), which looked visits up in the legacy
      // `appointments` collection and wrote an Evia-only document shape.
      const { clientId, caregiverId, rating, phone } = input as Record<string, unknown>;
      if (!clientId || !caregiverId) return toolError("INVALID_INPUT", "clientId and caregiverId are required");
      if (!phone) return toolError("INVALID_INPUT", "phone is required (auto-injected from session)");
      const rvSessSnap = await db.collection("agent_sessions").doc(phone as string).get();
      const rvSession = rvSessSnap.data();
      const rvChatId = rvSession?.chatId as string | undefined;
      if (!rvChatId || !rvSession) return toolError("NOT_FOUND", "No active conversation to start the review in");
      const { startReviewFlow } = await import("../agents/reviewFlow");
      const rvResult = await startReviewFlow(phone as string, rvChatId, rvSession as any, {
        caregiverId: caregiverId as string,
        ...(Number.isInteger(rating) ? { rating: rating as number } : {}),
      });
      logAudit({ eventType: "review_submitted", userId: clientId as string, data: { source: "mcp:start_review_flow", caregiverId, started: rvResult.started, reason: rvResult.reason ?? null } }).catch(() => {});
      if (!rvResult.started) {
        return { success: false, reason: rvResult.reason ?? "failed_to_start", instruction: "The family has already been told why the review can't start (or that they already reviewed this care provider) — do not repeat or add anything else this turn." };
      }
      return { success: true, instruction: "This tool already texted the family the first review question. Send NOTHING else this turn." };
    }

    if (name === "set_subscription_status") {
      const { clientId, action: subAction } = input as Record<string, unknown>;
      if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
      if (subAction !== "cancel" && subAction !== "reactivate") {
        return toolError("INVALID_INPUT", "action must be 'cancel' or 'reactivate'");
      }
      if (subAction === "cancel") {
        // 2026-08-31 (Membership page audit): calls the SAME shared function
        // the website's v1-cancelSubscription callable calls, instead of a
        // separate reimplementation of the identical Stripe lookup+update. Also
        // stopped writing users/{uid}.subscriptionStatus:"canceling" — that
        // field is never touched by the real subscription lifecycle (the
        // customer.subscription.updated webhook writes membershipStatus, not
        // subscriptionStatus), so the write was actively wrong, not just dead,
        // and left Evia's own ambient context stuck saying "canceling" forever.
        // Matches the website exactly: write nothing directly, the webhook is
        // the single source of truth either way.
        const { cancelSubscriptionForUser } = await import("../stripe");
        let result;
        try {
          result = await cancelSubscriptionForUser(clientId as string);
        } catch (err) {
          if (err instanceof Error && err.message === "No active subscription found") {
            return toolError("NOT_FOUND", err.message);
          }
          throw err;
        }
        logAudit({ eventType: "subscription_cancelled", userId: clientId as string, data: { source: "mcp:set_subscription_status", subId: result.subId, periodEnd: result.periodEnd } }).catch(() => {});
        return { success: true, ...result };
      }
      const { reactivateSubscriptionForUser } = await import("../stripe");
      let result;
      try {
        result = await reactivateSubscriptionForUser(clientId as string);
      } catch (err) {
        if (err instanceof Error && err.message === "No canceled subscription found") {
          return toolError("NOT_FOUND", "No subscription found to reactivate");
        }
        throw err;
      }
      logAudit({ eventType: "subscription_reactivated", userId: clientId as string, data: { source: "mcp:set_subscription_status" } }).catch(() => {});
      return { success: true, ...result };
    }

    if (name === "create_senior_profile") {
      const { clientId, name: fullName, firstName, lastName, relationship, careNeeds, notes, location, ageRange, ageRanges, careKind } = input as Record<string, unknown>;
      if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
      const [fromFullFirst, ...fromFullRest] = String(fullName ?? "").trim().split(/\s+/).filter(Boolean);
      const first = String(firstName ?? fromFullFirst ?? "").trim();
      const last = String(lastName ?? fromFullRest.join(" ") ?? "").trim();
      const loc = (location && typeof location === "object" ? location : {}) as Record<string, unknown>;
      if (isMedicationInstruction(notes)) return { success: false, error: MEDICATION_INSTRUCTION_MESSAGE, sayVerbatim: true };
      const r = await addRecipient(clientId as string, {
        firstName: first, lastName: last, relationship: String(relationship ?? ""),
        careKind,
        careNeeds: Array.isArray(careNeeds) ? (careNeeds as string[]) : [],
        ageRange, ageRanges,
        notes: typeof notes === "string" ? notes : "",
        location: { street: String(loc.street ?? ""), city: String(loc.city ?? ""), state: String(loc.state ?? ""), zipCode: String(loc.zipCode ?? "") },
      });
      if (!r.ok) return toolError("INVALID_INPUT", r.message);
      logAudit({ eventType: "senior_profile_created", userId: clientId as string, data: { source: "mcp:create_senior_profile", key: r.key } }).catch(() => {});
      return { success: true, key: r.key, name: r.name, message: `Added ${r.name} to the Care Plan.` };
    }

    if (name === "remove_care_recipient") {
      const { clientId, recipientFirstName } = input as Record<string, unknown>;
      if (!clientId || !recipientFirstName) return toolError("INVALID_INPUT", "clientId and recipientFirstName are required");
      const r = await removeRecipient(clientId as string, String(recipientFirstName));
      if (!r.ok) return toolError(r.code, r.message);
      logAudit({ eventType: "senior_profile_archived", userId: clientId as string, data: { source: "mcp:remove_care_recipient", recipientFirstName } }).catch(() => {});
      return { success: true, removed: r.removed };
    }

    if (name === "set_recipient_photo") {
      // The Care Plan page's recipient avatar (CarePlan.tsx handleRecipientPhotoUpload):
      // same storage folder, same roster field. Over text the "file" is the photo the
      // family attached, which the inbound media handler already stored.
      const { clientId, recipientFirstName, photoUrl, phone } = input as Record<string, unknown>;
      if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
      let sourceUrl = typeof photoUrl === "string" && photoUrl ? photoUrl : "";
      if (!sourceUrl && typeof phone === "string" && phone) {
        const sess = (await db.collection("agent_sessions").doc(phone).get()).data();
        const last = sess?.lastSharedMedia as { url?: string; kind?: string } | undefined;
        if (last?.kind === "image" && last.url) sourceUrl = last.url;
      }
      if (!sourceUrl) {
        return toolError("INVALID_INPUT", `No photo to save. Ask the family to attach the photo here in the conversation — or, if photos don't come through on their phone, send them the Care Plan page to upload it: ${getAppUrl()}/client/care-plan`);
      }
      const { setRecipientPhoto } = await import("../agents/carePlanPage");
      const r = await setRecipientPhoto(clientId as string, { firstName: typeof recipientFirstName === "string" ? recipientFirstName : undefined, sourceUrl });
      if (!r.ok) return toolError(r.code, r.message + (r.options?.length ? ` Options: ${r.options.join(", ")}.` : ""));
      logAudit({ eventType: "senior_profile_updated", userId: clientId as string, data: { source: "mcp:set_recipient_photo", recipient: r.recipient.firstName } }).catch(() => {});
      return { success: true, recipient: r.recipient.name, photoURL: r.photoURL, instruction: "Tell the family the photo is saved on the Care Plan for that recipient — one short line." };
    }






    if (name === "create_job_post") {
      const {
        clientId, title, notes, careTypes, frequency, days, timeOfDay, hourlyRate, streetAddress,
        zipCode, startDate, endDate, careLevel, minHoursPerWeek, caregiversNeeded, careRecipients,
      } = input as Record<string, unknown>;
      // The page's "New Request" button runs gate('booking') (PostsPage.tsx / ClientDashboard.tsx).
      if (clientId) {
        const jpGateError = await checkClientAccessGate(clientId as string, "booking", { phone: (input as Record<string, unknown>).phone });
        if (jpGateError) return jpGateError;
      }
      // 2026-09-07: title/notes brought up to full parity with the website's
      // required 'Job title' (10-80 chars) and 'Details' (50-JOB_DESCRIPTION_MAX_CHARS chars)
      // fields — this tool previously had no way to collect either at all, so
      // every SMS-posted job got a generic auto-title and no description.
      // hourlyRate is now genuinely optional (omit for a flexible rate,
      // matching the website's "rate flexible" toggle) — buildWebJobPostDoc
      // already derives rateFlexible from a missing/zero rate on its own.
      if (!clientId || typeof title !== "string" || title.trim().length < 10 || title.trim().length > 80) {
        return toolError("INVALID_INPUT", "title is required, 10-80 characters");
      }
      if (typeof notes !== "string" || notes.trim().length < 50 || notes.trim().length > JOB_DESCRIPTION_MAX_CHARS) {
        return toolError("INVALID_INPUT", `notes (job description) is required, 50-${JOB_DESCRIPTION_MAX_CHARS} characters`);
      }
      if (isMedicationInstruction(notes)) return { success: false, error: MEDICATION_INSTRUCTION_MESSAGE, sayVerbatim: true };
      if (!Array.isArray(careTypes) || careTypes.length === 0 || !zipCode) {
        return toolError("INVALID_INPUT", "clientId, careTypes (non-empty), and zipCode are required");
      }
      const daysArr = Array.isArray(days) ? (days as string[]) : [];
      const todArr  = Array.isArray(timeOfDay) ? (timeOfDay as string[]) : [];
      // Same rule as onboarding's save_onboarding_field: zip is the source of
      // truth for city/state — the model is never asked or trusted to extract
      // a city from free text.
      const { lookupZipPlace } = await import("../utils/geocode");
      const place = await lookupZipPlace(zipCode as string);
      // The post's point = the site's rule (jobPostCoords.ts): the Care Plan
      // location's street-level coords, else the street geocoded now, else the
      // ZIP centroid — the street itself never lands on job_posts.
      const { resolveJobPostPoint } = await import("../agents/jobPostCoords");
      const poolSnap = await db.collection("carePlans").doc(clientId as string).get().catch(() => null);
      const point = await resolveJobPostPoint(poolSnap?.data()?.locationPool, {
        street: typeof streetAddress === "string" ? streetAddress : undefined,
        city: place?.city, state: place?.state, zipCode: zipCode as string,
      }).catch(() => null)
        ?? (typeof place?.lat === "number" && typeof place?.lng === "number" ? { lat: place.lat, lng: place.lng, geoPrecision: "zip" as const } : null);
      const ref = db.collection("job_posts").doc();
      // Web JobPost contract via the shared builder — the caregiver Job Board
      // renders title/location-string/rate; the old hand-rolled shape here
      // (summary + location OBJECT) rendered blank and could crash the board.
      const { buildWebJobPostDoc, mirrorJobPostRecipientsToWeb } = await import("../agents/jobPostContract");
      await ref.set(buildWebJobPostDoc({
        clientId:      clientId as string,
        source:        "cara_sms",
        title:         (title as string).trim(),
        description:   (notes as string).trim(),
        careTypes:     careTypes as string[],
        startDate:     (startDate ?? undefined) as string | undefined,
        endDate:       (endDate ?? undefined) as string | undefined,
        frequency:     (frequency ?? undefined) as string | undefined,
        days:          daysArr,
        timeOfDay:     todArr,
        hourlyRate:    hourlyRate as number | string | undefined,
        zipCode:       zipCode as string,
        city:          place?.city,
        state:         place?.state,
        lat:           point?.lat,
        lng:           point?.lng,
        geoPrecision:  point?.geoPrecision,
        careLevel:     (careLevel ?? undefined) as string | undefined,
        minHoursPerWeek: typeof minHoursPerWeek === "number" ? minHoursPerWeek : undefined,
        caregiversNeeded: typeof caregiversNeeded === "number" ? Math.min(4, Math.max(1, caregiversNeeded)) : undefined,
        recipientsCount: Array.isArray(careRecipients) ? Math.min(4, Math.max(1, careRecipients.length)) : undefined,
        intakeId:      ref.id,
      }));
      // Matches PostJobFlow.tsx's own post-submit mirror exactly (job_postings
      // roster + carePlans.recipientPlans/locationPool). Runs for EVERY
      // recipient this job covers, not just new ones — mirrorJobPostRecipientsToWeb
      // already safely no-ops the roster write for someone who matches the
      // existing primary recipient, while still syncing their care plan
      // (careNeeds/notes) to this job post. Before 2026-09-07
      // this only ran when careRecipients held a brand-new person, so an
      // existing-only recipient's care plan (and Notes) never got this job
      // post's details at all.
      if (Array.isArray(careRecipients) && careRecipients.length > 0) {
        await mirrorJobPostRecipientsToWeb({
          uid:             clientId as string,
          careRecipients:  careRecipients as { firstName: string; lastName?: string; relationship?: string }[],
          careTypes:       careTypes as string[],
          description:     (notes as string).trim(),
          streetAddress:   (streetAddress ?? undefined) as string | undefined,
          city:            place?.city,
          state:           place?.state,
          zipCode:         zipCode as string,
          point,
        }).catch(() => {});
      }
      logAudit({ eventType: "job_post_created", userId: clientId as string, data: { source: "mcp:create_job_post", jobId: ref.id } }).catch(() => {});
      return { success: true, jobId: ref.id, message: "Your job is posted — care providers nearby will see it." };
    }



    if (name === "respond_to_job_application") {
      const { applicationId, clientId, decision, preferredDate, preferredTime, interviewType } = input as Record<string, unknown>;
      if (!applicationId || !clientId || !decision) return toolError("INVALID_INPUT", "applicationId, clientId, and decision are required");
      const appSnap2 = await db.collection("job_applications").doc(applicationId as string).get();
      if (!appSnap2.exists) return toolError("NOT_FOUND", "Application not found");
      const app = appSnap2.data()!;
      if (app.clientId !== clientId) return toolError("PERMISSION_DENIED", "Application does not belong to this client");
      if (app.status !== "pending") return toolError("INVALID_INPUT", `Application already decided: ${app.status}`);

      if (decision === "accept") {
        // The website has NO direct "accept this applicant" action at all —
        // the only path from "applied" to "hired" is schedule an interview →
        // interview completes → the client sends a booking (PostsPage.tsx's
        // handleSendBooking, which is the only place job_applications.status
        // ever becomes 'accepted', and the only place a job_posts doc closes).
        // This used to jump straight to "filled" + reject every other
        // applicant, copying a website hook (useJobApplications.ts's
        // acceptApplication) that is DEAD CODE — defined but never called
        // from any live component, confirmed via a full-codebase grep. Fixed
        // to do what accepting an applicant actually maps to on the live
        // site: requesting an interview with them.
        if (!preferredDate || !preferredTime) {
          return toolError("INVALID_INPUT", "preferredDate and preferredTime are required to accept an applicant — accepting means requesting an interview with them, the only path the website has from applied to hired");
        }
        const gateError = await checkClientAccessGate(clientId as string, "interview", { phone: (input as Record<string, unknown>).phone });
        if (gateError) return gateError;
        return createVideoInterviewRequestForTool({
          clientId: clientId as string, caregiverId: app.caregiverId as string,
          applicationId: applicationId as string,
          // The application already IS for a specific job — link it
          // automatically rather than making the model re-supply an id it
          // has no independent reason to already know.
          jobId: app.jobId as string | undefined,
          notes: input.notes as string | undefined,
          phone: input.phone as string | undefined,
          preferredDate: preferredDate as string, preferredTime: preferredTime as string,
          interviewType: interviewType as string | undefined,
          // caregiverId here is app.caregiverId — pulled straight from the
          // specific application doc being processed, not a name the model
          // picked off a list. No confirm-the-name checkpoint needed.
          skipConfirmationGate: true,
        });
      }

      // The website's Decline button (PostsPage.tsx handleDeclineApplicant),
      // exactly: status 'rejected' + declinedAt, and NOTHING sent to the
      // caregiver — they see "Application Rejected" on their Job Board. The
      // Evia-only "the family went with another caregiver" text was removed
      // 2026-09-16 (founder's call: match the site; a decline notification,
      // if ever wanted, belongs on the application trigger for both channels).
      await appSnap2.ref.update({ status: "rejected", declinedAt: admin.firestore.FieldValue.serverTimestamp() });
      logAudit({ eventType: "job_application_responded", userId: clientId as string, data: { source: "mcp:respond_to_job_application", applicationId, decision } }).catch(() => {});
      return { success: true, decision, applicationId };
    }

    if (name === "submit_interview_feedback") {
      const { interviewId, clientId, fitLevel, notes: fbNotes } = input as Record<string, unknown>;
      if (!interviewId || !clientId || !fitLevel) return toolError("INVALID_INPUT", "interviewId, clientId, and fitLevel are required");
      const ivSnap = await db.collection("video_interviews").doc(interviewId as string).get();
      if (!ivSnap.exists) return toolError("NOT_FOUND", "Interview not found");
      const iv = ivSnap.data()!;
      if (iv.clientId !== clientId) return toolError("PERMISSION_DENIED", "Interview does not belong to this client");
      // Only "strong"/"no" are terminal (matches shouldNudgeInterviewFeedback's
      // own terminal check in interviewFeedbackNudge.ts) — a prior "maybe"
      // means the family was still deciding, not done deciding. Blocking here
      // unconditionally used to permanently lock out the real answer once it
      // finally came in: the feedback nudge keeps re-asking after "maybe" for
      // exactly this reason, but this guard rejected every one of those
      // replies with "already submitted," so the decision could never
      // actually be recorded. Found 2026-09-13 while confirming the nudge's
      // own fix (same date) was reachable end-to-end.
      if (iv.feedbackSubmitted === true && (iv.fitLevel === "strong" || iv.fitLevel === "no")) {
        return toolError("INVALID_INPUT", "Feedback already submitted for this interview");
      }
      const ivUpdate: Record<string, unknown> = { fitLevel, clientNotes: fbNotes ?? "", feedbackSubmitted: true, feedbackAt: nowIso };
      // Matches the website's "Mark as Completed" — done automatically here
      // since giving a fit decision IS confirming the interview happened, in
      // one conversational turn instead of two separate button clicks.
      if (iv.status !== "completed") {
        // Same rule as the page: a fit decision comes after "Mark as Completed",
        // which only appears once the interview time has passed.
        if (typeof iv.scheduledTime === "string" && parseScheduledTimeMs(iv.scheduledTime) > Date.now()) {
          return toolError("INVALID_INPUT", `That interview hasn't happened yet (${formatInterviewTime(parseScheduledTimeMs(iv.scheduledTime))}) — a fit decision comes after it`);
        }
        // Same write as the site's Mark as Completed (a server timestamp, not an ISO string) — 2026-09-27.
        ivUpdate.status = "completed"; ivUpdate.completedAt = admin.firestore.FieldValue.serverTimestamp();
      }
      if (fitLevel === "strong") {
        // NOTE: this only records the decision (hire_decisions) — it does
        // NOT create a bookable record. There is no "hire_requests"
        // collection (removed 2026-09-13, was a dead end with no reader
        // that ever turned it into a real booking, plus dormant trigger
        // code that would have bypassed booking_requests entirely if ever
        // activated). The ONLY way this booking actually happens is the
        // scripted booking flow's Send Booking write (bookingSend.ts), the
        // same booking_requests doc the website's own button creates —
        // bookingFollowupNudge.ts follows up if the family stalls after this.
        //
        // Deliberately does NOT message the caregiver here (2026-09-13,
        // confirmed against the site): the site's own "strong fit"/hire
        // step has no caregiver-facing side effect at all — the caregiver
        // hears nothing until the real booking_requests doc is written
        // (its own Cloud Function trigger, onBookingRequestWrite, is what
        // notifies them). Messaging the caregiver at this earlier, no-
        // schedule-no-rate-yet stage would tell them something is coming
        // before there's an actual booking on the table.
        await db.collection("hire_decisions").add({ clientId, clientName: iv.clientName ?? "", caregiverId: iv.caregiverId, caregiverName: iv.caregiverName ?? "", decision: "hire", createdAt: nowIso }).catch(() => {});
      } else if (fitLevel === "no") {
        // Matches the website's "Not Selected" exactly: video_interviews →
        // 'declined' (declinedBy:'client') + a hire_decisions record.
        ivUpdate.status = "declined";
        ivUpdate.declinedBy = "client";
        await db.collection("hire_decisions").add({ clientId, clientName: iv.clientName ?? "", caregiverId: iv.caregiverId, caregiverName: iv.caregiverName ?? "", decision: "decline", createdAt: nowIso }).catch(() => {});
      }
      await ivSnap.ref.update(ivUpdate);
      logAudit({ eventType: "interview_feedback_submitted", userId: clientId as string, data: { source: "mcp:submit_interview_feedback", interviewId, fitLevel } }).catch(() => {});
      return { success: true, fitLevel };
    }

    if (name === "complete_interview") {
      const { interviewId, clientId } = input as Record<string, unknown>;
      if (!interviewId || !clientId) return toolError("INVALID_INPUT", "interviewId and clientId are required");
      const ivSnap = await db.collection("video_interviews").doc(interviewId as string).get();
      if (!ivSnap.exists) return toolError("NOT_FOUND", "Interview not found");
      const iv = ivSnap.data()!;
      if (iv.clientId !== clientId) return toolError("PERMISSION_DENIED", "Interview does not belong to this client");
      if (iv.status === "completed") return { success: true, alreadyCompleted: true, interviewId, caregiverName: iv.caregiverName ?? null };
      if (!["accepted", "confirmed"].includes(iv.status as string)) {
        return toolError("INVALID_INPUT", `Cannot complete an interview that hasn't been confirmed yet (status: ${iv.status})`);
      }
      // The page's "Mark as Completed" button appears only once the scheduled
      // time has passed — an interview can't be completed before it happens.
      if (typeof iv.scheduledTime === "string" && parseScheduledTimeMs(iv.scheduledTime) > Date.now()) {
        return toolError("INVALID_INPUT", `That interview hasn't happened yet (${formatInterviewTime(parseScheduledTimeMs(iv.scheduledTime))}) — it can be marked completed after that time`);
      }
      // Terminal status — clear any leftover reschedule proposal, exactly as
      // the site's handleMarkInterviewComplete does (2026-09-16).
      await ivSnap.ref.update({
        status: "completed", completedAt: admin.firestore.FieldValue.serverTimestamp(), // the site's exact write
        reschedulePendingTime: admin.firestore.FieldValue.delete(),
        rescheduledBy:         admin.firestore.FieldValue.delete(),
      });
      logAudit({ eventType: "interview_completed", userId: clientId as string, data: { source: "mcp:complete_interview", interviewId } }).catch(() => {});
      return { success: true, interviewId, caregiverName: iv.caregiverName ?? null };
    }


    if (name === "review_shift_hours") {
      return runActionNativeMcpWrite(name, input, async () => {
      // The Timesheets review modal, exactly: the SAME server function the
      // website's v1-reviewShiftHours callable runs (billing/reviewShiftHours.ts
      // reviewShiftHoursAs) — approve / propose_correction / accept_counter /
      // escalate with its guards, writes and notifications. Nothing Evia-only.
      const { clientId, appointmentId, action, proposedStartTime, proposedEndTime, proposalReason, lineItems } = input as Record<string, unknown>;
      if (!clientId || !appointmentId || !action) return toolError("INVALID_INPUT", "clientId, appointmentId, and action are required");
      if (!["approve", "propose_correction", "accept_counter", "escalate"].includes(action as string)) {
        return toolError("INVALID_INPUT", "action must be approve, propose_correction, accept_counter, or escalate");
      }
      if (action === "propose_correction" && (!proposedStartTime || !proposedEndTime)) {
        return toolError("INVALID_INPUT", "proposedStartTime and proposedEndTime are both required to propose a correction");
      }
      const { reviewShiftHoursAs } = await import("../billing/reviewShiftHours");
      try {
        await reviewShiftHoursAs(clientId as string, {
          appointmentId: appointmentId as string, action: action as string,
          proposedStartTime: proposedStartTime as string | undefined, proposedEndTime: proposedEndTime as string | undefined,
          proposalReason: proposalReason as string | undefined, lineItems,
        });
      } catch (err) {
        const code = (err as { code?: string }).code ?? "";
        const msg = err instanceof Error ? err.message : String(err);
        if (code === "not-found") return toolError("NOT_FOUND", "Shift hours submission not found");
        if (code === "permission-denied") return toolError("PERMISSION_DENIED", "Shift hours do not belong to this client");
        if (code === "failed-precondition" || code === "invalid-argument") return toolError("INVALID_INPUT", msg);
        throw err;
      }
      logAudit({ eventType: "shift_hours_reviewed", userId: clientId as string, data: { source: "mcp:review_shift_hours", appointmentId, action } }).catch(() => {});
      return { success: true, action, appointmentId };
      });
    }

    if (name === "withdraw_job_application") {
      const { caregiverId, applicationId } = input as Record<string, unknown>;
      if (!caregiverId || !applicationId) return toolError("INVALID_INPUT", "caregiverId and applicationId are required");
      const appSnap = await db.collection("job_applications").doc(applicationId as string).get();
      if (!appSnap.exists) return toolError("NOT_FOUND", "Application not found");
      const app = appSnap.data()!;
      if (app.caregiverId !== caregiverId) return toolError("PERMISSION_DENIED", "Application does not belong to this care provider");
      // Idempotent: already withdrawn → success-shaped no-op.
      if (app.status === "withdrawn") return { success: true, applicationId, status: "withdrawn", alreadyWithdrawn: true };
      if (app.status !== "pending") return toolError("INVALID_INPUT", `Application can no longer be withdrawn (status: ${app.status})`);
      // JobBoard.tsx: no Withdraw button once an interview for that job is pending / accepted / confirmed.
      {
        const ivSnap = await db.collection("video_interviews").where("caregiverId", "==", caregiverId).where("jobId", "==", app.jobId).limit(1).get();
        const ivStatus = ivSnap.docs[0]?.data()?.status as string | undefined;
        if (ivStatus && ["pending", "requested", "scheduled", "accepted", "confirmed"].includes(ivStatus)) {
          return toolError("INVALID_INPUT", "This application can't be withdrawn while an interview for it is pending or scheduled — respond to the interview instead");
        }
      }
      // Same write as the site's withdrawApplication (hooks/useJobApplications.ts): status + updatedAt.
      await appSnap.ref.update({ status: "withdrawn", updatedAt: admin.firestore.FieldValue.serverTimestamp() });
      logAudit({ eventType: "job_application_withdrawn", userId: caregiverId as string, data: { source: "mcp:withdraw_job_application", applicationId, jobId: app.jobId } }).catch(() => {});
      return { success: true, applicationId, status: "withdrawn" };
    }

    // ── respond_to_booking_request (U2 — AE1) ───────────────────────────────────
    if (name === "respond_to_booking_request") {
      // CaregiverBookingsPage Requests tab (2026-09-27, rebuilt to the page):
      // Accept is replaced by the gate button while blocked; Decline stays
      // available. Writes booking_requests exactly as the buttons do; the
      // family is told by onBookingRequestWrite / onBookingAccepted.
      {
        const { caregiverId: brGateCg, decision: brGateDecision } = input as Record<string, unknown>;
        if (brGateCg && brGateDecision === "accept") {
          const brGate = await checkCaregiverAccessGate(brGateCg as string, "accepting a booking request", { phone: (input as Record<string, unknown>).phone });
          if (brGate) return brGate;
        }
      }
      return runActionNativeMcpWrite(name, input, async () => {
      const { caregiverId, decision, number: brNumber, bookingRequestId: brIdIn, phone: brPhone } = input as Record<string, unknown>;
      if (!caregiverId || !decision) return toolError("INVALID_INPUT", "caregiverId and decision are required");
      if (decision !== "accept" && decision !== "decline") return toolError("INVALID_INPUT", "decision must be 'accept' or 'decline'");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, brPhone);
      const sessionDoc = sess ? ((await db.collection("agent_sessions").doc(sess.phone).get()).data() ?? {}) : {};
      const { resolveBookingRequestRef, respondToBookingRequest, sendBookingRequestList } = await import("../agents/caregiverBookingRequests");
      const resolvedRef = resolveBookingRequestRef(sessionDoc as Record<string, unknown>, { bookingRequestId: brIdIn, number: brNumber });
      const resolved = resolvedRef?.id ?? null;
      if (!resolved) {
        if (sess) {
          await (await import("../linq/client")).sendMessage(sess.chatId, "Which request? Here are your pending requests:");
          await sendBookingRequestList(sess.phone, sess.chatId, caregiverId as string);
          return { success: true, responded: false, reason: "no_request_ref", note: "The list was texted so they can answer with a number — send nothing else." };
        }
        return toolError("INVALID_INPUT", "number or bookingRequestId is required");
      }
      // The tab's second card kind (a schedule change) has its own buttons — same tool, same numbers.
      if (resolvedRef?.kind === "amendment") {
        const { acceptAmendment, declineAmendment } = await import("../agents/caregiverBookingRequests");
        const ar = decision === "accept" ? await acceptAmendment(caregiverId as string, resolved) : await declineAmendment(caregiverId as string, resolved);
        if (!ar.ok) {
          const msg = ar.reason === "not_pending" ? `That schedule change is already ${ar.status}.` : ar.reason === "not_yours" ? "That request isn't yours." : "That request isn't on your Requests tab anymore.";
          if (sess) { await (await import("../linq/client")).sendMessage(sess.chatId, msg); return { success: true, responded: false, reason: ar.reason, note: "They were told — send nothing else." }; }
          return toolError(ar.reason === "not_found" ? "NOT_FOUND" : "INVALID_INPUT", msg);
        }
        if (sess) await (await import("../linq/client")).sendMessage(sess.chatId, ar.toast);
        // The visits for an accepted change are generated server-side (onBookingAmendmentAccepted) — same as the page's Accept.
        logAudit({ eventType: ar.status === "accepted" ? "amendment_accepted" : "amendment_declined", userId: caregiverId as string, data: { source: "mcp:respond_to_booking_request", amendmentId: resolved } }).catch(() => {});
        return { success: true, responded: true, decision, amendmentId: resolved, status: ar.status, note: sess ? "The toast was texted — send nothing else this turn." : `Schedule change ${ar.status}.` };
      }
      const r = await respondToBookingRequest(caregiverId as string, resolved, decision);
      if (!r.ok) {
        const msg = r.reason === "not_pending" ? `That request is already ${r.status}.`
          : r.reason === "not_yours" ? "That request isn't yours." : "That request isn't on your Requests tab anymore.";
        if (sess) { await (await import("../linq/client")).sendMessage(sess.chatId, msg); return { success: true, responded: false, reason: r.reason, note: "They were told — send nothing else." }; }
        return toolError(r.reason === "not_found" ? "NOT_FOUND" : "INVALID_INPUT", msg);
      }
      // The page's toast, texted.
      if (sess) await (await import("../linq/client")).sendMessage(sess.chatId, r.toast);
      logAudit({ eventType: "booking_request_responded", userId: caregiverId as string, data: { source: "mcp:respond_to_booking_request", bookingRequestId: resolved, decision } }).catch(() => {});
      return { success: true, responded: true, decision, bookingRequestId: resolved, status: r.status, note: sess ? "The toast was texted — send nothing else this turn." : `Booking request ${r.status}.` };
      });
    }

    // ── show_booking_requests (the Requests tab, texted whole — founder: no details step) ──
    // ── show_active_bookings (the Active Bookings tab, texted whole — 2026-09-28) ──
    if (name === "show_active_bookings") {
      const { caregiverId, more, allVisits, phone: sabPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, sabPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const { sendCaregiverActiveBookings } = await import("../agents/caregiverActiveBookings");
      const r = await sendCaregiverActiveBookings(sess.phone, sess.chatId, caregiverId as string, { more: more === true, allVisits: allVisits === true });
      return { success: true, sent: true, count: r.count, total: r.total, remaining: r.remaining, bookings: r.items, note: "The bookings were texted in full — send nothing else this turn. They can say more for the rest." };
    }

    // ── show_families (the My Families page, texted — 2026-09-30) ──
    if (name === "show_families") {
      const { caregiverId, tab, query, more, familyNumber, phone: sfPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, sfPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const fam = await import("../agents/caregiverFamilies");
      if (familyNumber != null) {
        const sessionData = ((await db.collection("agent_sessions").doc(sess.phone).get()).data() ?? {}) as Record<string, unknown>;
        const ref = fam.resolveFamilyRef(sessionData, { number: familyNumber });
        if (!ref) return { success: false, reason: "no_such_number", note: "That number isn't on their last families list — call show_families without a number first." };
        const ok = await fam.sendFamilyDetails(sess.chatId, caregiverId as string, ref);
        return { success: ok, clientId: ref.clientId, note: "The family's details were texted — send nothing else this turn." };
      }
      const r = await fam.sendCaregiverFamilies(sess.phone, sess.chatId, caregiverId as string, { tab: tab === "past" ? "past" : "active", query: typeof query === "string" ? query : undefined, more: more === true });
      return { success: true, sent: true, tab: r.tab, count: r.count, total: r.total, remaining: r.remaining, families: r.families, note: "The families were texted — send nothing else this turn. They can say family n, PAST FAMILIES / FAMILIES, or MORE; to message one, call send_client_message with that family's clientId." };
    }

    // ── show_calendar (the My Calendar page, texted — 2026-09-30) ──
    if (name === "show_calendar") {
      const { caregiverId, view, date, offset, month, filter, more, visitNumber, interviewNumber, phone: scPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, scPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const cal = await import("../agents/caregiverCalendar");
      if (visitNumber != null || interviewNumber != null) {
        const sessionData = ((await db.collection("agent_sessions").doc(sess.phone).get()).data() ?? {}) as Record<string, unknown>;
        const ref = cal.resolveCalendarRef(sessionData, Number(visitNumber ?? interviewNumber), visitNumber != null ? "shift" : "interview");
        if (!ref) return { success: false, reason: "no_such_number", note: "That number isn't on their last calendar list — call show_calendar without a number first." };
        const ok = ref.kind === "shift" ? await cal.sendCalendarShiftDetail(sess.chatId, caregiverId as string, ref.id) : await cal.sendCalendarInterviewDetail(sess.chatId, caregiverId as string, ref.id);
        return { success: ok, kind: ref.kind, id: ref.id, note: "The detail panel was texted — send nothing else this turn." };
      }
      const v = String(view ?? "week");
      const req: import("../agents/caregiverCalendar").CalendarView =
        v === "day" ? { view: "day", date: typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined }
        : v === "month" ? { view: "month", month: typeof month === "string" && /^\d{4}-\d{2}$/.test(month) ? month : undefined }
        : v === "list" ? { view: "list", filter: (["all", "upcoming", "this-week", "this-month", "last-30"] as const).find((x) => x === filter) ?? "upcoming", more: more === true }
        : { view: "week", offset: typeof offset === "number" ? Math.trunc(offset) : 0 };
      const r = await cal.sendCaregiverCalendar(sess.phone, sess.chatId, caregiverId as string, req);
      return { success: true, sent: true, view: req.view, count: r.count, remaining: r.remaining, events: r.items, note: "The calendar was texted — send nothing else this turn. They can say visit n / INTERVIEW n, TODAY, TOMORROW, WEEK, NEXT WEEK, MONTH, or MORE." };
    }

    // ── show_past_bookings (the Past Bookings tab, texted — 2026-09-29) ──
    if (name === "show_past_bookings") {
      const { caregiverId, more, allVisits, visitNumber, phone: spbPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, spbPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const pb = await import("../agents/caregiverPastBookings");
      if (visitNumber !== undefined && visitNumber !== null) {
        const sessSnap = await db.collection("agent_sessions").doc(sess.phone).get();
        const ref = pb.resolvePastRef((sessSnap.data() ?? {}) as Record<string, unknown>, { number: visitNumber });
        if (!ref) return { success: false, reason: "no_such_number", note: "That number isn't on their last past-bookings list — call show_past_bookings without visitNumber first." };
        const ok = await pb.sendPastVisitDetail(sess.chatId, caregiverId as string, ref.shiftId);
        return { success: ok, shiftId: ref.shiftId, note: "The visit's detail was texted — send nothing else this turn." };
      }
      const r = await pb.sendCaregiverPastBookings(sess.phone, sess.chatId, caregiverId as string, { more: more === true, allVisits: allVisits === true });
      return { success: true, sent: true, count: r.count, total: r.total, remaining: r.remaining, visits: r.items, note: "The past bookings were texted — send nothing else this turn. They can say visit n, LOG n, PAST VISITS or MORE." };
    }

    // ── start_log_hours_flow (Past Bookings › Log Hours — 2026-09-29) ──
    if (name === "start_log_hours_flow") {
      const { caregiverId, number, shiftId, phone: slPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, slPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const pb = await import("../agents/caregiverPastBookings");
      const sessSnap = await db.collection("agent_sessions").doc(sess.phone).get();
      const sessionData = (sessSnap.data() ?? {}) as Record<string, unknown>;
      const ref = pb.resolvePastRef(sessionData, { number, shiftId });
      if (!ref) {
        await pb.sendCaregiverPastBookings(sess.phone, sess.chatId, caregiverId as string);
        return { success: false, reason: "no_visit_ref", note: "The past bookings were texted so they can answer with a number — send nothing else." };
      }
      const r = await pb.startLogHoursFlow(sess.phone, sess.chatId, sessionData as never, { caregiverId: caregiverId as string, shiftId: ref.shiftId });
      return { success: r.started, reason: r.reason, note: "The flow (or its refusal) was texted — send nothing else this turn." };
    }

    // ── Account Settings (2026-10-03): the page texted whole; Resend = the page's queue action; Upload = the tokened page ──
    // ── My Profile (2026-10-04): the page texted whole; edit = the page's Edit buttons as flows ──
    if (name === "show_my_profile") {
      const { caregiverId, edit, phone: mpPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, mpPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const mp = await import("../agents/caregiverMyProfile");
      if (typeof edit === "string" && edit) {
        const sessSnap = await db.collection("agent_sessions").doc(sess.phone).get();
        await mp.startMyProfileEdit(edit as import("../agents/caregiverMyProfile").MyProfileEdit, sess.phone, sess.chatId, caregiverId as string, (sessSnap.data() ?? {}) as Record<string, unknown>);
        return { success: true, edit, note: "The section's first question (or the upload link) was texted — send nothing else this turn." };
      }
      const r = await mp.sendMyProfile(sess.chatId, caregiverId as string);
      return { success: true, ...r, note: "The My Profile page was texted — send nothing else this turn." };
    }

    if (name === "show_account_settings") {
      const { caregiverId, resendEmailLink, phone: asPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, asPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const st = await import("../agents/caregiverSettings");
      if (resendEmailLink === true) {
        const ok = await st.sendResendEmailLink(sess.chatId, caregiverId as string);
        return { success: ok, note: "The resend result was texted — send nothing else this turn." };
      }
      const r = await st.sendCaregiverSettings(sess.chatId, caregiverId as string);
      return { success: true, ...r, note: "The Account Settings page was texted — send nothing else this turn." };
    }

    // ── Settings › Membership & verification (2026-10-03, moved from Payments 2026-10-04): the section texted whole; Manage = the Billing Portal; Activate = the checkout link; Authorize = the consent page ──
    if (name === "show_membership") {
      const { caregiverId, manageLink, activate, authorizeLink, phone: mbPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, mbPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const mb = await import("../agents/caregiverMembership");
      if (manageLink === true) {
        const ok = await mb.sendMembershipPortalLink(sess.chatId, caregiverId as string);
        return { success: ok, note: ok ? "The signed-in Stripe Billing Portal link was texted — send nothing else this turn." : "The refusal was texted — send nothing else this turn." };
      }
      if (activate === true) {
        const ok = await mb.sendMembershipActivateLink(sess.phone, sess.chatId, caregiverId as string);
        return { success: ok, note: ok ? "The membership checkout link was texted — send nothing else this turn." : "The refusal (or throttle notice) was texted — send nothing else this turn." };
      }
      if (authorizeLink === true) {
        const ok = await mb.sendAuthorizeLink(sess.phone, sess.chatId, caregiverId as string);
        return { success: ok, note: ok ? "The background-check consent page was texted — send nothing else this turn." : "The refusal (or throttle notice) was texted — send nothing else this turn." };
      }
      const r = await mb.sendCaregiverMembership(sess.chatId, caregiverId as string);
      return { success: true, ...r, note: "Membership & verification was texted — send nothing else this turn." };
    }

    // ── Payments › Payouts (2026-10-01): the tab texted whole; Cash Out = the modal as a flow ──
    if (name === "show_payouts" || name === "request_instant_payout") {
      const { caregiverId, dashboardLink, phone: poPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, poPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      if (name === "show_payouts") {
        const po = await import("../agents/caregiverPayouts");
        if (dashboardLink === true) {
          const ok = await po.sendStripeDashboardLink(sess.phone, sess.chatId, caregiverId as string);
          return { success: ok, note: ok ? "The signed-in Stripe dashboard link was texted — send nothing else this turn." : "The refusal was texted — send nothing else this turn." };
        }
        const r = await po.sendCaregiverPayouts(sess.phone, sess.chatId, caregiverId as string);
        return { success: true, ...r, note: "The Payouts tab was texted — send nothing else this turn." };
      }
      const { startInstantPayout } = await import("../agents/instantPayoutHandler");
      const r = await startInstantPayout(caregiverId as string, sess.phone, sess.chatId);
      logAudit({ eventType: "instant_payout_requested", userId: caregiverId as string, data: { source: "mcp:request_instant_payout", flowStarted: r.started, reason: r.reason ?? null } }).catch(() => {});
      return { success: r.started, reason: r.reason, note: r.started ? "The Cash Out modal was texted; they confirm with CASH OUT — send nothing else this turn." : "The refusal (or the Setup Payouts link) was texted — send nothing else this turn." };
    }

    // ── Payments › Timesheets (2026-10-01): the tab, the Submit hours modal and the Review correction modal, texted ──
    if (name === "show_timesheets" || name === "start_submit_hours_flow" || name === "start_review_correction_flow") {
      const { caregiverId, chip, number, more, shiftId, appointmentId, charges, times, phone: tsPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, tsPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const ts = await import("../agents/caregiverTimesheets");
      const sessSnap = await db.collection("agent_sessions").doc(sess.phone).get();
      const sessionData = (sessSnap.data() ?? {}) as Record<string, unknown>;
      if (name === "show_timesheets") {
        if (number != null) {
          const ref = ts.resolveTimesheetRef(sessionData, { number });
          if (!ref) return { success: false, reason: "no_such_number", note: "That number isn't on their last Timesheets list — call show_timesheets without number first." };
          const ok = await ts.sendTimesheetDetail(sess.chatId, caregiverId as string, ref);
          return { success: ok, note: "The card (or its refusal) was texted — send nothing else this turn." };
        }
        const which = chip === "pending" || chip === "history" ? chip : "unsubmitted";
        const r = await ts.sendCaregiverTimesheets(sess.phone, sess.chatId, caregiverId as string, which, { more: more === true });
        return { success: true, ...r, note: "The tab was texted — send nothing else this turn." };
      }
      if (name === "start_submit_hours_flow") {
        // Live 2026-12-01 / 12-03: "No the shift ended at 1pm" and "Submit dec 3 but … it should be 3:30pm" lost the
        // time and the visit, because the agent left times / number out. Their own message fills in what was left out.
        const said = fresh(sessionData);
        let target = typeof shiftId === "string" && shiftId ? shiftId : ts.resolveTimesheetRef(sessionData, { number })?.id;
        if (!target || (number != null && ts.resolveTimesheetRef(sessionData, { number })?.kind !== "shift")) {
          const tab = await ts.loadTimesheetsTab(caregiverId as string);
          const named = number == null && said && tab.submittable.length > 1 ? await ts.pickSubmittableFromText(tab.submittable, said) : null;
          if (number == null && tab.submittable.length === 1) target = tab.submittable[0].id;
          else if (named) target = named;
          else {
            await ts.sendCaregiverTimesheets(sess.phone, sess.chatId, caregiverId as string, "unsubmitted");
            return { success: false, reason: tab.submittable.length === 0 ? "nothing_to_submit" : "no_visit_ref", note: "The Unsubmitted list was texted so they can answer with a number — send nothing else." };
          }
        }
        const timesWords = typeof times === "string" && times.trim() ? times.trim() : said;
        const r = await ts.startSubmitHoursFlow(sess.phone, sess.chatId, sessionData as never, { caregiverId: caregiverId as string, shiftId: target, ...(timesWords ? { times: timesWords.slice(0, 300) } : {}), ...(Array.isArray(charges) ? { charges: (charges as unknown[]).filter((c): c is string => typeof c === "string" && !!c.trim()).slice(0, 5) } : {}) });
        return { success: r.started, reason: r.reason, note: "The flow (or its refusal) was texted — send nothing else this turn." };
      }
      let target = typeof appointmentId === "string" && appointmentId ? appointmentId : ts.resolveTimesheetRef(sessionData, { number })?.id;
      if (!target || (number != null && ts.resolveTimesheetRef(sessionData, { number })?.kind !== "timesheet")) {
        const tab = await ts.loadTimesheetsTab(caregiverId as string);
        if (number == null && tab.corrections.length === 1) target = tab.corrections[0].id;
        else {
          await ts.sendCaregiverTimesheets(sess.phone, sess.chatId, caregiverId as string, "pending");
          return { success: false, reason: tab.corrections.length === 0 ? "no_correction_waiting" : "no_row_ref", note: "The Pending list was texted so they can answer with a number — send nothing else." };
        }
      }
      const r = await ts.startReviewCorrectionFlow(sess.phone, sess.chatId, sessionData as never, { caregiverId: caregiverId as string, appointmentId: target });
      return { success: r.started, reason: r.reason, note: "The flow (or its refusal) was texted — send nothing else this turn." };
    }

    if (name === "show_booking_requests") {
      const { caregiverId, more, phone: sbPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession, checkCaregiverAccess } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, sbPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const br = await import("../agents/caregiverBookingRequests");
      // The card's Accept is replaced by the gate button while blocked (membership → background); Decline never is.
      const access = await checkCaregiverAccess(caregiverId as string);
      const gate = access.ok ? null : (access.block === "transport" ? null : access.block);
      const r = await br.sendBookingRequestList(sess.phone, sess.chatId, caregiverId as string, { more: more === true, gate });
      return { success: true, sent: true, count: r.count, total: r.total, remaining: r.remaining, requests: r.items, note: "The requests were texted in full — send nothing else this turn. They answer \"accept N\" / \"decline N\", or MORE." };
    }

    // ── start_shift — the page's Start Shift button (agents/inShift.ts, 2026-09-28) ──
    if (name === "start_shift") {
      // Calendar / Bookings "Start Shift" is replaced by the gate button while blocked.
      {
        const startGateCg = (input as Record<string, unknown>).caregiverId as string | undefined;
        if (startGateCg) {
          const startGate = await checkCaregiverAccessGate(startGateCg, "starting a shift", { phone: (input as Record<string, unknown>).phone });
          if (startGate) return startGate;
        }
      }
      return runActionNativeMcpWrite(name, input, async () => {
      const { caregiverId, shiftId, phone: isPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { startVisit } = await import("../agents/inShift");
      const r = await startVisit(caregiverId as string, shiftId);
      if (!r.ok && r.reason === "not_yours") return toolError("PERMISSION_DENIED", r.message);
      if (!r.ok && r.reason === "not_found") return toolError("NOT_FOUND", r.message);
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, isPhone);
      const text = r.ok ? r.text : r.message;
      if (sess) await (await import("../linq/client")).sendMessage(sess.chatId, text);
      if (!r.ok) return { success: false, reason: r.reason, message: r.message, note: sess ? "They were told — send nothing else this turn." : undefined };
      logAudit({ eventType: "shift_started", userId: caregiverId as string, data: { source: "mcp:start_shift", shiftId: r.shiftId } }).catch(() => {});
      return { success: true, shiftId: r.shiftId, status: "in-progress", startedAt: r.startedAt, alreadyStarted: r.alreadyStarted, tasks: r.tasks, note: sess ? "The start confirmation and task list were texted — send nothing else this turn." : text };
      });
    }

    // ── complete_shift — the page's End button (agents/inShift.ts, 2026-09-28) ──
    if (name === "complete_shift") {
      // Deliberately NOT gated: the website shows End on any in-progress visit
      // with no membership/background check.
      return runActionNativeMcpWrite(name, input, async () => {
      const { caregiverId, shiftId, notes: closingNote, endTime, phone: cPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { endVisit } = await import("../agents/inShift");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, cPhone);
      // A finish time in their own message counts even when the agent didn't pass endTime.
      const said = [typeof endTime === "string" ? endTime : "", sess ? await freshInboundText(sess.phone) : ""];
      const r = await endVisit(caregiverId as string, shiftId, closingNote, Date.now(), said);
      if (!r.ok && r.reason === "not_yours") return toolError("PERMISSION_DENIED", r.message);
      if (!r.ok && r.reason === "not_found") return toolError("NOT_FOUND", r.message);
      const text = r.ok ? r.text : r.message;
      if (sess) await (await import("../linq/client")).sendMessage(sess.chatId, text);
      if (!r.ok) return { success: false, reason: r.reason, message: r.message, note: sess ? "They were told — send nothing else this turn." : undefined };
      logAudit({ eventType: "shift_completed", userId: caregiverId as string, data: { source: "mcp:complete_shift", shiftId: r.shiftId } }).catch(() => {});
      return { success: true, shiftId: r.shiftId, status: "completed", completedAt: r.completedAt, alreadyCompleted: r.alreadyCompleted, note: sess ? "The end confirmation was texted — send nothing else this turn." : text };
      });
    }

    // ── update_shift_task — the page's Tasks checklist (agents/inShift.ts, 2026-09-28) ──
    if (name === "update_shift_task") {
      return runActionNativeMcpWrite(name, input, async () => {
      const { caregiverId, shiftId, taskKey, taskKeys, numbers, completed, phone: tPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { checkTasks } = await import("../agents/inShift");
      const keys = [...(Array.isArray(taskKeys) ? taskKeys.map(String) : []), ...(typeof taskKey === "string" && taskKey ? [taskKey] : [])];
      const nums = Array.isArray(numbers) ? numbers.map(Number).filter((n) => Number.isFinite(n)) : [];
      const r = await checkTasks(caregiverId as string, shiftId, { numbers: nums, keys, ...(typeof completed === "boolean" ? { completed } : {}) });
      if (!r.ok && r.reason === "not_yours") return toolError("PERMISSION_DENIED", r.message);
      if (!r.ok && r.reason === "not_found") return toolError("NOT_FOUND", r.message);
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, tPhone);
      const text = r.ok ? r.text : r.message;
      if (sess) await (await import("../linq/client")).sendMessage(sess.chatId, text);
      if (!r.ok) return { success: false, reason: r.reason, message: r.message, note: sess ? "They were told — send nothing else this turn." : undefined };
      logAudit({ eventType: "shift_task_updated", userId: caregiverId as string, data: { source: "mcp:update_shift_task", shiftId: r.shiftId, keys, numbers: nums } }).catch(() => {});
      return { success: true, shiftId: r.shiftId, tasksCompleted: r.tasksCompleted, tasks: r.tasks, note: sess ? "The result was texted — send nothing else this turn." : text };
      });
    }

    // ── add_visit_note — the page's visit-notes box (agents/inShift.ts, 2026-09-28) ──
    if (name === "add_visit_note") {
      const { caregiverId, shiftId, text: noteText, phone: nPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { addVisitNote } = await import("../agents/inShift");
      const r = await addVisitNote(caregiverId as string, shiftId, noteText);
      if (!r.ok && r.reason === "not_yours") return toolError("PERMISSION_DENIED", r.message);
      if (!r.ok && r.reason === "not_found") return toolError("NOT_FOUND", r.message);
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, nPhone);
      const text = r.ok ? r.text : r.message;
      if (sess) await (await import("../linq/client")).sendMessage(sess.chatId, text);
      if (!r.ok) return { success: false, reason: r.reason, message: r.message, note: sess ? "They were told — send nothing else this turn." : undefined };
      logAudit({ eventType: "visit_note_added", userId: caregiverId as string, data: { source: "mcp:add_visit_note", shiftId: r.shiftId } }).catch(() => {});
      return { success: true, shiftId: r.shiftId, note: r.note, instruction: sess ? "The confirmation was texted — send nothing else this turn." : text };
    }


    // request_standard_payout was removed 2026-07-06: Stripe rejects manual
    // standard payouts on the automatic daily schedule our Connect accounts
    // use, and the daily auto-sweep already delivers earnings for free.
    // Instant payout (above) remains the only on-demand payout.

    if (name === "resume_execution_agent") {
      const { agentId, input: agentInput } = input as { agentId: string; input: string };
      if (!agentId || !agentInput) return toolError("INVALID_INPUT", "agentId and input are required");
      const { runExecutionAgentTurn } = await import("../agents/executionAgent");
      const reply = await runExecutionAgentTurn(agentId, agentInput);
      if (!reply) return toolError("UNAVAILABLE", "Execution agent is no longer active");
      return { success: true, reply };
    }


    // ── schedule_interview ──────────────────────────────────────────────────
    if (name === "schedule_interview") {
      const { clientId, caregiverId, applicationId, preferredDate, preferredTime, interviewType, jobId, notes } = input as Record<string, unknown>;
      if (!clientId || !caregiverId || !preferredDate || !preferredTime) return toolError("INVALID_INPUT", "clientId, caregiverId, preferredDate, and preferredTime are required");
      // Mirrors the website's own paywall for the same 'interview' action
      // (hooks/useAccessGates.tsx) — was entirely ungated here before.
      const gateError = await checkClientAccessGate(clientId as string, "interview", { phone: (input as Record<string, unknown>).phone });
      if (gateError) return gateError;

      return createVideoInterviewRequestForTool({
        clientId: clientId as string, caregiverId: caregiverId as string,
        applicationId: applicationId as string | undefined,
        jobId: jobId as string | undefined,
        notes: notes as string | undefined,
        phone: input.phone as string | undefined,
        preferredDate: preferredDate as string, preferredTime: preferredTime as string,
        interviewType: interviewType as string | undefined,
        confirmedActionId,
      });
    }

    // ── resend_caregiver_profile ────────────────────────────────────────────
    if (name === "resend_caregiver_profile") {
      const { clientId, caregiverId, phone } = input as Record<string, unknown>;
      if (!clientId || !caregiverId) return toolError("INVALID_INPUT", "clientId and caregiverId are required");
      if (!phone) return toolError("INVALID_INPUT", "phone is required");
      const sessSnap = await db.collection("agent_sessions").doc(phone as string).get();
      const chatId = sessSnap.data()?.chatId as string | undefined;
      if (!chatId) return toolError("NOT_FOUND", "No active conversation to send the profile to");
      // Same eligibility gate requestVideoInterview uses — only a caregiver
      // visible in the public, verification-gated projection can be shared.
      const cgSnap = await db.collection("publicCaregiverProfiles").doc(caregiverId as string).get();
      if (!cgSnap.exists) return toolError("NOT_FOUND", "That care provider is no longer available");
      const cg = cgSnap.data() ?? {};
      const cgName = ((cg.name as string) || `${cg.firstName ?? ""} ${cg.lastName ?? ""}`.trim()) || "Caregiver";
      const rate = (cg.hourlyRate as number | undefined) ?? null;
      const specialties = ((cg.specialties as string[] | undefined) ?? []).slice(0, 3).join(", ");
      const { sendMessage } = await import("../linq/client");
      // Same caption + tappable-link format the initial match gallery sends
      // (matchingAgent.ts) — the link auto-previews with this caregiver's
      // name + photo via /p/{id}'s Open Graph tags, so no separate photo
      // bubble is needed.
      await sendMessage(chatId,
        `${cgName}${rate ? ` — $${rate}/hr` : ""}${specialties ? `\n${specialties}` : ""}\n` +
        `Tap to view ${cgName.split(" ")[0]}'s profile: ${getAppUrl()}/p/${caregiverId as string}`
      );
      logAudit({ eventType: "message_sent", userId: clientId as string, data: { source: "mcp:resend_caregiver_profile", caregiverId } }).catch(() => {});
      return {
        success: true,
        sent: true,
        caregiverName: cgName,
        instruction: "The profile has ALREADY been texted to the family — it lands before your reply. Do NOT repeat the name, rate, or link; just acknowledge briefly.",
      };
    }

    // ── respond_to_interview_request ────────────────────────────────────────
    if (name === "respond_to_interview_request") {
      const { caregiverId, decision } = input as Record<string, unknown>;
      const interviewId = await interviewIdOrNoticed((input as Record<string, unknown>).interviewId, (input as Record<string, unknown>).phone);
      if (!caregiverId || !interviewId || !decision) return toolError("INVALID_INPUT", "caregiverId, interviewId, and decision are required");
      // JobBoard.tsx Interviews tab: on a gated pending row the site keeps
      // Decline and swaps only Accept for the gate button.
      if (decision === "accept") {
        const ivGate = await checkCaregiverAccessGate(caregiverId as string, "accepting an interview request", { phone: (input as Record<string, unknown>).phone });
        if (ivGate) return ivGate;
      }
      const { respondToInterviewRequest, InterviewResponseError } = await import("../agents/interviewResponse");
      try {
        const result = await respondToInterviewRequest({
          caregiverId: caregiverId as string,
          interviewId: interviewId as string,
          decision: decision === "accept" ? "accept" : "decline",
          source: "mcp:respond_to_interview_request",
        });
        return { success: true, decision, interviewId, callUrl: result.callUrl };
      } catch (err) {
        if (err instanceof InterviewResponseError) {
          return toolError(
            err.code === "not-found" ? "NOT_FOUND" : err.code === "permission-denied" ? "PERMISSION_DENIED" : "INVALID_INPUT",
            err.message,
          );
        }
        throw err;
      }
    }

    // ── get_care_team ───────────────────────────────────────────────────────
    if (name === "get_care_team") {
      const { clientId, tab, query } = input as Record<string, unknown>;
      if (!clientId) return toolError("INVALID_INPUT", "clientId is required");

      // components/client/MyCareTeam.tsx loadTeam, exactly.
      const [bookingsSnap, liveShiftsSnap, completedIvSnap] = await Promise.all([
        db.collection("booking_requests").where("clientId", "==", clientId).limit(100).get(),
        db.collection("shifts").where("clientId", "==", clientId).where("status", "in", ["scheduled", "in-progress"]).get(),
        db.collection("video_interviews").where("clientId", "==", clientId).where("status", "==", "completed").get(),
      ]);
      const completedInterviewIds = new Set<string>(completedIvSnap.docs.map((d) => String(d.data().caregiverId ?? "")).filter(Boolean));
      const activeBookingIds = new Set<string>(liveShiftsSnap.docs.map((d) => String(d.data().bookingRequestId ?? "")).filter(Boolean));

      type BookingPick = { bookingId: string; b: FirebaseFirestore.DocumentData };
      const activeByCg = new Map<string, BookingPick>();
      const pastByCg = new Map<string, BookingPick>();
      const tsOf = (b: FirebaseFirestore.DocumentData) => Number(b.updatedAt?.seconds ?? b.createdAt?.seconds ?? 0);
      for (const doc of bookingsSnap.docs) {
        const b = doc.data();
        const cid = b.caregiverId as string | undefined;
        if (!cid) continue;
        if (b.status === "accepted" && activeBookingIds.has(doc.id)) {
          activeByCg.set(cid, { bookingId: doc.id, b });
        } else if (["cancelled", "completed"].includes(String(b.status)) || (b.status === "accepted" && !activeBookingIds.has(doc.id))) {
          // Keep the most recent past booking per caregiver.
          const existing = pastByCg.get(cid);
          if (!existing || tsOf(b) > tsOf(existing.b)) pastByCg.set(cid, { bookingId: doc.id, b });
        }
      }
      // One card per caregiver — Active OR Past, never both.
      for (const cid of activeByCg.keys()) pastByCg.delete(cid);

      const buildCard = async (cid: string, pick: BookingPick, active: boolean) => {
        const cgSnap = await db.collection("publicCaregiverProfiles").doc(cid).get().catch(() => null);
        const cg = (cgSnap?.exists ? cgSnap.data() : {}) as Record<string, unknown>;
        const b = pick.b;
        const name = String(b.caregiverName || cg.name || `${cg.firstName ?? ""} ${cg.lastName ?? ""}`.trim() || "Caregiver");
        const dst = b.schedule?.dayShiftTimes;
        const WEEK = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
        const scheduleDays: string[] = (dst && typeof dst === "object" ? Object.keys(dst) : ((b.schedule?.days as string[] | undefined) ?? []))
          .slice().sort((x, y) => WEEK.indexOf(x.slice(0, 3).toLowerCase()) - WEEK.indexOf(y.slice(0, 3).toLowerCase()));
        const recipients = (Array.isArray(b.careRecipients) ? b.careRecipients : []) as Array<{ firstName?: string; name?: string }>;
        const rating = Number(cg.rating ?? 0);
        const reviewCount = Number(cg.reviewCount ?? cg.totalReviews ?? 0);
        const bookingRate = (b.rate as number | undefined) ?? null;
        const hourlyRate = Number(cg.hourlyRate ?? 0);
        const canRebook = !active && completedInterviewIds.has(cid);
        return {
          caregiverId:    cid,
          bookingId:      pick.bookingId,
          bookingStatus:  String(b.status ?? ""),
          name,
          photoURL:       (b.caregiverPhotoURL || cg.photoURL || cg.photo || cg.profilePhoto || cg.imageUrl || null) as string | null,
          active,
          statusLabel:    active ? "Active booking" : "Past",
          rating,
          reviewCount,
          ratingLabel:    reviewCount > 0 ? `${rating.toFixed(1)} (${reviewCount})` : "No reviews yet",
          verified:       cg.verificationStatus === "approved" || cg.verificationStatus === "checkr_clear",
          yearsExperience: Number(cg.yearsExperience ?? 0),
          rate:           bookingRate ?? (hourlyRate || null),
          scheduleDays,
          specialties:    ((cg.specializations ?? cg.specialties ?? []) as string[]).slice(0, 3),
          caringFor:      recipients.map((r) => r.firstName || r.name || "Recipient").join(", ") || null,
          careRecipients: recipients.map((r) => r.firstName || r.name || "Recipient"),
          actions:        ["message", "profile", ...(canRebook ? ["rebook"] : [])],
        };
      };

      const q = String(query ?? "").trim().toLowerCase();
      const byName = (c: { name: string }) => !q || c.name.toLowerCase().includes(q);
      const which = tab === "active" || tab === "past" ? tab : "both";
      const activeCards = which === "past" ? [] : (await Promise.all([...activeByCg.entries()].map(([cid, p]) => buildCard(cid, p, true)))).filter(byName);
      const pastCards = which === "active" ? [] : (await Promise.all([...pastByCg.entries()].map(([cid, p]) => buildCard(cid, p, false)))).filter(byName);
      const careTeam = [...activeCards, ...pastCards];
      return { success: true, active: activeCards, past: pastCards, careTeam, total: careTeam.length, activeCount: activeByCg.size };
    }
    if (name === "edit_job_post") {
      const {
        jobId, clientId, rate, rateFlexible, description, jobFrequency, startDate, endDate, ongoing,
        daysOfWeek, timeOfDay, careTypes, petsInHome, smokingHousehold, caregiversNeeded, recipientsCount,
      } = input as Record<string, unknown>;
      if (!jobId || !clientId) return toolError("INVALID_INPUT", "jobId and clientId are required");
      const jpSnap = await db.collection("job_posts").doc(jobId as string).get();
      if (!jpSnap.exists) return toolError("NOT_FOUND", "Job post not found");
      const jp = jpSnap.data()!;
      if (jp.clientId !== clientId) return toolError("PERMISSION_DENIED", "This job post does not belong to you");
      if (jp.status !== "open") return toolError("INVALID_INPUT", `Cannot edit a job post with status '${jp.status}'`);
      // The website's EditJobPostModal payload, field for field, with its
      // rules (2026-09-16): careTypes can't be emptied, rateFlexible stores
      // rate 0, ongoing clears the end date. job_posts is flat — no nested
      // schedule object.
      const upd: Record<string, unknown> = { updatedAt: nowIso };
      if (description != null) upd.description = String(description).slice(0, 500);
      if (jobFrequency != null) {
        if (!["occasional", "part-time", "full-time"].includes(String(jobFrequency))) return toolError("INVALID_INPUT", "jobFrequency must be occasional, part-time, or full-time");
        upd.jobFrequency = jobFrequency;
      }
      const flex = rateFlexible != null ? Boolean(rateFlexible) : Boolean(jp.rateFlexible);
      if (rateFlexible != null) upd.rateFlexible = flex;
      if (flex) { if (rateFlexible != null || rate != null) upd.rate = 0; }
      else if (rate != null) {
        if (typeof rate !== "number" || !(rate > 0)) return toolError("INVALID_INPUT", "rate must be a positive number (or set rateFlexible)");
        upd.rate = rate;
      }
      if (startDate != null) upd.startDate = startDate;
      const isOngoing = ongoing != null ? Boolean(ongoing) : Boolean(jp.ongoing);
      if (ongoing != null) upd.ongoing = isOngoing;
      if (isOngoing) { if (ongoing != null || endDate != null) upd.endDate = ""; }
      else if (endDate != null) upd.endDate = endDate;
      if (daysOfWeek != null) upd.daysOfWeek = daysOfWeek;
      if (timeOfDay  != null) upd.timeOfDay  = timeOfDay;
      if (careTypes != null) {
        if (!Array.isArray(careTypes) || careTypes.length === 0) return toolError("INVALID_INPUT", "Select at least one care type");
        upd.careTypes = careTypes;
      }
      if (petsInHome != null) upd.petsInHome = Boolean(petsInHome);
      if (smokingHousehold != null) upd.smokingHousehold = Boolean(smokingHousehold);
      if (caregiversNeeded != null) upd.caregiversNeeded = Math.max(1, Math.floor(Number(caregiversNeeded) || 1));
      if (recipientsCount != null) upd.recipientsCount = Math.max(1, Math.floor(Number(recipientsCount) || 1));
      if (Object.keys(upd).length === 1) return toolError("INVALID_INPUT", "Nothing to change — pass at least one field");
      await jpSnap.ref.update(upd);
      logAudit({ eventType: "job_post_edited", userId: clientId as string, data: { source: "mcp:edit_job_post", jobId, fields: Object.keys(upd) } }).catch(() => {});
      return { success: true, jobId, updatedFields: Object.keys(upd).filter(k => k !== "updatedAt") };
    }

    // ── send_client_message ─────────────────────────────────────────────────
    if (name === "send_client_message") {
      const { caregiverId, message, clientId: clientIdInput } = input as Record<string, unknown>;
      if (!caregiverId || !message) return toolError("INVALID_INPUT", "caregiverId and message are required");
      const cgGateSnap = await db.collection("caregivers").doc(caregiverId as string).get();
      const cgGateData = cgGateSnap.data() ?? {};
      // Mirrors useCaregiverGate's gateMembership() — InboxView.tsx blocks a
      // caregiver with an inactive membership from sending in the composer;
      // the ONE membership rule (caregiverAccessGate, sweep C1 2026-10-11).
      const { isCaregiverMembershipActive: cgMembershipRule } = await import("../agents/caregiverAccessGate");
      if (!cgMembershipRule(cgGateData)) {
        return toolError("MEMBERSHIP_REQUIRED", "This care provider's membership isn't active — they need an active membership before messaging a family.");
      }
      let resolvedClientId = clientIdInput as string | undefined;

      // The Message button lives on an active booking card, and the Inbox
      // also lists families from recent visits: a caregiver may message a
      // family they have a scheduled / in-progress visit with, or one completed
      // in the last 30 days — read from `shifts` with the Bookings page's own
      // queries (2026-09-28: this used to read the retired `appointments`
      // collection, so it refused every caregiver on the new pipeline).
      const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const [activeSnap, pastSnap, bookingsSnap] = await Promise.all([
        db.collection("shifts").where("caregiverId", "==", caregiverId).where("status", "in", ["scheduled", "in-progress"]).orderBy("date", "asc").get(),
        db.collection("shifts").where("caregiverId", "==", caregiverId).where("status", "in", ["completed", "cancelled"]).orderBy("date", "desc").limit(50).get(),
        // The My Families page (CaregiverFamiliesPage.tsx) has a Message button on EVERY
        // family card, Active and Past alike — any booking between them opens the room
        // (getOrCreateChatRoom). Same door here (2026-09-30).
        db.collection("booking_requests").where("caregiverId", "==", caregiverId).limit(100).get().catch(() => null),
      ]);
      const related = [
        ...activeSnap.docs.map((d) => d.data()).filter((s) => s.status === "scheduled" || s.status === "in-progress"),
        ...pastSnap.docs.map((d) => d.data()).filter((s) => s.status === "completed" && String(s.date ?? "") >= thirtyDaysAgo),
        ...(bookingsSnap?.docs ?? []).map((d) => d.data()).filter((b) => b.clientId && ["accepted", "completed", "cancelled"].includes(String(b.status))),
      ].filter((s) => s.caregiverId === caregiverId);
      if (!resolvedClientId) {
        // No clientId given: the family is decided by the visits' own clientId — ONE
        // related family resolves; several never guess (founder 2026-09-30: "how does
        // it know it's for that client") — the agent must ask by name and pass the id.
        const seenFam = new Map<string, string>();
        for (const s of related) if (s.clientId && !seenFam.has(String(s.clientId))) seenFam.set(String(s.clientId), String(s.clientName || "the family"));
        if (seenFam.size > 1) {
          return { success: false, reason: "ambiguous_family", families: [...seenFam.entries()].map(([clientId, clientName]) => ({ clientId, clientName })),
            note: "This care provider works with several families. Ask which one (by name), then call again with that family's clientId. Never read the ids out." };
        }
        const first = related.find((s) => s.clientId);
        if (first) resolvedClientId = String(first.clientId);
      } else if (!related.some((s) => s.clientId === resolvedClientId)) {
        // The Inbox (InboxView.tsx) lists every chatRooms thread the caregiver is
        // in — a family who messaged her about an interview, say — and she can
        // reply there. Same door here (2026-09-30, Calendar page's Message button
        // on an interview): an existing thread with that family counts.
        const roomsSnap = await db.collection("chatRooms").where("participants", "array-contains", caregiverId).get().catch(() => null);
        const hasThread = !!roomsSnap?.docs.some((d) => (d.data().participants as string[] | undefined)?.includes(resolvedClientId as string) && !d.data().isSupport);
        if (!hasThread) return toolError("FORBIDDEN", "No active or recent engagement with that client, and no conversation with them in your Inbox — cannot send message.");
      }

      if (!resolvedClientId) {
        return toolError("FORBIDDEN", "No active engagement with any client — cannot send message. Ask the family to book a visit first.");
      }

      const clientSnap = await db.collection("users").doc(resolvedClientId).get();
      const cgName = cgGateData.name ?? "Your care provider";
      // The Inbox composer, caregiver side — the thread write only; onMessageSent
      // notifies the family (in-app + the message texted to them), same as a
      // message typed on the website.
      const clientName = (clientSnap.data()?.name as string | undefined)
        ?? (clientSnap.data()?.firstName as string | undefined) ?? "";
      const { relayIntoSharedChatThread } = await import("../utils/chatThread");
      const { ContactUnavailableError, CONTACT_UNAVAILABLE_TOOL_TEXT } = await import("../utils/contactBlocks");
      try {
        await relayIntoSharedChatThread({
          clientId: resolvedClientId, clientName,
          caregiverId: caregiverId as string, caregiverName: cgName as string,
          senderId: caregiverId as string, senderName: cgName as string,
          text: message as string,
        });
      } catch (err) {
        if (err instanceof ContactUnavailableError) return toolError("UNAVAILABLE", CONTACT_UNAVAILABLE_TOOL_TEXT);
        throw err;
      }
      logAudit({ eventType: "caregiver_sent_message", userId: caregiverId as string, data: { source: "mcp:send_client_message", resolvedClientId, messageLength: (message as string).length } }).catch(() => {});
      return { success: true, sent: true, sentTo: resolvedClientId, notification: { sent: true, via: "inbox" } };
    }


    // ── get_recent_messages — the website's Inbox page ───────────────────
    if (name === "get_recent_messages") {
      const { userId, counterpartId, query: inboxQuery, role } = input as Record<string, unknown>;
      if (!userId) return toolError("INVALID_INPUT", "userId is required");
      const msgLimit = Math.min((input.limit as number) ?? 20, 50);
      const { listInboxRooms, readInboxThread } = await import("../agents/inboxPage");
      if (counterpartId) {
        // Opening one conversation: its messages (after this user's cutoff), marked read like the page does.
        const thread = await readInboxThread(userId as string, counterpartId as string, msgLimit);
        if (!thread) return { success: true, thread: null, message: "No conversation with that person yet — the Inbox row shows 'Start a conversation' until the first message." };
        return { success: true, thread };
      }
      const inbox = await listInboxRooms(userId as string, {
        role: role === "caregiver" ? "caregiver" : "client",
        ...(typeof inboxQuery === "string" && inboxQuery.trim() ? { query: inboxQuery } : {}),
      });
      return { success: true, ...inbox };
    }

    // ── list_client_jobs ────────────────────────────────────────────────────
    if (name === "list_client_jobs") {
      const { clientId, status } = input as Record<string, unknown>;
      if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
      let query: admin.firestore.Query = db.collection("job_posts").where("clientId", "==", clientId);
      // 'closed' = the site's Closed pill (anything not open) — filtered in memory.
      if (status && status !== "all" && status !== "closed") query = query.where("status", "==", status);
      const snap = await query.orderBy("createdAt", "desc").limit(status === "closed" ? 30 : 10).get();
      const docs = snap.docs.filter((d) => status !== "closed" || d.data().status !== "open").slice(0, 10);
      // What the family is billed per hour (rate + service fee), as the site shows it: without it the agent did the sum itself and the
      // fact-check found the figure nowhere in the results (live 2026-12-11).
      const { billedHourly } = await import("../agents/caregiverProfilePage");
      // The card's two live counts (PostsPage.tsx): pending applications and
      // accepted bookings tied to the post ("0 of 1 hired").
      const jobs = await Promise.all(docs.map(async (d) => {
        const data = d.data();
        const [pendingApps, hiredBookings] = await Promise.all([
          db.collection("job_applications").where("jobId", "==", d.id).where("clientId", "==", clientId).where("status", "==", "pending").get().catch(() => null),
          db.collection("booking_requests").where("jobId", "==", d.id).where("clientId", "==", clientId).where("status", "==", "accepted").get().catch(() => null),
        ]);
        const location = [data.city, data.state, data.zipCode].filter(Boolean).join(", ");
        return {
          id:                   d.id,
          title:                data.title ?? data.summary ?? `Care job — ${(data.careTypes as string[] ?? []).slice(0, 2).join(", ")}`,
          status:               data.status,
          jobFrequency:         data.jobFrequency ?? null,
          rate:                 data.rate ?? null,
          billedHourlyRate:     Number(data.rate) > 0 ? billedHourly(Number(data.rate)) : null,
          rateFlexible:         data.rateFlexible === true || !data.rate,
          description:          data.description ?? "",
          startDate:            data.startDate ?? data.date ?? null,
          startDayOfWeek:       weekdayForDate(String(data.startDate ?? data.date ?? "")),
          endDate:              data.endDate || null,
          ongoing:              data.ongoing === true || !data.endDate,
          location:             location || null,
          daysOfWeek:           data.daysOfWeek ?? [],
          timeOfDay:            data.timeOfDay ?? [],
          careTypes:            data.careTypes ?? [],
          petsInHome:           data.petsInHome ?? null,
          smokingHousehold:     data.smokingHousehold ?? null,
          recipientsCount:      data.recipientsCount ?? null,
          caregiversNeeded:     data.caregiversNeeded ?? 1,
          hiredCount:           hiredBookings?.size ?? 0,
          pendingApplicantCount: pendingApps ? pendingApps.size : (data.applicantCount ?? 0),
          applicantCount:       data.applicantCount ?? 0,
          createdAt:            data.createdAt,
        };
      }));
      return { success: true, jobs, total: jobs.length };
    }

    // ── cancel_job_post ─────────────────────────────────────────────────────
    if (name === "cancel_job_post") {
      const { jobId, clientId } = input as Record<string, unknown>;
      if (!jobId || !clientId) return toolError("INVALID_INPUT", "jobId and clientId are required");
      const jpSnap = await db.collection("job_posts").doc(jobId as string).get();
      if (!jpSnap.exists) return toolError("NOT_FOUND", "Job post not found");
      const jp = jpSnap.data()!;
      if (jp.clientId !== clientId) return toolError("PERMISSION_DENIED", "This job post does not belong to you");
      // Matches the website's own cancelJobPost exactly (services/api.ts) — the
      // real status value is `cancelled`, not `closed` (which nothing ever
      // wrote); "already closed" means any non-"open" status, same as the
      // site's own Open/Closed tab split (PostsPage.tsx: closed = status !== 'open').
      if (jp.status !== "open") return toolError("INVALID_INPUT", "Job post is already closed");
      await jpSnap.ref.update({ status: "cancelled", updatedAt: nowIso });
      logAudit({ eventType: "job_post_cancelled", userId: clientId as string, data: { source: "mcp:cancel_job_post", jobId } }).catch(() => {});
      return { success: true, jobId };
    }

    // ── list_job_applicants ─────────────────────────────────────────────────
    if (name === "list_job_applicants") {
      const { jobId, clientId, includeDecided } = input as Record<string, unknown>;
      if (!jobId || !clientId) return toolError("INVALID_INPUT", "jobId and clientId are required");
      const jpSnap2 = await db.collection("job_posts").doc(jobId as string).get();
      if (!jpSnap2.exists) return toolError("NOT_FOUND", "Job post not found");
      if (jpSnap2.data()!.clientId !== clientId) return toolError("PERMISSION_DENIED", "Not authorized");
      // The panel (PostsPage.tsx openApplicantsPanel) lists pending
      // applications only, and labels each row from this family's
      // interviews/bookings with that caregiver — same data, same rule.
      const [appSnap3, ivSnap3, brSnap3] = await Promise.all([
        db.collection("job_applications").where("jobId", "==", jobId).where("clientId", "==", clientId).limit(25).get(),
        db.collection("video_interviews").where("clientId", "==", clientId).get().catch(() => null),
        db.collection("booking_requests").where("clientId", "==", clientId).get().catch(() => null),
      ]);
      const bookingByKey = new Map<string, { id: string; status: string; ms: number }>();
      for (const d of brSnap3?.docs ?? []) {
        const b = d.data();
        const key = `${b.caregiverId}_${b.jobId ?? b.interviewId ?? ""}`;
        const raw = b.updatedAt ?? b.createdAt;
        const ms = typeof raw === "string" ? Date.parse(raw) : (raw?.toMillis?.() ?? 0);
        const cur = bookingByKey.get(key);
        if (!cur || ms > cur.ms) bookingByKey.set(key, { id: d.id, status: String(b.status ?? ""), ms });
      }
      const applicants = await Promise.all(
        appSnap3.docs
          .filter((d) => includeDecided === true || (d.data().status ?? "pending") === "pending")
          .map(async (d) => {
            const app = d.data();
            const cgSnap = await db.collection("caregivers").doc(app.caregiverId as string).get();
            const cg = cgSnap.data() ?? {};
            // An interview scheduled from the caregiver's profile (no jobId)
            // still counts as an existing relationship — same as the panel.
            const iv = (ivSnap3?.docs ?? []).map((x) => x.data()).find((x) => x.caregiverId === app.caregiverId && (!x.jobId || x.jobId === jobId));
            const booking = bookingByKey.get(`${app.caregiverId}_${jobId}`);
            const isHired = booking?.status === "accepted";
            const hasBooking = !!booking;
            const interviewInProgress = !!iv && ["requested", "accepted", "scheduled", "confirmed"].includes(String(iv.status));
            const interviewDone = !!iv && iv.status === "completed";
            const locked = isHired || hasBooking || interviewInProgress || interviewDone;
            const label = isHired ? "Hired" : hasBooking ? "Booking Sent" : interviewDone ? "Interviewed" : interviewInProgress ? "Interview Sent" : null;
            return {
              applicationId:  d.id,
              caregiverName:  (app.caregiverName ?? cg.name ?? `${cg.firstName ?? ""} ${cg.lastName ?? ""}`.trim()) || "Unknown",
              caregiverId:    app.caregiverId,
              hourlyRate:     cg.hourlyRate ?? cg.rate ?? app.caregiverRate ?? null,
              proposedRate:   app.proposedRate ?? null,
              experience:     cg.experience ?? cg.yearsExperience ?? null,
              coverNote:      app.coverLetter ?? app.coverNote ?? null,
              status:         app.status ?? "pending",
              appliedAt:      app.appliedAt,
              rating:         cg.rating ?? null,
              // The panel's lock state: when locked, Request Interview / Decline are unavailable.
              locked,
              label,
              interviewStatus: iv?.status ?? null,
              bookingStatus:   booking?.status ?? null,
            };
          })
      );
      return { success: true, applicants, total: applicants.length };
    }

    // ── get_background_check_status ─────────────────────────────────────────
    if (name === "get_background_check_status") {
      const { caregiverId } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const cgBgSnap = await db.collection("caregivers").doc(caregiverId as string).get();
      if (!cgBgSnap.exists) return toolError("NOT_FOUND", "Care Provider not found");
      const bg = (cgBgSnap.data()?.backgroundCheckData ?? {}) as Record<string, unknown>;
      const status           = (bg.status as string | undefined) ?? null;
      const invitationStatus = (bg.invitationStatus as string | undefined) ?? null;
      const submitted        = !!bg.submittedAt || !!bg.checkrCandidateId;

      // Map raw Checkr state to a single friendly summary the agent can phrase.
      let summary: string;
      if (!submitted && !status)                                       summary = "not_started";
      else if (status === "clear")                                     summary = "passed";
      else if (status === "consider")                                  summary = "needs_review";
      else if (status === "suspended")                                 summary = "suspended";
      else if (invitationStatus === "expired" || invitationStatus === "canceled") summary = `invitation_${invitationStatus}`;
      else                                                             summary = "in_progress";

      logAudit({ eventType: "health_data_accessed", userId: caregiverId as string, data: { source: "mcp:get_background_check_status" } }).catch(() => {});
      return {
        success:          true,
        summary,
        status,
        invitationStatus,
        submittedAt:      bg.submittedAt ?? null,
        completedAt:      bg.completedAt ?? null,
        mvrIncluded:      !!bg.mvrIncluded,
      };
    }

    // ── get_payout_status ────────────────────────────────────────────────────
    // Live Stripe Connect setup status so the agent answers payout questions
    // truthfully (added 2026-07-14 after Evia falsely claimed payouts were live).
    // Firestore-only, like get_background_check_status: reads the flags the
    // stripeConnectWebhook stamps. Errs toward "not active" if a flag is missing,
    // so it never reports payouts live when they aren't.
    if (name === "get_payout_status") {
      const { caregiverId } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const cgPaySnap = await db.collection("caregivers").doc(caregiverId as string).get();
      if (!cgPaySnap.exists) return toolError("NOT_FOUND", "Care Provider not found");
      const { getCaregiverPayoutFields } = await import("../caregiverPrivate");
      const pay = await getCaregiverPayoutFields(caregiverId as string, (cgPaySnap.data() ?? {}) as Record<string, unknown>);
      const payoutsEnabled     = pay.payoutsEnabled === true;
      const chargesEnabled     = pay.chargesEnabled === true;
      const onboardingComplete = pay.stripeOnboardingComplete === true;
      const detailsSubmitted   = pay.detailsSubmitted === true;
      const hasStripeAccount   = !!pay.stripeAccountId;

      // The page's rule (CaregiverPaymentsPage fullyEnabled): "Bank account connected" only when
      // payouts AND charges are enabled; an account id alone is "Setup incomplete" (2026-10-01 —
      // this used to say "active" on payoutsEnabled OR onboardingComplete and never read chargesEnabled).
      const { caregiverPayoutsLive: payoutsLiveRule } = await import("../agents/caregiverAccessGate");
      let summary: string;
      if (payoutsLiveRule(pay as Record<string, unknown>)) summary = "active"; // Bank account connected (the one rule, sweep C2)
      else if (!hasStripeAccount)               summary = "not_started";   // link never opened
      else if (detailsSubmitted)                summary = "under_review";  // Stripe has details, still finishing
      else                                      summary = "incomplete";    // started but Stripe's form unfinished

      return {
        success:                  true,
        summary,
        payoutsEnabled,
        chargesEnabled,
        stripeOnboardingComplete: onboardingComplete,
        detailsSubmitted,
        hasStripeAccount,
        pageLabel: summary === "active" ? "Bank account connected" : hasStripeAccount ? "Setup incomplete" : "Not connected",
      };
    }

    // ── get_signup_completeness ──────────────────────────────────────────────
    // Final post-signup audit for BOTH roles (added 2026-07-14, founder ask).
    // Firestore-only: checks the canonical docs each role's finalization writes
    // (caregivers/{id} + private/payout + users/{uid}; users/{uid} +
    // senior_profiles/{uid} + carePlans/{uid}) so the agent reports real gaps
    // instead of guessing. Distinguishes hard gaps (`missing`, each with a fix
    // the agent can act on) from `optionalGaps` (never blockers).
    if (name === "get_signup_completeness") {
      const { caregiverId, clientId } = input as Record<string, unknown>;
      const filled = (v: unknown): boolean => {
        if (v === undefined || v === null) return false;
        if (typeof v === "string") return v.trim().length > 0;
        if (typeof v === "number") return v > 0;
        if (Array.isArray(v)) return v.length > 0;
        return true;
      };

      // ── Caregiver audit ────────────────────────────────────────────────────
      if (caregiverId) {
        const cgSnap = await db.collection("caregivers").doc(caregiverId as string).get();
        if (!cgSnap.exists) return toolError("NOT_FOUND", "Care Provider not found");
        const cg = (cgSnap.data() ?? {}) as Record<string, unknown>;
        const userSnap = await db.collection("users").doc(caregiverId as string).get().catch(() => null);
        const user = (userSnap?.data() ?? {}) as Record<string, unknown>;

        const missing: Array<{ item: string; detail: string; fix: string }> = [];
        const optionalGaps: string[] = [];

        // Profile fields (canonical caregivers/{uid} names — buildCaregiverProfileMirror)
        const profileChecks: Array<[string, boolean, string]> = [
          ["name",         filled(cg.name), "ask for it and save with update_caregiver_profile"],
          ["city",         filled(cg.city), "ask for it and save with update_caregiver_profile"],
          ["hourly rate",  filled(cg.hourlyRate), "ask for it and save with update_caregiver_profile"],
          ["experience",   filled(cg.yearsExperience) || filled(cg.experience), "ask for it and save with update_caregiver_profile"],
          ["services",     filled(cg.skills) || filled(cg.services) || filled(cg.specialties), "ask what care services they offer and save with update_caregiver_profile"],
          ["availability", filled(cg.availability) || filled(cg.weeklyAvailability), "ask for it and save with update_caregiver_availability"],
          ["job type",     filled(cg.jobType) || filled(cg.jobTypes), "ask full-time/part-time/one-time and save with update_caregiver_profile"],
          ["email",        filled(cg.email) || filled(user.email), "ask for it and save with update_caregiver_profile"],
        ];
        for (const [item, ok, fix] of profileChecks) {
          if (!ok) missing.push({ item: `profile: ${item}`, detail: `The ${item} field on their profile is empty.`, fix });
        }
        // The bio is a required wizard step on both doors (≥150 characters, no skip — 2026-10-11).
        if (!filled(cg.bio)) {
          missing.push({ item: "profile: bio", detail: "Their bio is empty — a few words in their own words, any length up to 1,000 characters.", fix: "ask for it and save with update_caregiver_profile" });
        }
        if (!filled(cg.photo) && !filled(cg.profilePhoto) && !filled(cg.photoURL)) {
          missing.push({
            item: "profile photo",
            detail: "No profile photo — families see a blank avatar.",
            fix: "send_onboarding_link (linkType caregiver_photo)",
          });
        }
        // (No certifications check: the site's wizard never asks for them —
        // removed 2026-09-27. Transportation is the service + the driving record, nothing
        // to suggest here.)

        // Gates — the ONE membership rule, on the record the site reads
        // (dbService.getUser spreads users then caregivers — the caregiver doc wins; sweep C1 2026-10-11).
        const { isCaregiverMembershipActive, caregiverPayoutsLive } = await import("../agents/caregiverAccessGate");
        const membershipActive = isCaregiverMembershipActive({ ...user, ...cg });
        if (!membershipActive) {
          missing.push({
            item: "membership payment",
            detail: `Their ${caregiverAnnualAmount()}/yr membership hasn't been recorded as paid.`,
            fix: "send_onboarding_link (linkType caregiver_membership)",
          });
        }
        const bg = (cg.backgroundCheckData ?? {}) as Record<string, unknown>;
        const bgStarted = filled(bg.status) || filled(bg.submittedAt) || filled(bg.checkrCandidateId);
        let backgroundCheck: string;
        if (bg.status === "clear") backgroundCheck = "cleared";
        else if (bgStarted)        backgroundCheck = "in_progress";
        else {
          backgroundCheck = "not_started";
          missing.push({
            item: "background check",
            detail: "Their background check hasn't been started.",
            fix: "send_onboarding_link (linkType caregiver_background_check)",
          });
        }
        const { getCaregiverPayoutFields } = await import("../caregiverPrivate");
        const pay = await getCaregiverPayoutFields(caregiverId as string, cg);
        // The Payouts page's rule: payouts AND charges enabled (sweep C2, 2026-10-11).
        const payoutsLive = caregiverPayoutsLive(pay as Record<string, unknown>);
        if (!payoutsLive) {
          missing.push({
            item: "payout setup",
            detail: pay.stripeAccountId
              ? "They started Stripe payout setup but haven't finished (bank/terms pending) — they can't get paid yet."
              : "Stripe payout setup hasn't been started — they can't get paid yet.",
            fix: "send_onboarding_link (linkType caregiver_payouts)",
          });
        }
        const visibleToFamilies = cg.onboardingStatus === "profile_complete";
        if (!visibleToFamilies) {
          missing.push({
            item: "profile visibility",
            detail: "Their profile isn't marked complete yet, so families can't find them in search. This usually resolves when the steps above are finished.",
            fix: "finish the remaining signup steps; if everything else is done, contact_support so the team can activate them",
          });
        }

        return {
          success: true,
          role: "caregiver",
          complete: missing.length === 0,
          missing,
          optionalGaps,
          status: {
            membershipActive,
            backgroundCheck,
            payoutsLive,
            visibleToFamilies,
          },
        };
      }

      // ── Client / family audit ──────────────────────────────────────────────
      if (clientId) {
        const uSnap = await db.collection("users").doc(clientId as string).get();
        if (!uSnap.exists) return toolError("NOT_FOUND", "User not found");
        const u = (uSnap.data() ?? {}) as Record<string, unknown>;
        const seniorSnap = await db.collection("senior_profiles").doc(clientId as string).get().catch(() => null);
        const senior = seniorSnap?.exists ? (seniorSnap.data() ?? {}) as Record<string, unknown> : null;
        const planSnap = await db.collection("carePlans").doc(clientId as string).get().catch(() => null);

        const missing: Array<{ item: string; detail: string; fix: string }> = [];
        const optionalGaps: string[] = [];

        // Matches checkClientAccessGate/the website's hasActiveMembership():
        // 'trialing' counts as active too — this was missing, so a client
        // still in their trial got wrongly told membership wasn't active.
        const membershipActive = u.subscriptionActive === true || u.membershipStatus === "active" || u.membershipStatus === "trialing";
        if (!membershipActive) {
          missing.push({
            item: "membership payment",
            detail: `Their ${clientMonthlyAmount()}/mo membership isn't active — RosalyCares can't start the care provider search without it.`,
            fix: "send_onboarding_link (linkType client_payment)",
          });
        }
        if (!senior || !filled(senior.name)) {
          missing.push({
            item: "care recipient profile",
            detail: "There's no profile for the person receiving care (name/needs).",
            fix: "ask who the care is for and save with create_senior_profile",
          });
        } else {
          if (!filled(senior.needs)) {
            missing.push({
              item: "care needs",
              detail: `${senior.name}'s profile has no care needs listed — matching can't rank care providers well.`,
              // No tool currently patches senior_profiles.needs for an EXISTING
              // senior (only create_senior_profile sets it, at creation time) —
              // flagged as a pre-existing gap, not fixed here.
              fix: "ask what help they need — care needs is set at profile creation (create_senior_profile); there is no tool to patch it afterward yet",
            });
          }
          if (!filled(senior.location) && !filled(senior.zipCode)) {
            missing.push({
              item: "care location",
              detail: "No city/ZIP on the care recipient's profile — needed to match nearby care providers.",
              // Same gap as above — senior_profiles.location/zipCode has no
              // post-creation edit path either.
              fix: "ask for the city or ZIP — location is set at profile creation (create_senior_profile); there is no tool to patch it afterward yet",
            });
          }
        }
        if (!planSnap?.exists) {
          optionalGaps.push("care plan (built automatically from intake — if absent, offer to capture their needs with update_care_plan)");
        }
        if (!filled(u.name)) optionalGaps.push("account holder's name");

        return {
          success: true,
          role: "client",
          complete: missing.length === 0,
          missing,
          optionalGaps,
          status: { membershipActive, hasCareRecipientProfile: !!senior, hasCarePlan: !!planSnap?.exists },
        };
      }

      return toolError("INVALID_INPUT", "caregiverId or clientId is required");
    }

    // ── update_caregiver_availability ───────────────────────────────────────
    if (name === "update_caregiver_availability") {
      // The Calendar page's Update Availability modal (2026-09-30): the grid's
      // taps applied to the current grid, then the modal's ONE write —
      // caregivers.weeklyAvailability as the whole week of canonical slots
      // (blocksToWeeklySlots). No day list, no preferred time of day.
      const { caregiverId, set, add, remove } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const cgSnap6 = await db.collection("caregivers").doc(caregiverId as string).get();
      if (!cgSnap6.exists) return toolError("NOT_FOUND", "Care Provider not found");
      const gridMod = await import("../agents/caregiverAvailabilityGrid");
      const current = gridMod.gridFromWeekly(cgSnap6.data()?.weeklyAvailability);
      const asMap = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, string[] | "all">) : undefined);
      const patch = { set: asMap(set), add: asMap(add), remove: asMap(remove) };
      if (!patch.set && !patch.add && !patch.remove) return toolError("INVALID_INPUT", "Pass set, add, or remove (day → blocks)");
      const { grid, unknownDays } = gridMod.applyGridPatch(current, patch);
      if (unknownDays.length) return toolError("INVALID_INPUT", `Unknown day(s): ${unknownDays.join(", ")} — use monday…sunday`);
      if (gridMod.gridsEqual(grid, current)) return { success: true, changed: false, grid, text: gridMod.gridText(grid), note: "Already set that way — nothing written." };
      await cgSnap6.ref.update({ weeklyAvailability: gridMod.weeklyFromGrid(grid) });
      logAudit({ eventType: "caregiver_availability_updated", userId: caregiverId as string, data: { source: "mcp:update_caregiver_availability", set, add, remove } }).catch(() => {});
      return { success: true, changed: true, grid, text: gridMod.gridText(grid), note: "Saved — read the grid back to them in one line per changed day." };
    }

    // ── browse_job_board ────────────────────────────────────────────────────
    // The Jobs page's two forms as scripted flows (agents/caregiverJobFlows.ts).
    if (name === "start_apply_flow" || name === "start_interview_reschedule_flow") {
      const { caregiverId, jobId, interviewId, phone: flowPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, flowPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const sessionDoc = (await db.collection("agent_sessions").doc(sess.phone).get()).data() ?? {};
      const session = { ...sessionDoc, caregiverId, chatId: sess.chatId } as unknown as import("../linq/client").AgentSession;
      const flows = await import("../agents/caregiverJobFlows");
      if (name === "start_apply_flow") {
        // Numbers from the last texted list, else the job just shown / just
        // noticed — the model never guesses an id (2026-09-27 live: it did, the
        // flow said "no longer open" about a job the board was showing).
        const { resolveJobRef, sendJobList } = await import("../agents/jobBoardText");
        const resolved = resolveJobRef(sessionDoc as Record<string, unknown>, { jobId, number: (input as Record<string, unknown>).number });
        if (!resolved) {
          await (await import("../linq/client")).sendMessage(sess.chatId, "Which job? Here's what's open near you:");
          await sendJobList(sess.phone, sess.chatId, caregiverId as string);
          return { success: true, started: false, reason: "no_job_ref", note: "The list was texted so they can answer with a number — send nothing else." };
        }
        const r = await flows.startApplyFlow(sess.phone, sess.chatId, session, { caregiverId: caregiverId as string, jobId: resolved });
        return { success: true, started: r.started, reason: r.reason ?? null, note: r.started ? "The first step was texted to the care provider — send nothing else this turn." : "The care provider was already told why it didn't start — send nothing else." };
      }
      if (!interviewId) return toolError("INVALID_INPUT", "interviewId is required");
      const r = await flows.startInterviewRescheduleFlow(sess.phone, sess.chatId, session, { caregiverId: caregiverId as string, interviewId: interviewId as string });
      return { success: true, started: r.started, reason: r.reason ?? null, note: r.started ? "The first step was texted to the care provider — send nothing else this turn." : "The care provider was already told why it didn't start — send nothing else." };
    }

    // The Jobs page, as data (agents/jobBoardPage.ts mirrors JobBoard.tsx).
    if (name === "browse_job_board") {
      const { caregiverId, sort, limit, filters, more, refine, phone: bPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      // Self-sending (2026-09-27): the list goes out verbatim from the tool —
      // the reply post-processor used to rewrite the model's list into "I
      // found a few options, which one?" and the caregiver never saw a job.
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, bPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const { sendJobList } = await import("../agents/jobBoardText");
      const { normalizeJobBoardFilters } = await import("../agents/jobBoardPage");
      // The sidebar's own option sets only (B3): unknown values are dropped, never guessed.
      const r = await sendJobList(sess.phone, sess.chatId, caregiverId as string, {
        sort:    sort === "nearest" ? "nearest" : "newest",
        limit:   typeof limit === "number" && limit > 0 ? Math.floor(limit) : undefined,
        filters: normalizeJobBoardFilters(filters),
        more:    more === true,
        refine:  refine === true,
      });
      return {
        success: r.sent, sent: r.sent, count: r.count, total: r.total, remaining: r.remaining, jobs: r.items,
        filters: r.filters, filtersLabel: r.filtersLabel || null,
        note: "The numbered list was texted to the care provider — send nothing else this turn. They answer with a number, or MORE for the next page.",
      };
    }

    if (name === "get_job_details") {
      const { caregiverId, jobId, number, phone: dPhone } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { findCaregiverSession } = await import("../agents/caregiverAccessGate");
      const sess = await findCaregiverSession(caregiverId as string, dPhone);
      if (!sess) return toolError("NOT_FOUND", "No RosalyCares conversation found for this care provider");
      const sessionDoc = (await db.collection("agent_sessions").doc(sess.phone).get()).data() ?? {};
      const { resolveJobRef, sendJobDetails, sendJobList } = await import("../agents/jobBoardText");
      const resolved = resolveJobRef(sessionDoc as Record<string, unknown>, { jobId, number });
      if (!resolved) {
        await (await import("../linq/client")).sendMessage(sess.chatId, "Which job? Here's what's open near you:");
        await sendJobList(sess.phone, sess.chatId, caregiverId as string);
        return { success: true, shown: false, reason: "no_job_ref", note: "The list was texted so they can answer with a number — send nothing else." };
      }
      const r = await sendJobDetails(sess.phone, sess.chatId, caregiverId as string, resolved);
      return { success: true, shown: r.ok, reason: r.reason ?? null, jobId: resolved, note: r.ok ? "The details were texted — send nothing else this turn." : "They were told the job is no longer available — send nothing else." };
    }

    if (name === "hide_job") {
      const { caregiverId, jobId } = input as Record<string, unknown>;
      if (!caregiverId || !jobId) return toolError("INVALID_INPUT", "caregiverId and jobId are required");
      const jobSnap = await db.collection("job_posts").doc(jobId as string).get();
      if (!jobSnap.exists) return toolError("NOT_FOUND", "Job post not found");
      const { setJobHidden } = await import("../agents/jobBoardPage");
      await setJobHidden(caregiverId as string, jobId as string, true);
      return { success: true, jobId, hidden: true, message: "Job hidden" };
    }

    if (name === "unhide_job") {
      const { caregiverId, jobId } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { setJobHidden, loadHiddenJobs } = await import("../agents/jobBoardPage");
      if (!jobId) {
        const hidden = await loadHiddenJobs(caregiverId as string);
        if (!hidden) return toolError("NOT_FOUND", "Care Provider not found");
        return { success: true, hiddenJobs: hidden, total: hidden.length };
      }
      await setJobHidden(caregiverId as string, jobId as string, false);
      return { success: true, jobId, hidden: false, message: "Job unhidden" };
    }

    // ── get_my_applications — JobBoard.tsx My Applications tab ──────────────
    if (name === "get_my_applications") {
      const { caregiverId } = input as Record<string, unknown>;
      if (!caregiverId) return toolError("INVALID_INPUT", "caregiverId is required");
      const { rateLabel: rateLabelFor } = await import("../agents/jobBoardPage");
      const [myAppSnap, ivSnap] = await Promise.all([
        db.collection("job_applications").where("caregiverId", "==", caregiverId).orderBy("appliedAt", "desc").get(),
        db.collection("video_interviews").where("caregiverId", "==", caregiverId).get(),
      ]);
      const interviewsByJob = new Map<string, Record<string, unknown>>();
      for (const d of ivSnap.docs) { const iv = d.data(); if (iv.jobId) interviewsByJob.set(iv.jobId as string, iv); }
      const STATUS_LABEL: Record<string, string> = { pending: "Pending", accepted: "Accepted", rejected: "Declined by client", withdrawn: "Withdrawn by you" };
      const IV_LABEL: Record<string, string> = { pending: "Interview Pending", requested: "Interview Pending", scheduled: "Interview Pending", accepted: "Interview Confirmed", confirmed: "Interview Confirmed", completed: "Interview Completed", declined: "Interview Declined", cancelled: "Interview Cancelled" };
      // The tab lists pending + closed (rejected / withdrawn) only. An ACCEPTED
      // application means the family sent a booking after the interview — it
      // lives on the Interviews tab / Bookings page, not here.
      const applications = myAppSnap.docs.filter((d) => ["pending", "rejected", "withdrawn"].includes(String(d.data().status ?? "pending"))).map((d) => {
        const app = d.data();
        const iv = interviewsByJob.get(app.jobId as string);
        const ivStatus = (iv?.status as string | undefined) ?? null;
        const status = (app.status as string) ?? "pending";
        const appliedAt = app.appliedAt;
        return {
          applicationId: d.id,
          jobId:         app.jobId,
          jobTitle:      app.jobTitle ?? "Care needed",
          jobLocation:   app.jobLocation ?? null,
          // The tab shows the family's name only once an interview is linked.
          clientName:    iv ? (app.clientName ?? null) : null,
          rate:          rateLabelFor({ rate: app.jobRate, rateFlexible: app.jobRateFlexible }),
          status,
          statusLabel:   STATUS_LABEL[status] ?? status,
          tab:           status === "pending" ? "Pending" : "Closed",
          interviewStatus: ivStatus ? (IV_LABEL[ivStatus] ?? "Interview Scheduled") : null,
          jobFrequency:  app.jobFrequency ?? null,
          jobCareTypes:  Array.isArray(app.jobCareTypes) ? app.jobCareTypes : [],
          jobDaysOfWeek: Array.isArray(app.jobDaysOfWeek) ? app.jobDaysOfWeek : [],
          coverLetter:   app.coverLetter ?? "",
          appliedAt:     typeof appliedAt?.toDate === "function" ? appliedAt.toDate().toISOString() : (appliedAt ?? null),
          canWithdraw:   status === "pending" && !(ivStatus && ["pending", "requested", "scheduled", "accepted", "confirmed"].includes(ivStatus)),
        };
      });
      return {
        success: true, applications, total: applications.length, page: "/care-provider/jobs?tab=applications",
        // The tab's own empty state, so Evia says what the page says.
        ...(applications.length === 0 ? { emptyText: "No applications yet.", emptyAction: "Browse available jobs" } : {}),
      };
    }

    // ── get_pending_timesheets ──────────────────────────────────────────────
    if (name === "get_pending_timesheets") {
      // The website's Timesheets page (Payments.tsx), exactly — see agents/timesheetsPage.ts.
      const { clientId, tab, from, to } = input as Record<string, unknown>;
      if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
      const { readTimesheetsPage } = await import("../agents/timesheetsPage");
      const page = await readTimesheetsPage(clientId as string, {
        tab: tab === "history" ? "history" : "needs_review",
        ...(typeof from === "string" && from ? { from } : {}),
        ...(typeof to === "string" && to ? { to } : {}),
      });
      return { success: true, ...page, total: page.rows.length };
    }

    if (name === "get_care_journal_client") {
      // The caregiver's notes from completed visits — shifts.notesLog + the closing
      // note — exactly what the Past Bookings card shows and the recap texts carry.
      // Replaced the legacy care_journal read (2026-09-20): nothing on the site writes
      // or shows that collection. No orderBy: two equality filters + a JS sort avoids
      // a composite index.
      const { clientId } = input as Record<string, unknown>;
      if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
      const limit9 = Math.min((input.limit as number) ?? 5, 20);
      logAudit({ eventType: "health_data_accessed", userId: clientId as string, data: { source: "mcp:get_care_journal_client" } }).catch(() => {});
      const vSnap = await db.collection("shifts").where("clientId", "==", clientId as string).where("status", "==", "completed").limit(60).get();
      const entries = vSnap.docs
        .map((d): Record<string, unknown> & { id: string } => ({ ...(d.data() as Record<string, unknown>), id: d.id }))
        .sort((a, b) => String(b.completedAt ?? b.date ?? "").localeCompare(String(a.completedAt ?? a.date ?? "")))
        .slice(0, limit9)
        .map((sh) => {
          const log = (Array.isArray(sh.notesLog) ? sh.notesLog : []) as Array<{ at?: string; text?: string }>;
          const closing = typeof sh.completionNotes === "string" && sh.completionNotes.trim() ? sh.completionNotes.trim() : null;
          const notes = [...log.map((n) => String(n.text ?? "").trim()).filter(Boolean), ...(closing ? [closing] : [])];
          return {
            shiftId:       sh.id,
            date:          sh.date ?? null,
            timestamp:     sh.completedAt ?? sh.date ?? null,
            caregiverName: sh.caregiverName ?? "Caregiver",
            notes:         notes.length ? notes.join(" | ") : null,
            notesLog:      log,
            closingNote:   closing,
            tasksDone:     Array.isArray(sh.tasksCompleted) ? sh.tasksCompleted.length : 0,
          };
        });
      return { success: true, entries, total: entries.length, instruction: "These are the care provider's own words from completed visits (the Past Bookings card). Quote or paraphrase them only; never add observations about how anyone is doing. A visit with notes: null had no notes — say so." };
    }

    // ── get_payment_update_link ─────────────────────────────────────────────
    if (name === "get_payment_update_link") {
      // The Payment Method tab (Payments.tsx): customers/{uid}.stripeCustomerId decides
      // "Add a card" (→ the membership page) vs "Manage payment method" (Stripe Billing
      // Portal, back to /client/payments); "Card on file" is the live Stripe check the
      // page makes (v1-getPaymentMethodStatus, shared as getPaymentMethodStatusFor).
      const { clientId } = input as Record<string, unknown>;
      if (!clientId) return toolError("INVALID_INPUT", "clientId is required");
      const custSnap = await db.collection("customers").doc(clientId as string).get().catch(() => null);
      const stripeCustomerId = custSnap?.data()?.stripeCustomerId as string | undefined;
      const appUrl = getAppUrl();
      let card: { hasCard: boolean; brand?: string | null; last4?: string | null } = { hasCard: false };
      try {
        const { getPaymentMethodStatusFor } = await import("../stripe");
        card = await getPaymentMethodStatusFor(clientId as string);
      } catch (err) {
        console.warn("get_payment_update_link: card status check failed", err instanceof Error ? err.message : err);
      }
      if (!stripeCustomerId) {
        return {
          success: true, hasCard: false, cardOnFile: null, action: "add_card", url: `${appUrl}/client/membership`,
          message: "No card on file — the page's 'Add a card' sends the family to the membership page to add one. Send them that link; never ask for card details.",
        };
      }
      const { getStripeClient } = await import("../stripe");
      const session = await getStripeClient().billingPortal.sessions.create({
        customer:   stripeCustomerId,
        return_url: `${appUrl}/client/payments`,
      });
      logAudit({ eventType: "billing_portal_opened", userId: clientId as string, data: { source: "mcp:get_payment_update_link" } }).catch(() => {});
      return {
        success: true, hasCard: card.hasCard,
        cardOnFile: card.hasCard ? { brand: card.brand ?? null, last4: card.last4 ?? null } : null,
        action: card.hasCard ? "manage_payment_method" : "add_card",
        url: session.url, expiresIn: "5 minutes",
      };
    }

    if (name === "retry_shift_payment") {
      const { appointmentId, clientId } = input as Record<string, unknown>;
      if (!appointmentId || !clientId) return toolError("INVALID_INPUT", "appointmentId and clientId are required");

      const ref  = db.collection("shiftHours").doc(appointmentId as string);
      const snap = await ref.get();
      if (!snap.exists) return toolError("NOT_FOUND", "No shift record found for that appointment.");
      const shift = snap.data()!;
      if (shift.clientId !== clientId) return toolError("PERMISSION_DENIED", "This visit doesn't belong to this family.");
      if (shift.status !== "payment_failed") {
        return toolError(
          "INVALID_INPUT",
          `This visit's payment is not in a failed state (current status: ${shift.status}). ` +
          "Nothing to retry — if they think a payment is wrong, check get_pending_timesheets.",
        );
      }

      const retry = await resetShiftPaymentForRetry({
        appointmentId: appointmentId as string,
        shiftRef: ref,
        shift,
      });
      logAudit({ eventType: "shift_payment_retried", userId: clientId as string, data: { source: "mcp:retry_shift_payment", appointmentId, retryCount: retry.retryCount } }).catch(() => {});
      return {
        success: true,
        appointmentId,
        guidance:
          "The payment is being retried now. Tell the family you've re-run it and you'll let them know if it " +
          "fails again — do NOT promise it succeeded; the charge happens asynchronously. If it fails again, " +
          "send get_payment_update_link so they can fix their card.",
      };
    }

    // ── send_onboarding_link ────────────────────────────────────────────────
    if (name === "send_onboarding_link") {
      const { linkType, phone } = input as Record<string, unknown>;
      if (!phone) return toolError("INVALID_INPUT", "phone is required");
      const validTypes = [
        "client_payment", "client_identity", "caregiver_membership",
        "caregiver_photo", "caregiver_background_check", "caregiver_payouts",
      ];
      if (!linkType || !validTypes.includes(linkType as string)) {
        return toolError("INVALID_INPUT", `linkType must be one of: ${validTypes.join(", ")}`);
      }
      try {
        const { runSendOnboardingLinkAction } = await import("../agents/actions/sendOnboardingLinkAction");
        return await runSendOnboardingLinkAction(
          { phone, linkType },
          {
            caller: "mcp",
            role: linkType === "client_payment" || linkType === "client_identity" ? "client" : "caregiver",
            phone: phone as string,
          },
        );
      } catch (err) {
        console.error("send_onboarding_link error:", err);
        return toolError("UNAVAILABLE", "Couldn't generate that link right now — try again in a moment.");
      }
    }

    // ── save_onboarding_field (U1) ──────────────────────────────────────────
    // The agent loop's per-field write during onboarding. Session-only mutation:
    // merges one field into agent_sessions/{phone}.onboardingData and returns the
    // required fields still missing for that role.
    if (name === "save_onboarding_field") {
      const { phone, role } = input as Record<string, unknown>;
      const fieldNameInput = (input as Record<string, unknown>).fieldName;
      const fieldValue = (input as Record<string, unknown>).fieldValue;
      if (!phone) return toolError("INVALID_INPUT", "phone is required");
      if (role !== "client" && role !== "caregiver") {
        return toolError("INVALID_INPUT", "role must be 'client' or 'caregiver'");
      }
      if (typeof fieldNameInput !== "string" || !fieldNameInput.trim()) {
        return toolError("INVALID_INPUT", "fieldName is required");
      }
      const { resolveOnboardingFieldName, allowedFieldNamesForRole, missingRequiredFields, normalizeOnboardingFieldValue, isNumericOnboardingField, coerceNumericOnboardingField, CAREGIVER_JOB_TYPES } = await import("../agents/onboardingContract");
      // Near-miss keys ('smoking', 'pets', 'description') resolve onto the
      // contract key; a real unknown is rejected WITH the allowed list so the
      // model can retry with the right key instead of telling the family
      // "I hit a snag" (live 2026-09-26: three answers lost this way).
      const fieldName = resolveOnboardingFieldName(role, fieldNameInput.trim());
      if (!fieldName) {
        return toolError(
          "INVALID_INPUT",
          `'${fieldNameInput}' is not a collectable onboarding field for a ${role}. Retry with exactly one of: ` +
          `${allowedFieldNamesForRole(role).join(", ")}. (Smoking → smokingHousehold, pets → petsInHome, the note/description for care providers → ${role === "client" ? "jobDescription" : "bio"}.)`,
        );
      }
      if (fieldValue === undefined || fieldValue === null || fieldValue === "") {
        return toolError("INVALID_INPUT", "fieldValue is required");
      }
      // Numeric fields (daysPerWeek/hoursPerDay/age) must coerce to an in-range
      // number — never persist prose into them (a prod session stored
      // daysPerWeek: "santa clara" and the intake showed "santa clara days/week").
      if (isNumericOnboardingField(fieldName) && coerceNumericOnboardingField(fieldName, fieldValue) === null) {
        return {
          ok: true,
          saved: false,
          invalidValue: true,
          guidance: `"${String(fieldValue)}" isn't a valid ${fieldName} value — it must be a number. Re-read their message; if it doesn't actually answer ${fieldName}, save it to the right field instead and ask for ${fieldName} naturally.`,
        };
      }
      // The email must actually look like an email — for a family it's the sole
      // account-recovery channel if the phone is ever lost; for a caregiver it's
      // where Checkr and Stripe write (the wizard checks the same shape). A
      // malformed save can't silently count as "collected" (both roles since
      // 2026-10-11; format validation, not intent parsing).
      if (fieldName === "email" && typeof fieldValue === "string" && !/^\S+@\S+\.\S+$/.test(fieldValue.trim())) {
        return {
          ok: true,
          saved: false,
          invalidValue: true,
          guidance: `"${fieldValue}" doesn't look like a valid email address — ask them for it again.`,
        };
      }
      // A care provider's name is first AND last, like the site's signup (founder, 2026-10-24) —
      // a single word is never saved as the name.
      if (role === "caregiver" && fieldName === "name" && typeof fieldValue === "string" && fieldValue.trim().split(/\s+/).length < 2) {
        return {
          ok: true,
          saved: false,
          invalidValue: true,
          guidance: `"${fieldValue.trim()}" is a first name only — ask for their last name too and save the full name (first and last are both required).`,
        };
      }
      // Wizard-parity value rules for the client's job post (ClientJobPostingWizard.tsx
      // canAdvanceAt + createJobPosting): the answer is validated/canonicalized
      // here, at save time, so the stored draft is exactly what the site stores.
      //   rate — a number > 0; the wizard has NO "flexible" option.
      //   startDate — ISO yyyy-mm-dd (a date input, clamped to today).
      //   emergencyContactPhone — >=10 digits, stored as (555) 000-0000.
      let clientNormalizedOverride: unknown = undefined;
      if (role === "client" && fieldName === "rate") {
        const { coerceClientRate } = await import("../agents/onboardingContract");
        const n = coerceClientRate(fieldValue);
        if (n === null) {
          return {
            ok: true,
            saved: false,
            invalidValue: true,
            guidance: `"${String(fieldValue)}" isn't a number, and there's no "flexible" option for the hourly rate — the job post needs a dollar figure. Gently mention that families in the area typically pay $22–$30/hr and ask what number they'd be comfortable starting at (they can always adjust it later). Save the number as rate.`,
          };
        }
        clientNormalizedOverride = n;
      }
      if (role === "client" && fieldName === "startDate") {
        const { normalizeStartDateToISO } = await import("../agents/clientJobPostingContract");
        const { businessTodayStr } = await import("../utils/scheduledTime");
        let iso = normalizeStartDateToISO(fieldValue);
        if (!iso && typeof fieldValue === "string" && fieldValue.trim()) {
          // Free-form ("next Monday", "June 1") → resolve with the quick model,
          // anchored to the real business-date today (same technique as
          // jobPostingFlow's start-date step), then canonicalize again.
          try {
            const { quickComplete } = await import("../utils/openaiClient");
            const todayIso = businessTodayStr();
            const todayDow = new Date().toLocaleDateString("en-US", { timeZone: "America/Los_Angeles", weekday: "long" });
            const resolved = await quickComplete(
              `Today is ${todayDow}, ${todayIso}. The user said when they want care to start. Reply with ONLY the date in YYYY-MM-DD format, relative to today. ` +
              "If they mean right away (ASAP/now/soon/immediately), reply ASAP. If no date can be determined, reply UNKNOWN.",
              fieldValue,
              { maxTokens: 12 },
            );
            iso = normalizeStartDateToISO(resolved.trim());
          } catch (err) {
            console.error("save_onboarding_field: startDate resolution failed:", err);
          }
        }
        if (!iso) {
          return {
            ok: true,
            saved: false,
            invalidValue: true,
            guidance: `Couldn't turn "${String(fieldValue)}" into a calendar date. Ask again, naturally, for roughly when they'd like care to start — right away, or a specific date — and save that answer as startDate.`,
          };
        }
        clientNormalizedOverride = iso;
      }
      if (role === "client" && fieldName === "emergencyContactPhone") {
        const { formatWizardPhone } = await import("../agents/clientJobPostingContract");
        const formatted = formatWizardPhone(fieldValue);
        if (!formatted) {
          return {
            ok: true,
            saved: false,
            invalidValue: true,
            guidance: `"${String(fieldValue)}" isn't a complete phone number (it needs 10 digits). Ask for the emergency contact's full phone number, including area code.`,
          };
        }
        clientNormalizedOverride = formatted;
      }
      // Canonicalize enum-ish values the model may save in free-form casing
      // ("Full time" → "full_time"); otherwise the raw string is copied onto the
      // caregiver doc where matching expects occasional|part_time|full_time.
      // The recipient photo is a picture the family attached — the inbound media
      // handler stores it and fills this field itself. A typed reply is never a
      // photo (a prod account ended up with photoURL "skipped" → broken avatar).
      if (fieldName === "careRecipientPhotoURL" && !/^https?:\/\//i.test(String(fieldValue ?? "").trim())) {
        return {
          ok: true,
          saved: false,
          invalidValue: true,
          guidance: `careRecipientPhotoURL only takes the link of a photo the family actually attached — it is filled automatically when a picture comes in. "${String(fieldValue)}" is a typed reply, not a photo: save nothing for it. The photo is optional, so if they'd rather skip it just move on; they can text a picture any time or add one later from Account Settings.`,
        };
      }
      const normalizedValue = clientNormalizedOverride !== undefined
        ? clientNormalizedOverride
        : normalizeOnboardingFieldValue(fieldName, fieldValue);
      if (fieldName === "jobType" && typeof normalizedValue === "string" && !CAREGIVER_JOB_TYPES.has(normalizedValue)) {
        console.info("save_onboarding_field: jobType value not canonical after normalization — keeping raw", { phone, raw: fieldValue });
      }
      let onboardingDataPatch: Record<string, unknown> = { [fieldName]: normalizedValue };
      // Client care needs = the Care Plan page's fixed category pills (site
      // taxonomy, careNeedsTaxonomy.ts) — never the family's raw words. Live
      // 2026-09-26: "Occasional" (the frequency answer) was stored as the care
      // need "occasional help", which counted as answered, so the "what kind
      // of help" question was skipped entirely and the Care Plan showed a
      // bogus pill. Canonicalize at save time; if NOTHING maps, the answer is
      // not a care need at all — refuse it and steer the model back.
      // Medication instructions never reach a caregiver in the description (2026-10-04) — one
      // shared rule with the site's own boxes; the family hears the same line.
      if (role === "client" && fieldName === "jobDescription" && isMedicationInstruction(fieldValue)) {
        return {
          ok: true,
          saved: false,
          invalidValue: true,
          guidance: `Not saved — it contains medication instructions. Tell them, in these words: "${MEDICATION_INSTRUCTION_MESSAGE}" Then ask for the description again, or move on if they'd rather skip it. Never suggest what to write instead.`,
        };
      }
      // No phone number, email or link in the public details (2026-11-09) — same refusal, same line, both doors.
      if (role === "client" && fieldName === "jobDescription" && containsContactDetails(fieldValue)) {
        return {
          ok: true,
          saved: false,
          invalidValue: true,
          guidance: `Not saved — it contains a phone number, email or link. Tell them, in these words: "${CONTACT_DETAILS_MESSAGE}" Then ask for the description again, or move on if they'd rather skip it. Never suggest what to write.`,
        };
      }
      let careNeedsGuidance = "";
      if (role === "client" && fieldName === "careNeeds") {
        // The website's "What type of care is needed? Select all that apply." —
        // the same eight the caregiver side offers, by name, nothing underneath
        // (2026-10-04). Names or the family's words → the eight, MERGED onto what's
        // saved ({"replace": [...]} swaps the list), medical never a need, off-list
        // not saved; the result tells the model what landed and what didn't.
        const { canonicalizeCareNeeds } = await import("../agents/careNeedsTaxonomy");
        const { serviceLabels, serviceMenuText, orderedCanonicalServices } = await import("../agents/caregiverServiceLabels");
        const replaceReq = fieldValue && typeof fieldValue === "object" && !Array.isArray(fieldValue) && Array.isArray((fieldValue as Record<string, unknown>).replace);
        const rawInput = replaceReq ? (fieldValue as Record<string, unknown>).replace : fieldValue;
        const rawTerms = (Array.isArray(rawInput) ? rawInput : [rawInput]).map((t) => String(t ?? "").trim()).filter(Boolean);
        const prevSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const prevNeeds = replaceReq ? [] : (((prevSnap.data()?.onboardingData ?? {}) as Record<string, unknown>).careNeeds as unknown[] | undefined) ?? [];
        let canon: Awaited<ReturnType<typeof canonicalizeCareNeeds>> = { careNeeds: [], careNeedDetails: {}, medical: [], unmapped: [], unresolved: rawTerms };
        try { if (rawTerms.length) canon = await canonicalizeCareNeeds(rawTerms); }
        catch (err) { console.error("save_onboarding_field: care-needs canonicalization failed:", err); }
        const merged = orderedCanonicalServices([...prevNeeds, ...canon.careNeeds]);
        const q = (xs: string[]) => xs.map((x) => `"${x}"`).join(", ");
        const medicalNote = canon.medical.length
          ? ` ${q(canon.medical)} is medical care — care providers here don't administer medication or give medical treatment, so it is NOT a care need and was not saved. Say so plainly; the closest on the list is Medication Reminders Only (reminding when it's time to take them, not giving them) — ask whether THAT fits before saving it.`
          : "";
        const unmappedNote = canon.unmapped.length
          ? ` ${q(canon.unmapped)} isn't one of the types of care on the list, so it was left off — say so in one line. If they were answering how OFTEN care is needed, that belongs in careFrequency, not careNeeds.`
          : "";
        const unresolvedNote = canon.unresolved.length
          ? ` Couldn't place ${q(canon.unresolved)} — don't guess; ask which of the eight they mean, by name.`
          : "";
        if (!merged.length) {
          return {
            ok: true,
            saved: false,
            invalidValue: true,
            guidance: `Nothing in "${rawTerms.join(", ")}" is one of the website's eight types of care, so nothing was saved for careNeeds.${medicalNote}${unmappedNote}${unresolvedNote} If they were answering how OFTEN care is needed, that belongs in careFrequency, not careNeeds. Then ask again — your own short line, followed by the eight by name, one per line, never numbered:\n${serviceMenuText()}`,
          };
        }
        onboardingDataPatch = { careNeeds: merged, careNeedDetails: {} };
        careNeedsGuidance = ` Care needed on their plan now: ${serviceLabels(merged).join(", ")} — read these names back in your acknowledgment.${medicalNote}${unmappedNote}${unresolvedNote} No follow-up sweep: don't ask whether they also need other types; more named later are added automatically. A correction is saved as careNeeds with {"replace": [the corrected list]}.`;
      }
      // Care services = the website's "What services do you offer?" step — the
      // eight PRIMARY_SERVICES and nothing else (founder 2026-10-04). The
      // caregiver's words (names or her own) are mapped onto the eight; what fits
      // is MERGED onto what's already saved (a later "I also do meal prep" adds;
      // { replace: [...] } as the value swaps the whole list for a correction),
      // what fits none of the eight is NOT saved, and medical care (administering
      // medication, injections, wound care…) is never a service here. The record
      // only ever carries the exact site strings — specialties, skills and
      // services are the same list. The tool result tells the model exactly what
      // landed and what was left off so it can say so.
      let servicesGuidance = "";
      if (role === "caregiver" && fieldName === "specialties") {
        const { mapCaregiverServices, serviceLabels, serviceMenuText, orderedCanonicalServices } = await import("../agents/caregiverServices");
        const replaceReq = fieldValue && typeof fieldValue === "object" && !Array.isArray(fieldValue) && Array.isArray((fieldValue as Record<string, unknown>).replace);
        const rawInput = replaceReq ? (fieldValue as Record<string, unknown>).replace : fieldValue;
        const rawText = (Array.isArray(rawInput) ? rawInput : [rawInput]).map((t) => String(t ?? "").trim()).filter(Boolean).join(", ");
        const prevSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const prevData = (prevSnap.data()?.onboardingData ?? {}) as Record<string, unknown>;
        const prevList = replaceReq ? [] : ([prevData.skills, prevData.services, prevData.specialties].find(Array.isArray) as unknown[] | undefined) ?? [];
        const mapping = await mapCaregiverServices(rawInput);
        const merged = orderedCanonicalServices([...prevList, ...mapping.matched]);
        const q = (xs: string[]) => xs.map((x) => `"${x}"`).join(", ");
        const medicalNote = mapping.medical.length
          ? ` ${q(mapping.medical)} is medical care — care providers here don't administer medication or give medical treatment, so it is NOT a service and was not saved. Say so plainly; the closest service on the list is Medication Reminders Only (reminding when it's time to take them, not giving them) — ask whether THAT fits before saving it.`
          : "";
        const unmappedNote = mapping.unmapped.length
          ? ` ${q(mapping.unmapped)} isn't one of the services on the list, so it was left off — tell them that in one line (no apology, no judgment).`
          : "";
        const unresolvedNote = mapping.unresolved.length
          ? ` Couldn't place ${q(mapping.unresolved)} — don't guess; ask which of the eight they mean, by name.`
          : "";
        if (!merged.length) {
          return {
            ok: true,
            saved: false,
            invalidValue: true,
            guidance: `Nothing in "${rawText}" is one of the website's eight services, so nothing was saved.${medicalNote}${unmappedNote}${unresolvedNote} Then show the list again — your own short line, followed by the eight by name, one per line, never numbered:\n${serviceMenuText()}`,
          };
        }
        onboardingDataPatch = { specialties: merged, skills: merged, services: merged };
        servicesGuidance = ` Services on their profile now: ${serviceLabels(merged).join(", ")} — read these names back in your acknowledgment ("Got it — …").${medicalNote}${unmappedNote}${unresolvedNote} No follow-up sweep: never ask whether they also do other services; if they name more later it's added automatically. If they say a saved one is wrong, save specialties again with {"replace": [the corrected list]}.`;
      }
      // Availability shape guard: the model sometimes saves the caregiver's
      // words verbatim ("mornings and evenings") instead of the {days,hours}
      // object deriveWeeklyAvailability needs — the caregivers doc then keeps a
      // stale/missing weeklyAvailability and the webapp grid never updates.
      // Coerce every save into the canonical object at write time; on failure
      // the raw value stays (deriveWeeklyAvailability now parses strings too).
      if (role === "caregiver" && fieldName === "availability") {
        try {
          const { normalizeAvailabilityInput } = await import("../agents/caregiverAvailability");
          const canonical = await normalizeAvailabilityInput(normalizedValue);
          if (canonical) {
            // The wizard's availability is two pickers (days + parts of the day)
            // and the caregiver often answers them across two messages — merge
            // onto whatever half is already saved instead of replacing it
            // (2026-09-26: a second save of just "mornings" wiped the days).
            const prevSnap = await db.collection("agent_sessions").doc(phone as string).get();
            const prev = ((prevSnap.data()?.onboardingData ?? {}) as Record<string, unknown>).availability;
            const p = (prev && typeof prev === "object" && !Array.isArray(prev) ? prev : {}) as { days?: unknown; hours?: unknown };
            const prevDays = Array.isArray(p.days) ? (p.days as unknown[]).filter((s): s is string => typeof s === "string" && s.trim().length > 0) : [];
            const seen = new Set(prevDays.map((s) => s.toLowerCase()));
            const days = [...prevDays, ...canonical.days.filter((s) => !seen.has(s.toLowerCase()))];
            const hours = canonical.hours || (typeof p.hours === "string" ? p.hours : "");
            onboardingDataPatch = { availability: { days, hours } };
          }
        } catch (err) {
          console.error("save_onboarding_field: availability normalization failed (keeping raw):", err);
        }
      }
      // The rate is theirs to set (founder 2026-10-04): any dollar amount above $0 saves;
      // zero or no number is not saved and the model re-asks — never a comment on the amount.
      if (role === "caregiver" && fieldName === "hourlyRate") {
        const { coerceCaregiverRate, RATE_EXAMPLE } = await import("../agents/onboardingContract");
        const rate = coerceCaregiverRate(fieldValue);
        if (rate === null) {
          return {
            ok: true,
            saved: false,
            invalidValue: true,
            guidance: `"${String(fieldValue)}" isn't a rate — it has to be a dollar amount above $0 (e.g. $${RATE_EXAMPLE}). Ask for their minimum hourly rate again, plainly, with no judgment about any amount.`,
          };
        }
        onboardingDataPatch = { hourlyRate: rate };
      }
      // Wizard value rules for the caregiver profile (CaregiverOnboardingWizard.tsx,
      // 2026-09-25): experience is one of five buckets; travel distance one of
      // five options; photo never typed. The bio on BOTH doors (founder,
      // 2026-10-19): required, NO minimum — one honest sentence saves; ONE cap
      // (BIO_MAX_CHARS) and never a silent cut — over it is not saved and the
      // model asks for a shorter version.
      if (role === "caregiver" && fieldName === "bio") {
        const { BIO_MAX_CHARS } = await import("../agents/onboardingContract");
        const bioText = typeof fieldValue === "string" ? fieldValue.trim() : "";
        if (!bioText) {
          return { ok: true, saved: false, invalidValue: true, guidance: "Their bio is empty — ask for a few words about themselves, in their own words, any length. Never write it for them." };
        }
        // The bio is public: no phone number, email or link (2026-11-09) — one refusal on the site and by text.
        if (containsContactDetails(bioText)) {
          return {
            ok: true,
            saved: false,
            invalidValue: true,
            guidance: `Not saved — the bio is public and it contains a phone number, email or link. Tell them, in these words: "${CONTACT_DETAILS_MESSAGE}" Then ask for the bio again. Never write it for them.`,
          };
        }
        if (bioText.length > BIO_MAX_CHARS) {
          return {
            ok: true,
            saved: false,
            invalidValue: true,
            guidance: `Their bio is ${bioText.length.toLocaleString("en-US")} characters; the profile holds up to ${BIO_MAX_CHARS.toLocaleString("en-US")} (the same cap as the website's bio box). Tell them the count and the limit and ask for a shorter version — never cut it, never write it for them.`,
          };
        }
        onboardingDataPatch = { bio: bioText };
      }
      // The wizard's rates step: the optional rate for two seniors / three or
      // more (a dollar amount, 0 = not offered) and "max clients at once"
      // ("1" | "2" | "3+") — saved only when offered, never asked on their own.
      if (role === "caregiver" && (fieldName === "rateFor2Seniors" || fieldName === "rateFor3PlusSeniors")) {
        const { coerceClientRate } = await import("../agents/onboardingContract");
        const n = coerceClientRate(fieldValue);
        if (n === null || n < 0) {
          return { ok: true, saved: false, invalidValue: true, guidance: `"${String(fieldValue)}" isn't a dollar amount — ${fieldName} takes a number (or 0 if they don't offer it). This field is optional: if they didn't actually give one, save nothing and move on.` };
        }
        onboardingDataPatch = { [fieldName]: n };
      }
      if (role === "caregiver" && fieldName === "maxClients") {
        const { toMaxClients } = await import("../agents/caregiverProfileMirror");
        const { MAX_CLIENTS_OPTIONS } = await import("../agents/onboardingContract");
        const v = toMaxClients(fieldValue);
        if (!v) {
          return { ok: true, saved: false, invalidValue: true, guidance: `maxClients must be one of ${MAX_CLIENTS_OPTIONS.join(" / ")} (clients at once). This field is optional: if they didn't actually say, save nothing and move on.` };
        }
        onboardingDataPatch = { maxClients: v };
      }
      if (role === "caregiver" && fieldName === "yearsExperience") {
        const { toExperienceBucket, EXPERIENCE_BUCKETS } = await import("../agents/onboardingContract");
        const bucket = toExperienceBucket(fieldValue);
        if (!bucket) {
          return { ok: true, saved: false, invalidValue: true, guidance: `Couldn't turn "${String(fieldValue)}" into years of experience. Ask roughly how many years they've been doing care work (${EXPERIENCE_BUCKETS.join(" / ")}) and save that.` };
        }
        onboardingDataPatch = { yearsExperience: bucket };
      }
      if (role === "caregiver" && fieldName === "serviceRadius") {
        const { toServiceRadius, TRAVEL_RADIUS_OPTIONS } = await import("../agents/onboardingContract");
        const radius = toServiceRadius(fieldValue);
        if (!radius) {
          return { ok: true, saved: false, invalidValue: true, guidance: `Couldn't read "${String(fieldValue)}" as a distance. Ask how far they're willing to travel — ${TRAVEL_RADIUS_OPTIONS.join(", ")} miles — and save the number (10 if they have no preference).` };
        }
        onboardingDataPatch = { serviceRadius: radius };
      }
      if (role === "caregiver" && fieldName === "profilePhoto") {
        return {
          ok: true,
          saved: false,
          invalidValue: true,
          guidance: `${fieldName} is never typed — it is filled automatically when the care provider uploads through the link. Call send_onboarding_link (caregiver_photo) instead and tell them the link is right below.`,
        };
      }
      // Zip → city/state auto-derivation (2026-08-22) — mirrors the website
      // wizard's zippopotam.us lookup exactly, so the model is never asked (or
      // trusted) to extract a city from free text. Closes a live bug: a street
      // named "Campbell Ave" got mistaken for the city "Campbell" when the
      // model parsed a combined "what's your address" answer. City/state are
      // ALWAYS overwritten from a valid zip, matching the wizard's own
      // behavior of re-deriving them whenever the zip changes.
      // Both roles: the caregiver wizard's location step derives city/state from
      // the ZIP the same way (2026-09-25).
      if (fieldName === "zipCode" && typeof normalizedValue === "string") {
        const { lookupZipPlace } = await import("../utils/geocode");
        const place = await lookupZipPlace(normalizedValue).catch(() => null);
        if (place?.city) onboardingDataPatch = { ...onboardingDataPatch, city: place.city, state: place.state };
      }
      // "Is care at the same address?" confirmation (2026-08-22) — a live test
      // showed this question skipped entirely, with the model silently
      // assuming same-address and never asking. Now a required, explicitly
      // saved field; answering true auto-mirrors the already-collected home
      // fields into the care-address fields, matching the wizard's own
      // homeCity→city/homeZipCode→zipCode/homeStreet→street/homeState→state
      // copy (WIZARD QUESTION ORDER item 3).
      if (role === "client" && fieldName === "sameAsHomeAddress" && normalizedValue === true) {
        const existingSnap = await db.collection("agent_sessions").doc(phone as string).get();
        const existing = (existingSnap.data()?.onboardingData ?? {}) as Record<string, unknown>;
        onboardingDataPatch = {
          ...onboardingDataPatch,
          ...(existing.homeStreet   ? { street: existing.homeStreet }   : {}),
          ...(existing.homeCity     ? { city:   existing.homeCity }     : {}),
          ...(existing.homeZipCode  ? { zipCode: existing.homeZipCode } : {}),
          ...(existing.homeState    ? { state:  existing.homeState }    : {}),
        };
      }
      if (role === "client" && fieldName === "homeZipCode" && typeof normalizedValue === "string") {
        const { lookupZipPlace } = await import("../utils/geocode");
        const place = await lookupZipPlace(normalizedValue).catch(() => null);
        if (place?.city) onboardingDataPatch = { ...onboardingDataPatch, homeCity: place.city, homeState: place.state };
      }
      const ref  = db.collection("agent_sessions").doc(phone as string);
      await ref.set({ onboardingData: onboardingDataPatch }, { merge: true });
      // R-MEM-1/2: durable capture begins here, at name+number — this merge
      // persists every field as it's collected, and the webhook already logs each
      // onboarding message to Zep from first contact. On resume, the onboarding
      // directive (buildOnboardingDirective) reads this onboardingData so Evia
      // recalls what's known and never re-asks. The rich memory_files bootstrap
      // intentionally stays at completion (initializeMemoryFiles is uid-keyed; the
      // account uid does not exist until payment, so an early phone-keyed bootstrap
      // would orphan from the completion record). See onboardingContract notes.
      const snap = await ref.get();
      const data = (snap.data()?.onboardingData ?? {}) as Record<string, unknown>;
      // Caregiver: the record is the site's wizard, which saves EVERY step to
      // caregivers/{uid} immediately — so does this (sweep C3, 2026-10-11):
      // the field just saved lands on the record through the one mirror (site
      // field names, wizardStep never backwards, nothing else overwritten).
      // Before this the record only caught up when something else called
      // mergeOnboardingData, so a bio saved last could be missing from a
      // profile_complete record. Non-fatal.
      if (role === "caregiver") {
        const sessDoc = (snap.data() ?? {}) as Record<string, unknown>;
        const cgUid = (sessDoc.caregiverId ?? (sessDoc.userType === "caregiver" ? sessDoc.userId : undefined)) as string | undefined;
        if (cgUid) {
          try {
            const { mirrorCaregiverDraftToRecord } = await import("../agents/caregiverProfileMirror");
            await mirrorCaregiverDraftToRecord(cgUid, data, Object.keys(onboardingDataPatch));
          } catch (err) {
            console.error("save_onboarding_field: caregiver record mirror failed (non-fatal):", err);
          }
        }
      }
      // NOTE: client collection fields are intentionally NOT mirrored to
      // job_postings/senior_profiles/carePlans as each one is saved — matching
      // the web wizard, which writes nothing until its final step. The real
      // write happens once, at collection-complete (persistClientCareRecords,
      // called from handleClientShowCaregivers) and again at job-post
      // confirmation (buildAndSaveJobPost) — see clientJobPostingContract.ts.
      // Service-area gate (Santa Clara County only). When a location field is
      // saved, check coverage. Out → record a waitlist lead, park the session, and
      // tell the model to decline. need_zip → ask for a ZIP to confirm.
      if (fieldName === "city" || fieldName === "zipCode") {
        const { evaluateServiceArea } = await import("../config/serviceArea");
        const sa = evaluateServiceArea({ city: data.city as string, zip: (data.zipCode as string) || (data.city as string) });
        if (sa === "out") {
          const { parkOutOfArea } = await import("../agents/serviceAreaGate");
          await parkOutOfArea({ phone: phone as string, role, city: (data.city as string) ?? "", zipCode: (data.zipCode as string) ?? "", name: (data.firstName as string) ?? (data.name as string) ?? "", onboardingData: data });
          return { ok: true, outOfArea: true, complete: false, guidance: "This location is OUTSIDE RosalyCares' service area (Santa Clara County, California only). Warmly tell the user we don't serve their area yet and that you've added them to our waitlist and will reach out when we expand. Do NOT collect any more fields and do NOT call complete_collection." };
        }
        if (sa === "need_zip" && fieldName === "city") {
          return { ok: true, fieldName, saved: true, missing: missingRequiredFields(role, data), needZip: true, guidance: "Saved the city, but it isn't recognized — ask the user for their ZIP code to confirm we cover their area before continuing." };
        }
      }
      const missing = missingRequiredFields(role, data);
      // Email confirmations kept getting garbled/truncated in the model's own
      // free-text reply (e.g. "Got it, hamse143@" — dropping the domain) even
      // with a system-prompt instruction not to. Handing back the exact saved
      // string right here, at the point of generation, is far more reliable
      // than a static instruction written elsewhere in the prompt.
      const emailGuidance = fieldName === "email"
        ? ` Confirm this back to them using this EXACT string, unmodified: "${normalizedValue}" — never abbreviate, truncate, or drop the domain.`
        : "";
      // The system-prompt onboarding directive is built ONCE at the start of this
      // turn — it does NOT refresh mid-turn as saves land, so when a save (like
      // this one) makes an UPLOAD field the new next-missing item, the model's
      // system prompt still reflects the pre-save state and never tells it to
      // call send_onboarding_link. Without this, the model was reliably either
      // claiming the tool "isn't available" or hallucinating that a link had
      // already gone out (live-caught 2026-09-26: caregiver_photo
      // stalled this exact way). The tool RESULT
      // (unlike the system prompt) is always fresh, so give the instruction here.
      const nextField = role === "caregiver" ? missing[0] : undefined;
      const nextIsUpload = nextField === "profilePhoto";
      const uploadGuidance = nextIsUpload
        ? ` The next required item is an UPLOAD (${nextField}). Call send_onboarding_link RIGHT NOW, this same turn, with linkType caregiver_photo — do not ask a question, do not say a link is coming, and do not claim the tool is unavailable; call it, then send one short line saying what to upload.`
        : "";
      // Availability is two pieces (days + parts of the day); a half answer is
      // saved but NOT complete — tell the model exactly which half is still
      // needed so it asks for that and nothing else.
      let availabilityGuidance = "";
      if (role === "caregiver" && fieldName === "availability") {
        const { availabilityComplete } = await import("../agents/onboardingContract");
        const { normalizeDays, hasTimeOfDaySignal } = await import("../agents/caregiverAvailability");
        const a = (data.availability ?? {}) as { days?: unknown; hours?: unknown };
        if (!availabilityComplete(data.availability)) {
          const hasDays  = normalizeDays(a.days).length > 0;
          const hasTimes = hasTimeOfDaySignal(a.hours);
          availabilityGuidance = hasDays && !hasTimes
            ? " Saved their days, but availability is TWO pieces and you don't have their parts of the day yet — ask whether they're more mornings, afternoons, evenings, or overnights (any mix), then call save_onboarding_field for availability again with that. Do NOT move to the next item first."
            : !hasDays && hasTimes
              ? " Saved their parts of the day, but availability is TWO pieces and you don't have their days yet — ask which days of the week they can work, then call save_onboarding_field for availability again with that. Do NOT move to the next item first."
              : " Nothing usable was found in that for availability — ask which days of the week they can work AND whether they're more mornings, afternoons, evenings, or overnights.";
        }
      }
      const combinedGuidance = `${emailGuidance}${uploadGuidance}${availabilityGuidance}${servicesGuidance}${careNeedsGuidance}`.trim();
      return {
        ok: true, fieldName, saved: true, missing, collectionComplete: missing.length === 0,
        ...(combinedGuidance ? { guidance: combinedGuidance } : {}),
      };
    }

    // ── complete_collection (U1) ────────────────────────────────────────────
    // Gate: only advances when every required field for the role is present.
    // Otherwise returns the missing list so the loop keeps collecting (R7). On
    // completion, sets the cursor to the first deterministic gate step.
    if (name === "complete_collection") {
      const { phone, role } = input as Record<string, unknown>;
      if (!phone) return toolError("INVALID_INPUT", "phone is required");
      if (role !== "client" && role !== "caregiver") {
        return toolError("INVALID_INPUT", "role must be 'client' or 'caregiver'");
      }
      const { missingRequiredFields, firstGateStep } = await import("../agents/onboardingContract");
      const ref  = db.collection("agent_sessions").doc(phone as string);
      const snap = await ref.get();
      let data = (snap.data()?.onboardingData ?? {}) as Record<string, unknown>;
      // A family may have answered on the site (job_postings / users carry the same
      // questionnaire) — those answers count here too, and the ones the text draft
      // lacks are persisted onto it so the later intake steps see them (2026-10-19,
      // live: "Not yet, I'm still missing a few setup details" after the site wizard).
      if (role === "client") {
        const clientUid = (snap.data()?.userId ?? snap.data()?.webOnboardingUid) as string | undefined;
        if (clientUid) {
          try {
            const { mapJobPostingsDocToOnboardingData, mapUsersDocToOnboardingData } = await import("../agents/clientJobPostingContract");
            const [jpSnap, uSnap] = await Promise.all([db.collection("job_postings").doc(clientUid).get(), db.collection("users").doc(clientUid).get()]);
            const live = { ...mapJobPostingsDocToOnboardingData(jpSnap.exists ? jpSnap.data() : undefined), ...mapUsersDocToOnboardingData(uSnap.exists ? uSnap.data() : undefined) };
            const fill: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(live)) if (data[k] === undefined || data[k] === null || data[k] === "") fill[k] = v;
            if (Object.keys(fill).length) {
              await ref.set({ onboardingData: fill }, { merge: true });
              data = { ...fill, ...data };
            }
          } catch (err) { console.error("complete_collection: site read-back failed (non-fatal):", err); }
        }
      }
      const missing = missingRequiredFields(role, data);
      if (missing.length > 0) {
        // ok:true so the model does NOT read this as a tool error (the error
        // convention is _toolError/ok:false). complete:false + missing tells it
        // to keep collecting, not to surface a failure to the user.
        return {
          ok: true,
          complete: false,
          missing,
          guidance: "Not done yet — call save_onboarding_field for each missing field, then call complete_collection again.",
        };
      }
      const nextStep = firstGateStep(role);
      await ref.set({ onboardingStep: nextStep }, { merge: true });
      // Caregiver: this is the moment the site's wizard finishes (bio saved) —
      // write exactly what the wizard writes so the dashboard, FindCaregivers
      // and the admin queue see the same record either way (2026-09-25).
      if (role === "caregiver") {
        // ONE writer for the wizard-finished stamp (shared with the stuck-signup
        // nets, which previously skipped it — 2026-09-26).
        const { stampCaregiverProfileComplete } = await import("../agents/onboardingConversation");
        await stampCaregiverProfileComplete((snap.data()?.caregiverId ?? snap.data()?.userId) as string | undefined);
      }
      return { ok: true, complete: true, nextStep, status: "collection_complete" };
    }


    // ── update_user_profile ─────────────────────────────────────────────────
    if (name === "update_user_profile") {
      const { userId, requestPhoneChange, address, city, state, zip, photoUrl, photoFromMessage, phone } = input as Record<string, unknown>;
      if (!userId) return toolError("INVALID_INPUT", "userId is required");

      // requestPhoneChange is a request flag, not a field write — login here
      // is by phone number, so a change always goes through the email
      // round-trip (a standalone tool for just this used to exist; folded in
      // here to stay under OpenAI's 128-tool cap rather than adding a tool).
      if (requestPhoneChange === true) {
        const snap = await db.collection("users").doc(userId as string).get();
        if (!snap.exists) return toolError("NOT_FOUND", "Account not found");
        const d = snap.data() ?? {};
        const authEmail = await (async () => { try { return (await admin.auth().getUser(userId as string))?.email?.trim(); } catch { return undefined; } })();
        const email = (d.email as string | undefined)?.trim() || authEmail;
        if (!email) {
          return {
            success: false,
            noEmailOnFile: true,
            guidance: "This account has no email on file, so there's no way to send a verification link. Ask them to set a recovery email first, then try again.",
          };
        }
        {
          // An unconfirmed recovery email proves nothing, so it is never used to
          // verify a phone change (the site's page says the same and offers Resend).
          const { isEmailVerified } = await import("../accountRecovery");
          if (!isEmailVerified(d)) {
            return {
              success: false,
              emailUnverified: true,
              guidance: "Their recovery email hasn't been confirmed yet, so it can't be used to verify a phone change. Offer to resend the confirmation link (request_email_change with resend:true); once they tap it, the phone change can go ahead.",
            };
          }
        }
        const name = ((d.displayName || d.firstName || d.name || "there") as string).split(" ")[0];
        const { requestPhoneChangeForAccount } = await import("../accountRecovery");
        await requestPhoneChangeForAccount({ uid: userId as string, role: "client", name }, email);
        logAudit({ eventType: "profile_updated", userId: userId as string, data: { source: "mcp:update_user_profile:phone" } }).catch(() => {});
        return { success: true, sentTo: email };
      }

      // Match the website's own field names exactly (components/client/AccountSettings.tsx):
      // it combines first/last into ONE `displayName` (never separate firstName/
      // lastName), writes address as `street`/`zipCode` (not `address`/`zip`) plus
      // a derived `location` ("City, State Zip") and legacy `careLocation` object,
      // and the photo field is `photoURL` (capital URL). Writing the old,
      // incompatible field names meant every edit made through Evia was invisible
      // on the site.
      // No rename (founder, 2026-09-23): the site's Name row is display-only; the name is
      // tied to the identity check, bookings and reviews. Corrections go through our team.
      const touchesAddress = address != null || city != null || state != null || zip != null;
      let existing: Record<string, unknown> = {};
      if (touchesAddress) {
        const existingSnap = await db.collection("users").doc(userId as string).get();
        existing = existingSnap.data() ?? {};
      }

      const patch: Record<string, unknown> = { updatedAt: nowIso };
      let finalStreet = "", finalCity = "", finalState = "", finalZip = "";
      if (touchesAddress) {
        finalStreet = (address as string | undefined) ?? (existing.street as string | undefined) ?? "";
        finalCity   = (city    as string | undefined) ?? (existing.city   as string | undefined) ?? "";
        finalState  = (state   as string | undefined) ?? (existing.state  as string | undefined) ?? "";
        finalZip    = (zip     as string | undefined) ?? (existing.zipCode as string | undefined) ?? "";
        if (address != null) patch.street  = address;
        if (city    != null) patch.city    = city;
        if (state   != null) patch.state   = state;
        if (zip     != null) patch.zipCode = zip;
        patch.location = `${finalCity}, ${finalState} ${finalZip}`.trim();
        patch.careLocation = { address: finalStreet, zip: finalZip, city: finalCity, state: finalState };
      }
      // Profile photo — the same three writes as AccountSettings.tsx handlePhotoUpload
      // (storage profile_photos/{uid}/profile → users.photoURL, senior_profiles/{uid}.imageUrl,
      // Auth photoURL), done by agents/profilePhoto.ts. Over text the "file" is the photo
      // the family attached; a typed word is never a photo (a prod account had "skipped").
      let photoSource = typeof photoUrl === "string" && /^https?:\/\//i.test(photoUrl.trim()) ? photoUrl.trim() : "";
      if (photoUrl != null && photoUrl !== "" && !photoSource) {
        return toolError("INVALID_INPUT", "photoUrl must be a real https link to an image. A typed reply like 'skip' is not a photo — save nothing for the photo in that case.");
      }
      if (!photoSource && photoFromMessage === true) {
        if (typeof phone === "string" && phone) {
          const sess = (await db.collection("agent_sessions").doc(phone).get()).data();
          const last = sess?.lastSharedMedia as { url?: string; kind?: string } | undefined;
          if (last?.kind === "image" && last.url) photoSource = last.url;
        }
        if (!photoSource) {
          return toolError("INVALID_INPUT", `No photo attached. Ask the family to attach the photo here in the conversation — or, if photos don't come through on their phone, send them Account Settings to upload it: ${getAppUrl()}/client/account`);
        }
      }
      if (Object.keys(patch).length === 1 && !photoSource) {
        return toolError("INVALID_INPUT", "No fields to update");
      }
      await db.collection("users").doc(userId as string).set(patch, { merge: true });
      if (photoSource) {
        const { setClientProfilePhoto } = await import("../agents/profilePhoto");
        const saved = await setClientProfilePhoto(userId as string, photoSource);
        patch.photoURL = saved.photoURL;
      }
      // If address fields touched and this is a single-senior household, mirror
      // to the senior profile too — the Senior type only has `zipCode` and a
      // composite `location` string, no separate street/city/state fields.
      if (touchesAddress) {
        const seniorSnap = await db.collection("senior_profiles").where("userId", "==", userId).limit(2).get();
        if (seniorSnap.size === 1) {
          await seniorSnap.docs[0].ref.set({
            updatedAt: nowIso,
            zipCode:   finalZip,
            location:  patch.location,
          }, { merge: true }).catch(() => {});
        }
      }
      logAudit({ eventType: "profile_updated", userId: userId as string, data: { source: "mcp:update_user_profile", fields: Object.keys(patch).filter(k => k !== "updatedAt") } }).catch(() => {});
      return {
        success: true,
        updated: Object.keys(patch).filter(k => k !== "updatedAt"),
      };
    }

    // ── delete_account (ALWAYS_CONFIRM-gated — see pendingActions.ts) ───────
    if (name === "delete_account") {
      const { userId } = input as Record<string, unknown>;
      if (!userId) return toolError("INVALID_INPUT", "userId is required");
      const { deleteAccountForUser } = await import("../accountDeletion");
      try {
        await deleteAccountForUser(userId as string);
      } catch (err) {
        console.error("delete_account: deleteAccountForUser failed:", err);
        return toolError("UNAVAILABLE", "Couldn't delete the account right now — please try again shortly.");
      }
      logAudit({ eventType: "profile_updated", userId: userId as string, data: { source: "mcp:delete_account" } }).catch(() => {});
      return { success: true, deleted: true };
    }

    // ── request_email_change ────────────────────────────────────────────────
    if (name === "request_email_change") {
      const { userId, newEmail, resend } = input as Record<string, unknown>;
      if (!userId) return toolError("INVALID_INPUT", "userId is required");
      if (resend === true) {
        const { resendEmailConfirmation, maskEmail } = await import("../accountRecovery");
        const r = await resendEmailConfirmation(userId as string);
        logAudit({ eventType: "email_change_requested", userId: userId as string, data: { source: "mcp:request_email_change", resend: true } }).catch(() => {});
        return r.sentTo
          ? { success: true, resent: true, sentTo: maskEmail(r.sentTo), note: "Confirmation link re-sent. Tell them to tap it from that inbox (and to check Junk)." }
          : { success: true, resent: false, alreadyConfirmed: true, note: "Their recovery email is already confirmed — nothing to resend." };
      }
      if (!newEmail) return toolError("INVALID_INPUT", "newEmail is required (or pass resend:true)");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(newEmail as string)) {
        return toolError("INVALID_INPUT", "newEmail is not a valid email address");
      }
      // Check for an account already using that email
      const existing = await db.collection("users").where("email", "==", newEmail).limit(1).get();
      if (!existing.empty && existing.docs[0].id !== userId) {
        return toolError("INVALID_INPUT", "An account already exists with that email address");
      }
      // Same server function as the site's Account Settings (role-aware, rate
      // limited, approval-first when the current address is confirmed).
      const { requestEmailChangeSelf, maskEmail } = await import("../accountRecovery");
      const start = await requestEmailChangeSelf(userId as string, newEmail as string);
      logAudit({ eventType: "email_change_requested", userId: userId as string, data: { source: "mcp:request_email_change", stage: start.stage, maskedEmail: maskEmail(newEmail as string) } }).catch(() => {});
      return start.stage === "awaiting_old_approval"
        ? {
            success: true,
            verificationSent: true,
            stage: start.stage,
            approvalSentTo: maskEmail(start.sentTo),
            newEmail,
            note: `An approval link went to their CURRENT recovery email (${maskEmail(start.sentTo)}), and RosalyCares already texted them that they can reply APPROVE from this phone instead, or NO if it wasn't them. Only after approval does ${maskEmail(newEmail as string)} get its confirmation link. Say exactly that — do not tell them to check the new inbox yet.`,
          }
        : {
            success: true,
            verificationSent: true,
            stage: start.stage,
            newEmail,
            note: "Confirmation link sent to the new address. The change isn't live until they tap it from that inbox.",
          };
    }

    // ── save_caregiver_favorite ─────────────────────────────────────────────
    if (name === "save_caregiver_favorite") {
      const { clientId, caregiverId } = input as Record<string, unknown>;
      if (!clientId || !caregiverId) return toolError("INVALID_INPUT", "clientId and caregiverId are required");
      const cgSnap = await db.collection("caregivers").doc(caregiverId as string).get();
      if (!cgSnap.exists) return toolError("NOT_FOUND", "Care Provider not found");
      await db.collection("users").doc(clientId as string).set({
        savedCaregiverIds: admin.firestore.FieldValue.arrayUnion(caregiverId),
        updatedAt: nowIso,
      }, { merge: true });
      // Mirrors the website's logMatchSignal('favorited') call (services/matchFeedback.ts)
      // so a favorite through Evia feeds the same match-history/weighting data a
      // website favorite does.
      await db.collection("users").doc(clientId as string)
        .collection("match_history").doc(caregiverId as string).set({
          caregiverId,
          "signals.favorited": admin.firestore.FieldValue.serverTimestamp(),
          weight: admin.firestore.FieldValue.increment(1),
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        }, { merge: true }).catch(() => {});
      logAudit({ eventType: "favorite_saved", userId: clientId as string, data: { source: "mcp:save_caregiver_favorite", caregiverId } }).catch(() => {});
      return { success: true, saved: true, caregiverName: cgSnap.data()?.name ?? "the care provider" };
    }

    // ── unsave_caregiver_favorite ───────────────────────────────────────────
    if (name === "unsave_caregiver_favorite") {
      const { clientId, caregiverId } = input as Record<string, unknown>;
      if (!clientId || !caregiverId) return toolError("INVALID_INPUT", "clientId and caregiverId are required");
      await db.collection("users").doc(clientId as string).set({
        savedCaregiverIds: admin.firestore.FieldValue.arrayRemove(caregiverId),
        updatedAt: nowIso,
      }, { merge: true });
      logAudit({ eventType: "favorite_removed", userId: clientId as string, data: { source: "mcp:unsave_caregiver_favorite", caregiverId } }).catch(() => {});
      return { success: true, unsaved: true };
    }

    // The Inbox's ⋮ menu (Block User / Report / Delete Conversation) is not
    // offered for someone on the user's care team — an accepted booking between
    // them, in either role — nor for the Evia team thread (InboxView.tsx
    // careTeamIds / isSupport). Same rule here (2026-09-30, caregiver Inbox page).
    const inboxMenuBlock = async (actingUserId: string, otherId: string): Promise<string | null> => {
      const { SUPPORT_AGENT_ID } = await import("../utils/supportRoom");
      if (otherId === SUPPORT_AGENT_ID) return "That's the RosalyCares team thread — the Inbox doesn't offer block, report or delete for it. To reach the team, just say what you need.";
      const [asClient, asCaregiver] = await Promise.all([
        db.collection("booking_requests").where("clientId", "==", actingUserId).where("caregiverId", "==", otherId).where("status", "==", "accepted").limit(1).get().catch(() => null),
        db.collection("booking_requests").where("caregiverId", "==", actingUserId).where("clientId", "==", otherId).where("status", "==", "accepted").limit(1).get().catch(() => null),
      ]);
      const careTeam = [...(asClient?.docs ?? []), ...(asCaregiver?.docs ?? [])].some((d) => d.data().status === "accepted" && [d.data().clientId, d.data().caregiverId].includes(otherId));
      return careTeam ? "They're on your care team (an active booking) — the Inbox doesn't offer block, report or delete for a care-team contact. Cancel the booking first if that's what you want." : null;
    };

    // ── set_block_status (block_user + unblock_user merged, 2026-08-31 — kept
    // both role tool surfaces under OpenAI's 128-tool cap when delete_conversation
    // was added) ──────────────────────────────────────────────────────────────
    if (name === "set_block_status") {
      const { userId, targetUserId, action: blockAction, reason } = input as Record<string, unknown>;
      if (!userId || !targetUserId || !blockAction) return toolError("INVALID_INPUT", "userId, targetUserId, and action are required");

      if (blockAction === "block" || blockAction === "report") {
        const menuBlock = await inboxMenuBlock(userId as string, targetUserId as string);
        if (menuBlock) return toolError("FORBIDDEN", menuBlock);
      }
      if (blockAction === "block") {
        if (userId === targetUserId) return toolError("INVALID_INPUT", "Cannot block yourself");
        // The Inbox menu's Block User (InboxView.tsx handleBlock): blockedUsers +
        // blockedUserProfiles.{id} = { name, photo } (what Account Settings' Blocked
        // list renders) — and nothing else; the site writes no alert.
        const blockedPub = await db.collection("publicCaregiverProfiles").doc(targetUserId as string).get();
        const blockedUser = blockedPub.exists ? null : await db.collection("users").doc(targetUserId as string).get();
        const bp = ((blockedPub.exists ? blockedPub.data() : blockedUser?.data()) ?? {}) as Record<string, unknown>;
        const blockedName = (bp.name as string | undefined) || [bp.firstName, bp.lastName].filter(Boolean).join(" ") || "";
        const blockedPhoto = (bp.photo as string | undefined) || (bp.imageUrl as string | undefined) || (bp.profilePhotoUrl as string | undefined) || (bp.photoURL as string | undefined) || "";
        await db.collection("users").doc(userId as string).set({
          blockedUsers: admin.firestore.FieldValue.arrayUnion(targetUserId),
          blockedUserProfiles: { [targetUserId as string]: { name: blockedName, photo: blockedPhoto } },
        }, { merge: true });
        logAudit({ eventType: "user_blocked", userId: userId as string, data: { source: "mcp:set_block_status", targetUserId, reason } }).catch(() => {});
        return { success: true, blocked: true, effect: "They can't message this person, apply to their jobs, or send them interview or booking requests, and they aren't told. Anything already scheduled stays until it is cancelled." };
      }

      if (blockAction === "unblock") {
        // Mirrors the website's own unblockUser (context/CareConnexContext.tsx)
        // exactly: split arrayRemove + a nested-field delete into two writes
        // (mixing those sentinels in one call can reject) and clean up the
        // blockedUserProfiles map entry the block wrote. The chat thread is left
        // exactly as it was (2026-11-09, Wave 2): unblocking used to stamp
        // messagesCutoff/deletedAt on the room, which hid the whole history — a
        // mis-click on Block lost the conversation. A block only hides the thread.
        const userRef = db.collection("users").doc(userId as string);
        await userRef.set({
          blockedUsers: admin.firestore.FieldValue.arrayRemove(targetUserId),
          updatedAt: nowIso,
        }, { merge: true });
        await userRef.set({
          [`blockedUserProfiles.${targetUserId}`]: admin.firestore.FieldValue.delete(),
        }, { merge: true }).catch(() => {}); // field may not exist on legacy blocks — safe to ignore
        logAudit({ eventType: "user_unblocked", userId: userId as string, data: { source: "mcp:set_block_status", targetUserId } }).catch(() => {});
        return { success: true, unblocked: true };
      }

      if (blockAction === "report") {
        const { category, description: reportDescription } = input as Record<string, unknown>;
        if (!category || !reportDescription) return toolError("INVALID_INPUT", "category and description are required for action:'report'");
        const ALLOWED_CATEGORIES = new Set(["harassment", "scam", "safety_concern", "inappropriate_content", "other"]);
        if (!ALLOWED_CATEGORIES.has(category as string)) {
          return toolError("INVALID_INPUT", `category must be one of: ${[...ALLOWED_CATEGORIES].join(", ")}`);
        }
        // Match the website's own report shape exactly (components/InboxView.tsx's
        // handleReportSubmit) — different field names (reportedBy/reportedUser/
        // reportedUserName/reason/details), `reason` is one of its fixed
        // human-readable labels (not this tool's machine enum), a Timestamp
        // createdAt (not an ISO string), and it never writes `status` at all
        // (the admin list defaults a missing status to "new" client-side).
        // Writing our own incompatible shape meant SMS-filed reports showed as
        // "Unknown user" and never appeared as new in the admin queue.
        const REASON_LABELS: Record<string, string> = {
          harassment: "Harassment",
          scam: "Spam or scam",
          inappropriate_content: "Inappropriate behavior",
          safety_concern: "Other", // no direct site equivalent — kept in details below
          other: "Other",
        };
        const reportedUserSnap = await db.collection("users").doc(targetUserId as string).get();
        const reportedUserName = (reportedUserSnap.data()?.name as string | undefined)
          ?? (reportedUserSnap.data()?.displayName as string | undefined) ?? "";
        const details = category === "safety_concern"
          ? `[Safety concern] ${(reportDescription as string).slice(0, 2000)}`
          : (reportDescription as string).slice(0, 2000);
        const reportRef = await db.collection("reports").add({
          reportedBy:       userId,
          reportedUser:     targetUserId,
          reportedUserName,
          reason:           REASON_LABELS[category as string],
          details,
          createdAt:        admin.firestore.FieldValue.serverTimestamp(),
        });
        logAudit({ eventType: "user_reported", userId: userId as string, data: { source: "mcp:set_block_status", targetUserId, category, reportId: reportRef.id } }).catch(() => {});
        return { success: true, reported: true, reportId: reportRef.id, followUpWindow: "24h" };
      }

      return toolError("INVALID_INPUT", "action must be 'block', 'unblock', or 'report'");
    }

    // ── delete_conversation ─────────────────────────────────────────────────
    if (name === "delete_conversation") {
      const { userId, counterpartId } = input as Record<string, unknown>;
      if (!userId || !counterpartId) return toolError("INVALID_INPUT", "userId and counterpartId are required");
      const { findChatRoomFor } = await import("../utils/chatThread");
      const found = await findChatRoomFor(userId as string, counterpartId as string);
      if (!found) return toolError("NOT_FOUND", "No conversation found with that person.");
      const menuBlock = await inboxMenuBlock(userId as string, counterpartId as string);
      if (menuBlock) return toolError("FORBIDDEN", menuBlock);
      const roomRef = db.collection("chatRooms").doc(found.id);
      // Mirrors services/chatService.ts's deleteConversation exactly: only sets
      // deletedAt for the requesting user — the other party's copy, and the
      // message history itself, are untouched. relayIntoSharedChatThread /
      // chatService.sendMessage already handle clearing this (and preserving
      // it as messagesCutoff) the next time either side sends a new message.
      await roomRef.set({ [`deletedAt.${userId}`]: admin.firestore.FieldValue.serverTimestamp() }, { merge: true });
      logAudit({ eventType: "conversation_deleted", userId: userId as string, data: { source: "mcp:delete_conversation", counterpartId } }).catch(() => {});
      return { success: true, deleted: true };
    }

    // ── mark_messages_read ───────────────────────────────────────────────────
    if (name === "mark_messages_read") {
      const { userId, counterpartId } = input as Record<string, unknown>;
      if (!userId || !counterpartId) return toolError("INVALID_INPUT", "userId and counterpartId are required");
      const { findChatRoomFor } = await import("../utils/chatThread");
      const found = await findChatRoomFor(userId as string, counterpartId as string);
      if (!found) return toolError("NOT_FOUND", "No conversation found with that person.");
      const roomRef = db.collection("chatRooms").doc(found.id);
      // Mirrors services/chatService.ts's markMessagesAsRead exactly: every
      // still-unread message in the room gets isRead:true + this user added to
      // readBy (the site's own query has no senderId filter — it marks ANY
      // unread message in the room, including ones this user sent), then the
      // room's unreadCount for this user resets to 0.
      const unreadSnap = await roomRef.collection("messages").where("isRead", "==", false).get();
      let messagesMarkedRead = 0;
      await Promise.all(unreadSnap.docs.map(async (m) => {
        const readBy = (m.data()?.readBy as string[] | undefined) ?? [];
        if (readBy.includes(userId as string)) return;
        await m.ref.set({ isRead: true, readBy: admin.firestore.FieldValue.arrayUnion(userId) }, { merge: true });
        messagesMarkedRead++;
      }));
      await roomRef.set({ [`unreadCount.${userId}`]: 0 }, { merge: true });
      return { success: true, messagesMarkedRead };
    }


    // ── cancel_followup ─────────────────────────────────────────────────────
    if (name === "cancel_followup") {
      const { triggerId, userId } = input as Record<string, unknown>;
      if (!triggerId || !userId) return toolError("INVALID_INPUT", "triggerId and userId are required");
      const ref = db.collection("proactive_triggers").doc(triggerId as string);
      const snap = await ref.get();
      if (!snap.exists) return toolError("NOT_FOUND", "Follow-up not found — it may have already fired or been cancelled.");
      // Always verify ownership and fail closed: a follow-up with no owner field,
      // or one owned by someone else, cannot be cancelled by this caller. Omitting
      // userId can no longer bypass the check (it is now required above).
      if (snap.data()?.userId !== userId) {
        return toolError("PERMISSION_DENIED", "Not authorized to cancel this follow-up.");
      }
      await ref.delete();
      logAudit({ eventType: "followup_cancelled", userId: (userId as string) ?? "", data: { source: "mcp:cancel_followup", triggerId } }).catch(() => {});
      return { success: true, cancelled: true };
    }


    // ── get_refund_requests ─────────────────────────────────────────────────

    // ── get_resendable_booking_requests ──────────────────────────────────────
    // Same eligibility function the scripted resend flow uses (bookingFlow.ts
    // findResendableBookingRequests) — one rule, read and write.
    if (name === "get_resendable_booking_requests") {
      const { clientId: rsClientId, caregiverId: rsCgId } = input as Record<string, unknown>;
      if (!rsClientId) return toolError("INVALID_INPUT", "clientId is required");
      const { findResendableBookingRequests } = await import("../agents/bookingFlow");
      const options = await findResendableBookingRequests(rsClientId as string, typeof rsCgId === "string" && rsCgId ? rsCgId : undefined);
      return {
        success: true,
        requests: options.map((o) => ({
          bookingRequestId: o.id, caregiverId: o.caregiverId, caregiverName: o.caregiverName,
          jobTitle: o.jobTitle ?? null, statusLabel: o.statusLabel, interviewWhen: o.whenLabel ?? null,
        })),
        count: options.length,
        instruction: options.length
          ? "These are the site's Resend rows. If the family wants to resend one, call start_resend_booking_flow (pass caregiverId if they named one)."
          : "Nothing is resendable right now — say so plainly; do not offer a resend.",
      };
    }

    // ── get_pending_booking_requests ─────────────────────────────────────────
    // Matches the site's My Bookings > Requests tab exactly: booking_requests
    // where clientId (ClientVisitsPage.tsx) or caregiverId (CaregiverBookingsPage.tsx)
    // and status === 'pending'. get_upcoming_appointments/get_pending_tasks do
    // NOT cover this — they query appointments/shifts and Evia's own agent_tasks
    // queue, never a pending booking_requests doc (confirmed gap, 2026-09-14).
    if (name === "get_pending_booking_requests") {
      const { clientId: pbrClientId, caregiverId: pbrCgId } = input as Record<string, unknown>;
      if (!pbrClientId && !pbrCgId) return toolError("INVALID_INPUT", "Provide clientId or caregiverId");
      const pbrField = pbrClientId ? "clientId" : "caregiverId";
      const pbrValue = pbrClientId ?? pbrCgId;
      const pbrSnap = await db.collection("booking_requests")
        .where(pbrField, "==", pbrValue)
        .where("status", "==", "pending")
        .get();
      const requests = pbrSnap.docs
        .map((d): Record<string, unknown> => {
          const r = d.data() as Record<string, unknown>;
          const sch = (r.schedule ?? {}) as Record<string, unknown>;
          return {
            bookingRequestId:   d.id,
            clientId:           r.clientId ?? null,
            clientName:         r.clientName ?? null,
            caregiverId:        r.caregiverId ?? null,
            caregiverName:      r.caregiverName ?? null,
            hourlyRate:         r.rate ?? r.hourlyRate ?? null,
            schedule:           r.schedule ?? null,
            // One calendar day (startDate === endDate, not ongoing): describe it as one visit, never as a weekly schedule — same as the site's card.
            singleVisit:        !sch.ongoing && !!sch.startDate && sch.startDate === sch.endDate,
            isShiftReplacement: r.isShiftReplacement ?? false,
            isResend:           r.isResend ?? false,
            createdAt:          r.createdAt ?? null,
          };
        })
        .sort((a, b) => String((b as any).createdAt?.toDate?.() ?? b.createdAt ?? "").localeCompare(String((a as any).createdAt?.toDate?.() ?? a.createdAt ?? "")))
        .slice(0, 20);
      return { success: true, requests, count: requests.length };
    }

    // ── get_pending_schedule_amendments ──────────────────────────────────────
    // The Requests tab's second card type (ClientVisitsPage.tsx pendingAmendments):
    // booking_amendments where clientId (or caregiverId) and status === 'pending'.
    if (name === "get_pending_schedule_amendments") {
      const { clientId: psaClientId, caregiverId: psaCgId } = input as Record<string, unknown>;
      if (!psaClientId && !psaCgId) return toolError("INVALID_INPUT", "Provide clientId or caregiverId");
      const psaSnap = await db.collection("booking_amendments")
        .where(psaClientId ? "clientId" : "caregiverId", "==", psaClientId ?? psaCgId)
        .where("status", "==", "pending")
        .get();
      const amendments = psaSnap.docs
        .map((d): Record<string, unknown> => {
          const a = d.data() as Record<string, unknown>;
          const newDays = (a.newDays ?? {}) as Record<string, Array<{ start?: string; end?: string }>>;
          return {
            amendmentId:      d.id,
            bookingRequestId: a.bookingRequestId ?? null,
            clientId:         a.clientId ?? null,
            clientName:       a.clientName ?? null,
            caregiverId:      a.caregiverId ?? null,
            caregiverName:    a.caregiverName ?? null,
            type:             a.type ?? null,
            days:             Object.entries(newDays).map(([day, slots]) => ({ day, times: (slots ?? []).map((s) => `${s.start ?? ""}–${s.end ?? ""}`) })),
            startDate:        a.startDate ?? null,
            startDayOfWeek:   weekdayForDate(String(a.startDate ?? "")),
            endDate:          a.endDate ?? null,
            ongoing:          Boolean(a.ongoing),
            notes:            a.notes ?? "",
            createdAt:        a.createdAt ?? null,
          };
        })
        .sort((a, b) => String(b.createdAt ?? "").localeCompare(String(a.createdAt ?? "")))
        .slice(0, 20);
      return { success: true, amendments, count: amendments.length };
    }

    // ── get_past_visits ──────────────────────────────────────────────────────
    // The Past Bookings tab (ClientVisitsPage.tsx pastShifts): shifts with
    // status completed/cancelled, newest first. Uses the existing
    // (clientId|caregiverId, date DESC) index and filters status in memory.
    if (name === "get_past_visits") {
      const { clientId: pvClientId, caregiverId: pvCgId, limit: pvLimitRaw } = input as Record<string, unknown>;
      if (!pvClientId && !pvCgId) return toolError("INVALID_INPUT", "Provide clientId or caregiverId");
      const pvLimit = Math.min(Math.max(Number(pvLimitRaw) || 20, 1), 50);
      const pvSnap = await db.collection("shifts")
        .where(pvClientId ? "clientId" : "caregiverId", "==", pvClientId ?? pvCgId)
        .where("date", "<=", businessTodayStr())
        .orderBy("date", "desc")
        .limit(pvLimit * 3)
        .get();
      const visits = pvSnap.docs
        .filter((d) => d.data().status === "completed" || d.data().status === "cancelled")
        .map((d): Record<string, unknown> => {
          const s = d.data() as Record<string, unknown>;
          return {
            id:               d.id,
            bookingRequestId: s.bookingRequestId ?? null,
            date:             s.date ?? null,
            dayOfWeek:        weekdayForDate(String(s.date ?? "")),
            startTime:        s.startTime ?? null,
            endTime:          s.endTime ?? null,
            status:           s.status,
            clientId:         s.clientId ?? null,
            clientName:       s.clientName ?? null,
            caregiverId:      s.caregiverId ?? null,
            caregiverName:    s.caregiverName ?? null,
            cancelledBy:      s.cancelledBy ?? null,
            startedAt:        s.startedAt ?? null,
            completedAt:      s.completedAt ?? null,
            paid:             s.paid ?? null,
            // The Past Booking card's detail: tasks checked off, the visit log, the closing note.
            tasksCompleted:   Array.isArray(s.tasksCompleted) ? s.tasksCompleted : [],
            notesLog:         Array.isArray(s.notesLog) ? s.notesLog : [],
            completionNotes:  s.completionNotes ?? null,
          };
        })
        .sort((a, b) => `${b.date}${b.startTime}`.localeCompare(`${a.date}${a.startTime}`))
        .slice(0, pvLimit);
      return { success: true, visits, count: visits.length, hasMore: pvSnap.docs.length > visits.length };
    }

    // ── get_caregiver_availability ──────────────────────────────────────────
    if (name === "get_caregiver_availability") {
      const { caregiverId: gaCgId } = input as Record<string, unknown>;
      if (!gaCgId) return toolError("INVALID_INPUT", "caregiverId is required");
      const gaSnap = await db.collection("caregivers").doc(gaCgId as string).get();
      if (!gaSnap.exists) return toolError("NOT_FOUND", "Care Provider not found");
      // The Update Availability grid, as the modal reads it (weeklySlotsToBl).
      const gridMod = await import("../agents/caregiverAvailabilityGrid");
      const grid = gridMod.gridFromWeekly(gaSnap.data()?.weeklyAvailability);
      return { success: true, grid, text: gridMod.gridText(grid), weeklyAvailability: gaSnap.data()?.weeklyAvailability ?? {} };
    }

    // ── update_care_journal_entry ───────────────────────────────────────────

    // ── CRUD/parity gap closures (agent-native audit 2026-07) ───────────────



    // ── list_interviews ─────────────────────────────────────────────────────
    if (name === "list_interviews") {
      // 2026-09-08 (live-caught): scheduledTime is a raw UTC ISO string
      // ("2026-09-08T00:00:00.000Z" for what's actually 5pm Pacific on the
      // 7th). Asked to reason over a LIST of several similarly-timed
      // interviews with the same caregiver, the model has to mentally
      // convert every one of them from UTC before it can say which is
      // "today" or "at 5pm" — exactly the kind of per-item timezone
      // arithmetic that produced a real answer splicing one interview's real
      // date onto a different interview's real time. Precomputing a
      // human-readable Pacific label server-side (same helper the interview
      // reminders use) removes that mental-math step entirely.
      const liClientId    = input.clientId as string | undefined;
      const liCaregiverId = input.caregiverId as string | undefined;
      const liStatus      = input.status as string | undefined;
      // Caller-scoped read: a caregiver session injects caregiverId, a client
      // session injects clientId — the query only ever returns the caller's own
      // interviews. Prefer the caregiver scope when both are present (caregiver
      // sessions also carry a userId).
      const field = liCaregiverId ? "caregiverId" : liClientId ? "clientId" : null;
      const id    = liCaregiverId ?? liClientId;
      if (!field || !id) return toolError("INVALID_INPUT", "clientId or caregiverId is required");
      // Family: the Care Requests > Interviews tab, one read (agents/interviewsTab.ts)
      // — every row joined to its job post banner, its booking status line and
      // the exact buttons the page shows, sorted the page's way.
      if (field === "clientId") {
        const interviews = await listClientInterviews(id, liStatus);
        console.log("list_interviews: query result", {
          field, id, statusFilter: liStatus ?? null, count: interviews.length,
          statusBreakdown: interviews.reduce((acc: Record<string, number>, iv) => { acc[iv.displayStatus] = (acc[iv.displayStatus] ?? 0) + 1; return acc; }, {}),
        });
        return { success: true, interviews, count: interviews.length };
      }
      // Caregiver: the Jobs page > Interviews tab, one read
      // (agents/caregiverInterviewsTab.ts) — the tab's statuses, order, chips,
      // card fields, Join rule and the exact buttons each row shows.
      const { listCaregiverInterviews } = await import("../agents/caregiverInterviewsTab");
      const tab = await listCaregiverInterviews(id, liStatus === "requested" ? "pending" : liStatus);
      console.log("list_interviews: query result", { field, id, chip: tab.chip, count: tab.count });
      return { success: true, ...tab, page: "/care-provider/jobs?tab=interviews" };
    }

    // ── cancel_interview ────────────────────────────────────────────────────
    if (name === "cancel_interview") {
      const ciInterviewId = input.interviewId as string | undefined;
      const ciClientId    = input.clientId as string | undefined;
      const ciCaregiverId = input.caregiverId as string | undefined;
      if (!ciInterviewId) return toolError("INVALID_INPUT", "interviewId is required");
      const ivSnap = await db.collection("video_interviews").doc(ciInterviewId).get();
      if (!ivSnap.exists) return toolError("NOT_FOUND", "Interview not found");
      const iv = ivSnap.data()!;
      // Either participant may cancel their own interview — nobody else's.
      const cancelledBy = ciCaregiverId && iv.caregiverId === ciCaregiverId
        ? "caregiver"
        : ciClientId && iv.clientId === ciClientId
          ? "client"
          : null;
      if (!cancelledBy) return toolError("PERMISSION_DENIED", "Interview does not belong to this user");
      if (iv.status === "cancelled") return { success: true, alreadyCancelled: true, interviewId: ciInterviewId };
      // Caregiver (JobBoard.tsx Interviews tab): Cancel exists only on an ACCEPTED
      // row — a pending request is ended with Decline (respond_to_interview_request).
      if (cancelledBy === "caregiver" && !["accepted", "confirmed"].includes(iv.status as string)) {
        return toolError("INVALID_INPUT", ["requested", "scheduled", "pending"].includes(iv.status as string)
          ? "This request isn't accepted yet — decline it (respond_to_interview_request) instead of cancelling"
          : `Cannot cancel a ${iv.status} interview`);
      }
      // Family: the page's Cancel button exists on pending/accepted rows.
      if (cancelledBy === "client" && !["requested", "scheduled", "pending", "accepted", "confirmed"].includes(iv.status as string)) {
        return toolError("INVALID_INPUT", `Cannot cancel a ${iv.status} interview — only a pending or accepted one`);
      }
      const cancelPatch = cancelledBy === "caregiver"
        // The site's handleCancelInterview write, field for field. No reason (the
        // site asks none) and no own text — onVideoInterviewWrite sends the
        // family's bell + text, exactly as for a click on the site.
        ? {
            status:       "cancelled",
            cancelledBy,
            updatedAt:    admin.firestore.FieldValue.serverTimestamp(),
            reschedulePendingTime: admin.firestore.FieldValue.delete(),
            rescheduledBy:         admin.firestore.FieldValue.delete(),
          }
        // Family (PostsPage.tsx Cancel): status + cancelledBy, proposal fields
        // cleared; the caregiver's bell + text come from onVideoInterviewWrite —
        // the site's own wording, no reason (2026-09-27: the optional reason Evia
        // used to relay was a path the site never had).
        : {
            status:       "cancelled",
            cancelledAt:  nowIso,
            cancelledBy,
            reschedulePendingTime: admin.firestore.FieldValue.delete(),
            rescheduledBy:         admin.firestore.FieldValue.delete(),
          };
      await ivSnap.ref.update(cancelPatch);
      // Retire the pending 1h reminder + follow-up for the dead interview
      // (also covered by onVideoInterviewLinkEnsure for web cancels).
      {
        const { cancelTriggersByRef } = await import("../triggers/triggerEngine");
        await cancelTriggersByRef(`video_interview_${ciInterviewId}`).catch(() => {});
      }
      // Either direction: the other side's bell + text come from
      // onVideoInterviewWrite (notificationTriggers.ts), exactly as for a click
      // on the site — this tool sends nothing itself.
      const notification: { sent: boolean; reason?: string } = { sent: true, reason: "notification_trigger" };
      logAudit({ eventType: "interview_cancelled", userId: (cancelledBy === "caregiver" ? ciCaregiverId : ciClientId) as string, data: { source: "mcp:cancel_interview", interviewId: ciInterviewId, cancelledBy, notificationSent: notification.sent } }).catch(() => {});
      return { success: true, cancelled: true, interviewId: ciInterviewId, cancelledBy, notification };
    }

    // ── reschedule_interview ─────────────────────────────────────────────────
    // Mirrors the website's own Reschedule / Propose different time button
    // exactly (PostsPage.tsx / JobBoard.tsx, 2026-09-09): stores the proposal
    // in reschedulePendingTime/rescheduledBy WITHOUT touching the real
    // scheduledTime/status — those only change once accept_interview_reschedule
    // is called by the OTHER party. Replaces the old cancel_interview +
    // schedule_interview two-step, which lost the interview's history/link
    // and sent the caregiver a duplicate request.
    if (name === "reschedule_interview") {
      const riInterviewId = input.interviewId as string | undefined;
      const riClientId    = input.clientId as string | undefined;
      const riCaregiverId = input.caregiverId as string | undefined;
      const riNewDate     = input.newDate as string | undefined;
      const riNewTime     = input.newTime as string | undefined;
      if (!riInterviewId || !riNewDate || !riNewTime) {
        return toolError("INVALID_INPUT", "interviewId, newDate, and newTime are required");
      }

      const resolved = await resolveInterview(riInterviewId);
      if (!resolved) return toolError("NOT_FOUND", "Interview not found");
      const { primary, iv } = resolved;

      const proposedBy = riCaregiverId && iv.caregiverId === riCaregiverId
        ? "caregiver"
        : riClientId && iv.clientId === riClientId
          ? "client"
          : null;
      if (!proposedBy) return toolError("PERMISSION_DENIED", "Interview does not belong to this user");

      // The site's Reschedule / Propose new time shows on every pending or
      // accepted interview; stored statuses for those read as requested/
      // scheduled/pending and accepted/confirmed (PostsPage.tsx normalizes
      // them at ingestion). 2026-09-16: "scheduled" and "confirmed" used to
      // be refused here, so a site-created interview couldn't be moved.
      if (!["requested", "scheduled", "pending", "accepted", "confirmed"].includes(iv.status as string)) {
        return toolError("INVALID_INPUT", `Cannot reschedule a ${iv.status} interview`);
      }
      // The page shows Propose/Reschedule only on your TURN — never while your
      // own proposal is still out (that row only offers Cancel).
      if (iv.reschedulePendingTime && iv.rescheduledBy === proposedBy) {
        return toolError("INVALID_INPUT", "You already proposed a new time for this interview — it's waiting on the other party to confirm. Cancel the interview if it no longer works; otherwise wait for their answer.");
      }
      // Caregiver (JobBoard.tsx): the reschedule form is hidden while gated
      // (membership → background), and its picker offers 9:00–18:00 on the
      // hour or half hour.
      if (proposedBy === "caregiver") {
        const rsGate = await checkCaregiverAccessGate(riCaregiverId as string, "proposing a new interview time", { phone: (input as Record<string, unknown>).phone });
        if (rsGate) return rsGate;
        const { isSiteInterviewSlot } = await import("../agents/caregiverInterviewsTab");
        if (!isSiteInterviewSlot(riNewTime)) return toolError("INVALID_INPUT", "Interview times are offered between 9:00 AM and 6:00 PM, on the hour or half hour (e.g. 10:30, 14:00) — pick one of those");
      }

      const startMs = parseScheduledTimeMs(`${riNewDate}T${riNewTime}:00`);
      if (Number.isNaN(startMs)) return toolError("INVALID_INPUT", "newDate/newTime could not be parsed");
      if (startMs <= Date.now()) return toolError("INVALID_INPUT", "The new time must be in the future");
      const newScheduledTime = new Date(startMs).toISOString();
      const displayTime = formatInterviewTime(startMs);

      const proposalPatch = proposedBy === "caregiver"
        // The site's handleRescheduleInterview write, field for field; the
        // family's bell + text come from onVideoInterviewWrite like a site click.
        ? {
            reschedulePendingTime: newScheduledTime,
            rescheduledBy:         proposedBy,
            acceptedRescheduleViaAgent: admin.firestore.FieldValue.delete(),
            rescheduledViaAgent:        admin.firestore.FieldValue.delete(),
            updatedAt:             admin.firestore.FieldValue.serverTimestamp(),
          }
        : {
            reschedulePendingTime: newScheduledTime,
            rescheduledBy:         proposedBy,
            // Tells onVideoInterviewWrite (notificationTriggers.ts) not to also
            // text the counterpart — this tool already does it below.
            rescheduledViaAgent:   true,
            // A stale marker from a PRIOR accept cycle (on this same interview,
            // rescheduled more than once) would otherwise wrongly suppress the
            // trigger's own SMS on a future site-driven accept that has nothing
            // to do with this tool.
            acceptedRescheduleViaAgent: admin.firestore.FieldValue.delete(),
            updatedAt:             nowIso,
          };
      await primary.ref.update(proposalPatch);

      // Notify whichever party did NOT propose this, following cancel_interview's
      // own notify convention (trySend for caregivers, Linq session for clients).
      let notification: { sent: boolean; reason?: string; error?: string } = { sent: false, reason: "no_counterpart_phone" };
      if (proposedBy === "client") {
        const cgPhone = await resolveCaregiverPhone(iv.caregiverId as string | undefined);
        if (cgPhone) {
          const { trySend } = await import("../utils/toolNotify");
          const clName = (iv.clientName as string | undefined) ?? "The family";
          // The SAME sentence the site's button produces (onVideoInterviewWrite);
          // the trigger still parks the CONFIRM / KEEP / PROPOSE decision for this
          // write (it only stands down on the text, rescheduledViaAgent) — so the
          // caregiver's reply is matched the same way on both paths (2026-10-11).
          notification = await trySend(cgPhone, `${clName} proposed a new interview time: ${displayTime}. Want to confirm it, keep the current time, or propose another?`, "mcp:reschedule_interview");
        }
      } else {
        // Caregiver proposal: the family's bell + text come from onVideoInterviewWrite.
        notification = { sent: true, reason: "notification_trigger" };
      }

      logAudit({
        eventType: "interview_rescheduled",
        userId:    (proposedBy === "caregiver" ? riCaregiverId : riClientId) as string,
        data: { source: "mcp:reschedule_interview", interviewId: riInterviewId, proposedBy, notificationSent: notification.sent },
      }).catch(() => {});

      return {
        success: true,
        proposed: true,
        interviewId: riInterviewId,
        proposedBy,
        newScheduledTime,
        newScheduledTimeLocal: displayTime,
        notification,
        note: "This only proposes the new time — nothing is confirmed until the other party accepts. Do not tell them the interview has moved yet.",
      };
    }

    // ── accept_interview_reschedule ──────────────────────────────────────────
    // The moment the real scheduledTime actually changes — mirrors the
    // website's Accept new time button. Also clears remindersScheduledAt so
    // onVideoInterviewLinkEnsure (interviewLinkTrigger.ts) reprocesses and
    // reschedules the 1h-before reminder for the NEW time (it otherwise skips
    // re-processing once that field is already set from the original accept).
    if (name === "accept_interview_reschedule") {
      const arInterviewId = (await interviewIdOrNoticed(input.interviewId, input.phone)) ?? undefined;
      const arClientId    = input.clientId as string | undefined;
      const arCaregiverId = input.caregiverId as string | undefined;
      if (!arInterviewId) return toolError("INVALID_INPUT", "interviewId is required");

      const resolved = await resolveInterview(arInterviewId);
      if (!resolved) return toolError("NOT_FOUND", "Interview not found");
      const { primary, iv } = resolved;

      const acceptedBy = arCaregiverId && iv.caregiverId === arCaregiverId
        ? "caregiver"
        : arClientId && iv.clientId === arClientId
          ? "client"
          : null;
      if (!acceptedBy) return toolError("PERMISSION_DENIED", "Interview does not belong to this user");

      if (!iv.reschedulePendingTime) {
        return toolError("INVALID_INPUT", "There is no pending reschedule proposal on this interview");
      }
      if (iv.rescheduledBy === acceptedBy) {
        return toolError("INVALID_INPUT", "You proposed this time yourself — waiting on the other party to accept it, not you");
      }
      // action:"keep" — the tab's Keep current time (B5, 2026-10-11): ONE shared
      // write (agents/interviewProposal.ts) with the site's handleKeepCurrentTime
      // and Evia's parked KEEP reply. Never gated (it is a decline, like Decline /
      // Cancel). The proposer's bell + text come from onVideoInterviewWrite — send
      // nothing here.
      if (input.action === "keep") {
        const { keepInterviewTime } = await import("../agents/interviewProposal");
        const kept = await keepInterviewTime({ by: acceptedBy, userId: (acceptedBy === "caregiver" ? arCaregiverId : arClientId) as string, interviewId: arInterviewId, source: "mcp:accept_interview_reschedule" });
        if (!kept.ok) return toolError(kept.code, kept.message);
        return {
          success: true,
          kept: true,
          interviewId: arInterviewId,
          keptBy: acceptedBy,
          scheduledTime: kept.scheduledTime,
          scheduledTimeLocal: kept.scheduledTimeLocal,
          notification: { sent: true, reason: "notification_trigger" },
          note: `The proposal is dropped and the interview stays at ${kept.scheduledTimeLocal ?? "its confirmed time"}; ${acceptedBy === "caregiver" ? kept.clientName : kept.caregiverName} is being told by the site's own notification — send nothing yourself.`,
        };
      }
      // Caregiver (JobBoard.tsx): a PENDING row is gated (Decline + the gate
      // button only); an accepted interview's Accept new time is not.
      if (acceptedBy === "caregiver" && ["requested", "scheduled", "pending"].includes(String(iv.status))) {
        const arGate = await checkCaregiverAccessGate(arCaregiverId as string, "accepting the new interview time", { phone: (input as Record<string, unknown>).phone });
        if (arGate) return arGate;
      }

      const newScheduledTime = iv.reschedulePendingTime as string;
      const acceptPatch = acceptedBy === "caregiver"
        // The site's handleAcceptRescheduleProposal write, field for field.
        ? {
            scheduledTime:         newScheduledTime,
            status:                "accepted",
            reschedulePendingTime: admin.firestore.FieldValue.delete(),
            rescheduledBy:         admin.firestore.FieldValue.delete(),
            rescheduledViaAgent:   admin.firestore.FieldValue.delete(),
            remindersScheduledAt:  admin.firestore.FieldValue.delete(),
            updatedAt:             admin.firestore.FieldValue.serverTimestamp(),
          }
        : {
            scheduledTime:         newScheduledTime,
            status:                "accepted",
            reschedulePendingTime: admin.firestore.FieldValue.delete(),
            rescheduledBy:         admin.firestore.FieldValue.delete(),
            rescheduledViaAgent:   admin.firestore.FieldValue.delete(),
            acceptedRescheduleViaAgent: true,
            remindersScheduledAt:  admin.firestore.FieldValue.delete(),
            updatedAt:             nowIso,
          };
      // The 1h reminder still points at the OLD time — retire it; clearing
      // remindersScheduledAt lets interviewLinkTrigger schedule fresh ones.
      {
        const { cancelTriggersByRef } = await import("../triggers/triggerEngine");
        await cancelTriggersByRef(`video_interview_${arInterviewId}`).catch(() => {});
      }
      await primary.ref.update(acceptPatch);

      const displayTime = formatInterviewTime(Date.parse(newScheduledTime));

      // Notify whoever originally proposed it that their time is now confirmed.
      let notification: { sent: boolean; reason?: string; error?: string } = { sent: false, reason: "no_counterpart_phone" };
      if (acceptedBy === "caregiver") {
        // The family's bell + text come from onVideoInterviewWrite, like a site click.
        notification = { sent: true, reason: "notification_trigger" };
      } else {
        const cgPhone = await resolveCaregiverPhone(iv.caregiverId as string | undefined);
        if (cgPhone) {
          const { trySend } = await import("../utils/toolNotify");
          const clName = (iv.clientName as string | undefined) ?? "The family";
          notification = await trySend(cgPhone, `${clName} confirmed the new interview time: ${displayTime}.`, "mcp:accept_interview_reschedule");
        }
      }

      logAudit({
        eventType: "interview_reschedule_accepted",
        userId:    (acceptedBy === "caregiver" ? arCaregiverId : arClientId) as string,
        data: { source: "mcp:accept_interview_reschedule", interviewId: arInterviewId, acceptedBy, notificationSent: notification.sent },
      }).catch(() => {});

      return {
        success: true,
        accepted: true,
        interviewId: arInterviewId,
        acceptedBy,
        newScheduledTime,
        newScheduledTimeLocal: displayTime,
        notification,
      };
    }

    // ── delete_memory_file ──────────────────────────────────────────────────
    if (name === "delete_memory_file") {
      if (!input.userId || !input.file) return toolError("INVALID_INPUT", "userId and file are required");
      // R11 (U4b): never trust the model-supplied userId for a memory mutation.
      const deleteIdentityError = await verifyMemoryToolIdentity(input);
      if (deleteIdentityError) return deleteIdentityError;
      logAudit({ eventType: "health_data_accessed", userId: input.userId as string, data: { source: "mcp:delete_memory_file", file: input.file } }).catch(() => {});
      const retiredText = await readMemoryFile(input.userId as string, input.file as MemoryFile);
      if (retiredText.trim()) {
        await stageMcpMemoryFileChange({
          kind: "forget",
          userId: input.userId as string,
          phone: stringInput(input, "phone"),
          fileSlug: String(input.file),
          source: "mcp:delete_memory_file",
          retiredText,
        });
      }
      const existed = await deleteMemoryFile(input.userId as string, input.file as MemoryFile);
      if (existed) {
        // The pending worker operation was staged before deleteMemoryFile.
        // It now re-runs Storage/embedding cleanup idempotently and reconciles
        // learned facts plus Zep before it can complete.
      }
      logAudit({ eventType: "memory_file_deleted", userId: input.userId as string, data: { source: "mcp:delete_memory_file", file: input.file, existed } }).catch(() => {});
      return { success: true, deleted: existed, existed };
    }

    // ── list_blocked_users ──────────────────────────────────────────────────
    if (name === "list_blocked_users") {
      const lbUserId = input.userId as string | undefined;
      if (!lbUserId) return toolError("INVALID_INPUT", "userId is required");
      const userSnap = await db.collection("users").doc(lbUserId).get();
      const blockedIds: string[] = (userSnap.data()?.blockedUsers ?? []).slice(0, 50);
      const blocked: Array<{ userId: string; name: string | null }> = [];
      for (const id of blockedIds) {
        let displayName: string | null = null;
        const uSnap = await db.collection("users").doc(id).get().catch(() => null);
        if (uSnap?.exists) displayName = (uSnap.data()?.name ?? uSnap.data()?.firstName ?? null) as string | null;
        if (!displayName) {
          const cSnap = await db.collection("caregivers").doc(id).get().catch(() => null);
          if (cSnap?.exists) displayName = (cSnap.data()?.name ?? cSnap.data()?.fullName ?? null) as string | null;
        }
        blocked.push({ userId: id, name: displayName });
      }
      return { success: true, blocked, count: blocked.length };
    }


    return toolError("INVALID_INPUT", `Unknown tool: ${name}`);
    })();
    if (trackTool) {
      // Post-execution observability must never fail an already-successful tool
      // call: a throw here would be caught by the outer catch and returned to
      // the caller as UNAVAILABLE even though `result` is valid. Isolate it.
      try {
        const errorReason = toolFailureReason(result);
        await recordMcpToolStatus({
          name,
          input,
          status: errorReason ? "failed" : "executed",
          ...(errorReason ? { errorReason } : {}),
        });
        if (shouldAlertForToolFailure(errorReason)) {
          await createCaraOpsAlert({
            type: "cara_tool_failed",
            severity: "medium",
            phone: stringInput(input, "phone"),
            userId: stringInput(input, "userId") ?? stringInput(input, "clientId") ?? stringInput(input, "caregiverId"),
            role: stringInput(input, "userType") ?? stringInput(input, "role"),
            source: "mcp_dispatcher",
            toolName: name,
            targetDocId: targetDocIdFromToolInput(input),
            message: `RosalyCares tool failed: ${name}`,
            reason: errorReason,
          });
        }
      } catch (ledgerErr) {
        console.warn("MCP post-execution ledger/alert write failed (non-blocking)", { name, ledgerErr: sanitizeErrorReason(ledgerErr instanceof Error ? ledgerErr.message : String(ledgerErr)) });
      }
    }
    return result;
  } catch (err) {
    // Sanitize before logging too — the raw error/stack can carry tokens, URLs,
    // or PII that must not land in Cloud Logging (same redaction as the persisted
    // errorReason below).
    const errorReason = sanitizeErrorReason(err instanceof Error ? err.message : String(err));
    console.error(`handleToolCall [${name}] error:`, errorReason);
    if (trackTool) {
      await recordMcpToolStatus({
        name,
        input,
        status: "failed",
        errorReason,
      }).catch((ledgerErr) => console.warn("MCP ledger failure write failed", { name, ledgerErr }));
      await createCaraOpsAlert({
        type: "cara_tool_exception",
        severity: "medium",
        phone: stringInput(input, "phone"),
        userId: stringInput(input, "userId") ?? stringInput(input, "clientId") ?? stringInput(input, "caregiverId"),
        role: stringInput(input, "userType") ?? stringInput(input, "role"),
        source: "mcp_dispatcher",
        toolName: name,
        targetDocId: targetDocIdFromToolInput(input),
        message: `RosalyCares tool threw: ${name}`,
        reason: errorReason,
      }).catch(() => {});
    }
    return toolError("UNAVAILABLE", `Tool ${name} is temporarily unavailable`);
  }
}

async function runActionNativeMcpWrite(
  name: string,
  input: Record<string, unknown>,
  execute: () => Promise<unknown>,
): Promise<unknown> {
  const { isSupportedMcpWriteAction, runMcpWriteCaraAction } = await import("../agents/actions/mcpWriteActionAdapter");
  if (!isSupportedMcpWriteAction(name)) return execute();
  try {
    return await runMcpWriteCaraAction(name, input, async () => {
      const result = await execute();
      if (isToolErrorResult(result)) throw new McpToolResultError(result);
      return result;
    });
  } catch (err) {
    if (err instanceof McpToolResultError) return err.result;
    const errorName = err instanceof Error ? err.name : "";
    const message = err instanceof Error ? err.message : String(err);
    if (errorName === "CaraActionValidationError") {
      return toolError("INVALID_INPUT", message);
    }
    if (errorName === "CaraActionAccessError") {
      return toolError("PERMISSION_DENIED", message);
    }
    throw err;
  }
}

class McpToolResultError extends Error {
  constructor(readonly result: unknown) {
    super("MCP tool returned a structured error");
    this.name = "McpToolResultError";
  }
}

function isToolErrorResult(result: unknown): boolean {
  return !!(
    result &&
    typeof result === "object" &&
    (result as { _toolError?: boolean })._toolError === true
  );
}
