// agents/inShift.ts — the caregiver Bookings page's per-visit buttons, over
// text (2026-09-28): Start Shift, the Tasks checklist, the visit-notes box and
// End, exactly as components/caregiver/CaregiverBookingsPage.tsx writes them.
//
//   Start Shift  — only a SCHEDULED visit, not overdue, from 15 minutes before
//                  its start: {status:'in-progress', startedAt, updatedAt}
//   Tasks        — only while IN PROGRESS; one task or a whole care-need row;
//                  writes the full `tasksCompleted` array like the page
//   Visit notes  — only while IN PROGRESS; appends {at, text, by:'caregiver'}
//                  to `notesLog` (the family sees it live)
//   End          — only while IN PROGRESS; {status:'completed', completedAt,
//                  updatedAt} + the optional closing note (`completionNotes`)
//
// One implementation behind the MCP tools (start_shift / update_shift_task /
// add_visit_note / complete_shift) AND the texted keywords START / DONE n /
// UNDO n / NOTE … / TASKS / FINISH, so both paths write and say the same thing.
// (FINISH, not END: END is a carrier opt-out word — live 2026-09-28 a caregiver
// texting END to close a visit was unsubscribed from Evia instead.) The family's
// texts on start / end come from onShiftStatusChanged, same as the site.
//
// 2026-10-11: the checks and the writes behind Start and End live in
// shifts/visitActions.ts — ONE server implementation the site reaches through
// the visit_action_requests queue and Evia calls here. The gate (membership +
// background), the 15-minute window, one visit at a time and the status
// transitions are enforced THERE; this file keeps the texts, the "which
// visit?" resolution and the keyword protocol.
import { todayDatesAcrossZones, isTodayAtCareLocation, wallToInstantMs, careZoneOf } from "../utils/careTime";
import * as admin from "firebase-admin";
import { sendMessage } from "../linq/client";
import { quickComplete } from "../utils/openaiClient";
import { resolveCaraModelConfig } from "../config/caraModels";
import { DEFAULT_TZ } from "../utils/scheduledTime";
import { isShiftOverdue } from "./shiftReschedule";
import { type CareRecipient } from "./caregiverBookingRequests";
import { getAppUrl } from "../config/appUrl";
import { answerMidFlow } from "./stepHandler";
import { textCaregiverGateBlock } from "./caregiverAccessGate";
import {
  startVisit as startVisitShared, endVisit as endVisitShared,
  START_WINDOW_MINUTES, startsInMinutes, visitLine, finishFirstText,
} from "../shifts/visitActions";

const db = admin.firestore();
export { START_WINDOW_MINUTES, startsInMinutes, visitLine, finishFirstText };

// One visit at a time (founder, 2026-10-07: "they shouldn't start two shifts at the same time") — the twin of
// utils/shiftStart.ts on the site's three Start Shift buttons. Same words (finishFirstText is the shared rule's).
export const FINISH_FIRST_LINE = "Finish your current visit first (say finish), then start this one.";

/** The real Bookings page opened at this visit (login required — the link carries no secret). */
export const visitPageLink = (shiftId: string) => `${getAppUrl()}/care-provider/bookings?tab=active&visit=${encodeURIComponent(shiftId)}`;

type Doc = Record<string, unknown>;
export interface TaskItem { number: number; key: string; label: string; done: boolean; recipientIndex: number; recipientName: string }

/** The page's task keys: `${recipientIndex}_${need}` or `${recipientIndex}_${need}_${subtask}`; a need with no subtasks is one task. Numbers run across recipients so DONE n is never ambiguous. */
export function taskItems(shift: Doc): TaskItem[] {
  const recipients = (Array.isArray(shift.careRecipients) ? shift.careRecipients : []) as Array<CareRecipient | string>;
  const done = new Set(Array.isArray(shift.tasksCompleted) ? (shift.tasksCompleted as string[]) : []);
  const out: TaskItem[] = [];
  recipients.forEach((r, ri) => {
    if (typeof r === "string") return;
    const needs = r.careNeeds ?? [];
    const det = r.careNeedDetails ?? {};
    for (const need of needs) {
      const subs = det[need] ?? [];
      if (subs.length === 0) {
        const key = `${ri}_${need}`;
        out.push({ number: out.length + 1, key, label: need, done: done.has(key), recipientIndex: ri, recipientName: String(r.name ?? "") });
      } else {
        for (const sub of subs) {
          const key = `${ri}_${need}_${sub}`;
          out.push({ number: out.length + 1, key, label: `${need} — ${sub}`, done: done.has(key), recipientIndex: ri, recipientName: String(r.name ?? "") });
        }
      }
    }
  });
  return out;
}

/**
 * The page's Tasks panel as text: one block per care recipient — their name
 * (relationship), their note when asked for, then their numbered tasks
 * (founder 2026-09-29: "the care recipient and the notes… if it's more than
 * one will it separate for each recipient").
 */
export function recipientBlocks(shift: Doc, items: TaskItem[], opts: { withNotes?: boolean; withDone?: boolean } = {}): string[] {
  const recipients = (Array.isArray(shift.careRecipients) ? shift.careRecipients : []) as Array<CareRecipient | string>;
  const out: string[] = [];
  recipients.forEach((r, ri) => {
    if (typeof r === "string") return;
    if (out.length) out.push("");
    out.push(`${r.name}${r.relationship ? ` (${r.relationship})` : ""}`);
    if (opts.withNotes && typeof r.notes === "string" && r.notes.trim()) out.push(`Note: ${r.notes.trim()}`);
    const mine = items.filter((t) => t.recipientIndex === ri);
    if (mine.length === 0) { out.push("Tasks: none"); return; }
    out.push("Tasks:", ...mine.map((t) => `${t.number}. ${t.label}${opts.withDone && t.done ? " — done" : ""}`));
  });
  return out;
}

/**
 * The visit-level notes at the top of the start text: the booking's own note
 * (booking_requests.notes) and the visit's own note when it differs (the
 * schedule-change note on a visit that request created). Each recipient's
 * note is in that recipient's block (recipientBlocks).
 */
export function noteLines(shift: Doc, bookingNote?: string | null): string[] {
  const out: string[] = [];
  const visitNote = typeof shift.notes === "string" && shift.notes.trim() ? shift.notes.trim() : "";
  const booking = typeof bookingNote === "string" && bookingNote.trim() ? bookingNote.trim() : "";
  if (booking) out.push(`Booking note: ${booking}`);
  if (visitNote && visitNote !== booking) out.push(`${booking ? "Visit note" : "Note"}: ${visitNote}`);
  return out;
}

export function clock(ms: number, timeZone: string = DEFAULT_TZ): string {
  return new Date(ms).toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" });
}

export type VisitLoad = { ok: true; id: string; shift: Doc; ref: FirebaseFirestore.DocumentReference } | { ok: false; reason: "not_found" | "not_yours" | "none_today" | "ambiguous"; message: string; candidates?: Array<{ shiftId: string; line: string }> };

/**
 * Which visit they mean: the given shiftId, else today's visit — the one in
 * progress, or the scheduled one (for START, the one whose window is open,
 * else the next). Two candidates → ask.
 */
export async function resolveVisit(caregiverId: string, shiftId: unknown, want: "start" | "in_progress"): Promise<VisitLoad> {
  if (typeof shiftId === "string" && shiftId) {
    const snap = await db.collection("shifts").doc(shiftId).get();
    if (!snap.exists) return { ok: false, reason: "not_found", message: "I can't find that visit." };
    const shift = snap.data() as Doc;
    if (shift.caregiverId !== caregiverId) return { ok: false, reason: "not_yours", message: "That visit isn't yours." };
    // The id we were given IS the visit's id — the shared write (shifts/visitActions.ts) is keyed by it.
    return { ok: true, id: snap.id || shiftId, shift, ref: snap.ref };
  }
  // "Today" is the VISIT's own date at its care location (2026-11-09, all U.S. zones): query the dates that are
  // "today" somewhere in the U.S. right now (1-3 of them), then keep the visits whose own zone says today.
  const snap = await db.collection("shifts").where("caregiverId", "==", caregiverId).where("date", "in", todayDatesAcrossZones()).get();
  const docs = snap.docs.filter((d) => d.data().caregiverId === caregiverId && isTodayAtCareLocation(d.data() as Doc));
  const inProgress = docs.filter((d) => d.data().status === "in-progress");
  if (want === "in_progress" || inProgress.length > 0) {
    if (inProgress.length === 1) return { ok: true, id: inProgress[0].id, shift: inProgress[0].data() as Doc, ref: inProgress[0].ref };
    if (inProgress.length > 1) return { ok: false, reason: "ambiguous", message: "You have more than one visit in progress — which one?", candidates: inProgress.map((d) => ({ shiftId: d.id, line: visitLine(d.data() as Doc) })) };
    if (want === "in_progress") return { ok: false, reason: "none_today", message: "You don't have a visit in progress right now." };
  }
  const scheduled = docs.filter((d) => d.data().status === "scheduled" && !isShiftOverdue(d.data() as Doc))
    .sort((a, b) => String(a.data().startTime ?? "").localeCompare(String(b.data().startTime ?? "")));
  if (scheduled.length === 0) return { ok: false, reason: "none_today", message: "I don't see a visit on your schedule today." };
  const open = scheduled.filter((d) => { const m = startsInMinutes(d.data() as Doc); return m !== null && m <= START_WINDOW_MINUTES; });
  // Two visits could be meant → ask, never take the earlier one (founder 2026-09-30: the record's id decides, not a guess).
  const pool = open.length > 0 ? open : scheduled;
  if (pool.length > 1) return { ok: false, reason: "ambiguous", message: "Which visit?", candidates: pool.map((d) => ({ shiftId: d.id, line: visitLine(d.data() as Doc) })) };
  const pick = pool[0];
  return { ok: true, id: pick.id, shift: pick.data() as Doc, ref: pick.ref };
}

// ── Start Shift ──────────────────────────────────────────────────────────────
export type StartResult =
  | { ok: true; shiftId: string; alreadyStarted: boolean; text: string; tasks: TaskItem[]; startedAt: string }
  | { ok: false; reason: string; message: string; candidates?: Array<{ shiftId: string; line: string }>; gate?: "membership" | "background"; caregiver?: Doc };

/**
 * START: resolve which visit, then the shared startVisit (shifts/visitActions.ts)
 * does every check and the write; this wraps its refusal in Evia's keyword hints.
 */
export async function startVisit(caregiverId: string, shiftId: unknown, nowMs = Date.now()): Promise<StartResult> {
  const v = await resolveVisit(caregiverId, shiftId, "start");
  if (!v.ok) return { ok: false, reason: v.reason, message: v.message + (v.candidates ? "\n" + v.candidates.map((c, i) => `${i + 1}. ${c.line}`).join("\n") : "") };
  const { shift } = v;
  const tasks = taskItems(shift);
  const r = await startVisitShared({ caregiverId, shiftId: v.id, nowMs });
  if (!r.ok) {
    if (r.reason === "another_in_progress" && r.other) {
      return { ok: false, reason: r.reason, message: `${r.message} (${visitLine(r.other.shift)}). Say finish when that one's over, then start this one.` };
    }
    if (r.reason === "too_early") return { ok: false, reason: r.reason, message: `${r.message} Say start then.` };
    if (r.reason === "membership" || r.reason === "background") return { ok: false, reason: r.reason, message: r.message, gate: r.reason, caregiver: r.caregiver };
    return { ok: false, reason: r.reason, message: r.message };
  }
  if (r.alreadyStarted) {
    return { ok: true, shiftId: v.id, alreadyStarted: true, startedAt: String(shift.startedAt ?? ""), tasks, text: `This visit is already in progress, ${visitLine(shift)}.` };
  }
  const started = clock(nowMs);
  const bookingSnap = shift.bookingRequestId ? await db.collection("booking_requests").doc(String(shift.bookingRequestId)).get().catch(() => null) : null;
  const bookingNote = bookingSnap?.exists ? ((bookingSnap.data()?.notes as string | undefined) ?? null) : null;
  const lines = [`Started ${started} — ${visitLine(shift)}.`, ...noteLines(shift, bookingNote)];
  const blocks = recipientBlocks(shift, tasks, { withNotes: true });
  if (blocks.length) lines.push("", ...blocks);
  // Evia's voice (2026-10-26): free text during the visit is read for meaning
  // (visitMode.ts); DONE n / NOTE … / FINISH stay the fast path.
  lines.push("", tasks.length > 0
    ? "As you go, just tell me what you've finished (like \"done with 1 and 3\"), and tell me when the visit is over. To send the family a note, say note and then your message."
    : "Tell me when the visit is over. To send the family a note, say note and then your message.");
  lines.push(`Prefer the page? Open this visit: ${visitPageLink(v.id)}`);
  return { ok: true, shiftId: v.id, alreadyStarted: false, startedAt: new Date(nowMs).toISOString(), tasks, text: lines.join("\n") };
}

// ── Tasks ────────────────────────────────────────────────────────────────────
export type TasksResult =
  | { ok: true; shiftId: string; tasksCompleted: string[]; text: string; tasks: TaskItem[] }
  | { ok: false; reason: string; message: string; candidates?: Array<{ shiftId: string; line: string }> };

/**
 * The page's toggleTask / toggleCategory writes. Over text a repeated "DONE 3"
 * must never UN-check (live 2026-09-28: the agent re-sent a done task and the
 * family was told "unchecked … not done after all"), so `completed` omitted
 * means check off; UNDO n / completed:false un-checks.
 */
export async function checkTasks(caregiverId: string, shiftId: unknown, sel: { numbers?: number[]; keys?: string[]; completed?: boolean }): Promise<TasksResult> {
  const v = await resolveVisit(caregiverId, shiftId, "in_progress");
  if (!v.ok) return { ok: false, reason: v.reason, message: v.message, candidates: v.candidates };
  if (v.shift.status !== "in-progress") return { ok: false, reason: "not_in_progress", message: "Tasks can only be checked off while the visit is in progress. Say start when you're there." };
  const items = taskItems(v.shift);
  const keys = new Set<string>();
  for (const n of sel.numbers ?? []) { const it = items.find((t) => t.number === n); if (!it) return { ok: false, reason: "bad_number", message: `There's no task ${n} — the list runs 1 to ${items.length}.` }; keys.add(it.key); }
  for (const k of sel.keys ?? []) keys.add(k);
  if (keys.size === 0) return { ok: false, reason: "no_selection", message: "Which task? Tell me its number." };
  const prev: string[] = Array.isArray(v.shift.tasksCompleted) ? (v.shift.tasksCompleted as string[]) : [];
  const complete = sel.completed ?? true;
  const next = complete ? [...new Set([...prev, ...keys])] : prev.filter((k) => !keys.has(k));
  await v.ref.update({ tasksCompleted: next });
  const after = items.map((t) => ({ ...t, done: next.includes(t.key) }));
  const manyRecipients = new Set(after.map((t) => t.recipientIndex)).size > 1;
  const touched = after.filter((t) => keys.has(t.key)).map((t) => (manyRecipients && t.recipientName ? `${t.label} (${t.recipientName})` : t.label));
  const doneCount = after.filter((t) => t.done).length;
  return { ok: true, shiftId: v.id, tasksCompleted: next, tasks: after, text: `${complete ? "Checked off" : "Unchecked"}: ${touched.join(", ")} (${doneCount}/${after.length} done).` };
}

// ── Visit notes ──────────────────────────────────────────────────────────────
export type NoteResult = { ok: true; shiftId: string; text: string; note: { at: string; text: string; by: "caregiver" } } | { ok: false; reason: string; message: string; candidates?: Array<{ shiftId: string; line: string }> };
export async function addVisitNote(caregiverId: string, shiftId: unknown, noteText: unknown, nowMs = Date.now()): Promise<NoteResult> {
  const text = String(noteText ?? "").trim();
  if (!text) return { ok: false, reason: "empty", message: "What should the note say?" };
  const v = await resolveVisit(caregiverId, shiftId, "in_progress");
  if (!v.ok) return { ok: false, reason: v.reason, message: v.message, candidates: v.candidates };
  if (v.shift.status !== "in-progress") return { ok: false, reason: "not_in_progress", message: "Visit notes can only be added while the visit is in progress." };
  const note = { at: new Date(nowMs).toISOString(), text, by: "caregiver" as const };
  await v.ref.update({ notesLog: admin.firestore.FieldValue.arrayUnion(note), updatedAt: admin.firestore.FieldValue.serverTimestamp() });
  return { ok: true, shiftId: v.id, note, text: "Noted. The family can see it on the visit." };
}

// ── End ──────────────────────────────────────────────────────────────────────
export type EndResult =
  | { ok: true; shiftId: string; alreadyCompleted: boolean; text: string; completedAt: string }
  | { ok: false; reason: string; message: string; candidates?: Array<{ shiftId: string; line: string }> };
/**
 * The time the care provider says they really finished, read from their own words ("finished at 1pm", "I left at 3",
 * "completed at 3pm"), as an instant on the visit's day in its zone; null when they stated none.
 * Live 2026-12-01 / 12-03: "Finished at 1pm" and "Finish and I completed at 3pm" both ended the visit at the time
 * of the text (1:49, 3:46) — the finish time was read nowhere, so it had to be corrected again at submit.
 */
export async function readStatedEndMs(said: Array<string | null | undefined>, shift: Doc): Promise<number | null> {
  const text = said.map((s) => String(s ?? "").trim()).filter(Boolean).join("\n").slice(0, 600);
  if (!text || !shift.date) return null;
  const raw = await quickComplete(
    `A care provider is ending a home-care visit scheduled ${String(shift.startTime ?? "")}–${String(shift.endTime ?? "")} (24-hour). ` +
    `Did they state the clock time they actually finished, left or clocked out ("finished at 1pm", "I left at 3", "done at 2:45", "completed at 3pm")? ` +
    `Reply ONLY that time as HH:MM in 24-hour time, or NONE. A start or arrival time is not a finish time. Never invent a time.`,
    text, { maxTokens: 8, model: resolveCaraModelConfig("quick").model },
  ).catch(() => "NONE");
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(raw);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  const ms = wallToInstantMs(shift.date, `${m[1].padStart(2, "0")}:${m[2]}`, careZoneOf(shift));
  return Number.isFinite(ms) ? ms : null;
}

/**
 * FINISH: resolve which visit, then the shared endVisit (shifts/visitActions.ts) checks and writes. `said` is what
 * the care provider texted on the way here (the finish message, the closing-note reply); a finish time in it is the
 * clock-out, whichever route ended the visit.
 */
export async function endVisit(caregiverId: string, shiftId: unknown, closingNote: unknown, nowMs = Date.now(), said: Array<string | null | undefined> = []): Promise<EndResult> {
  const v = await resolveVisit(caregiverId, shiftId, "in_progress");
  if (!v.ok) return { ok: false, reason: v.reason, message: v.message, candidates: v.candidates };
  const { shift } = v;
  const notes = String(closingNote ?? "").trim();
  const statedMs = shift.status === "in-progress" ? await readStatedEndMs(said, shift) : null;
  const r = await endVisitShared({ caregiverId, shiftId: v.id, closingNote: notes, nowMs, endedAtMs: statedMs });
  if (!r.ok) return { ok: false, reason: r.reason, message: r.message };
  if (r.alreadyCompleted) return { ok: true, shiftId: v.id, alreadyCompleted: true, completedAt: String(shift.completedAt ?? ""), text: `That visit already ended, ${visitLine(shift)}.` };
  const items = taskItems(shift);
  const doneCount = items.filter((t) => t.done).length;
  const endMs = Date.parse(r.completedAt);
  const timeLine = r.endedAtStated ? ` Your clock-out is ${clock(endMs)}, as you said.` : statedMs !== null ? ` That time is before you started, so your clock-out is now. Tell me the right time when you submit.` : "";
  return { ok: true, shiftId: v.id, alreadyCompleted: false, completedAt: r.completedAt, text: `Ended ${clock(endMs)} — ${visitLine(shift)}.${items.length ? ` Tasks ${doneCount}/${items.length}.` : ""}${notes ? " Your closing note is on the visit." : ""}${timeLine} Thank you! When you're ready, say submit and I'll send your hours in for payment.${r.endedAtStated ? "" : lateEndHint(shift, nowMs)}` };
}

/** The visit was ended well after it was due with no finish time given: the clock-out is "now", so say how to fix it. */
function lateEndHint(shift: Record<string, any>, nowMs: number): string {
  const due = shift.date && shift.endTime ? wallToInstantMs(shift.date, shift.endTime, careZoneOf(shift)) : NaN;
  return Number.isFinite(due) && nowMs - due > 15 * 60 * 1000
    ? " I used now as your clock-out. If you left earlier, tell me the time and I'll use it."
    : "";
}

// ── The texted keywords (routeCaregiver): START · DONE n · UNDO n · NOTE … · TASKS · FINISH · SKIP ──
export const END_PROMPT = "Ending the visit. Any closing note for the family? If not, just say no.";
/** The END question's "no note" words — the visit ends without one. CANCEL / never mind keep it in progress. */
const END_NO_NOTE = new Set(["SKIP", "NO", "NONE", "NOPE", "NOTHING", "NO THANKS"]);

// The parked END question expires like every other parked step (30 minutes, the shared idiom) — before 2026-10-11 it
// never did, so a text sent hours later could end the visit as its closing note.
export const PENDING_END_TTL_MS = 30 * 60 * 1000;
export interface PendingShiftEnd { shiftId: string; at: string; expiresAt?: string; said?: string }
/** Parks the END question for THIS visit (FINISH keyword, the "which visit?" pick, and visit mode's "I'm done" all use it). */
export async function parkShiftEnd(phone: string, shiftId: string, nowMs = Date.now(), said?: string): Promise<void> {
  const expiresAt = new Date(nowMs + PENDING_END_TTL_MS).toISOString();
  const words = String(said ?? "").trim().slice(0, 300);
  await db.collection("agent_sessions").doc(phone).set(
    { pendingShiftEnd: { shiftId, at: new Date(nowMs).toISOString(), expiresAt, ...(words ? { said: words } : {}) } satisfies PendingShiftEnd, stateExpiresAt: expiresAt },
    { merge: true },
  ).catch(() => {});
}
export function pendingEndExpired(p: PendingShiftEnd, nowMs = Date.now()): boolean {
  // A park written before the expiry existed carries only `at` — it expires 30 minutes after that; one with neither expires now.
  const t = p.expiresAt ? Date.parse(p.expiresAt) : p.at ? Date.parse(p.at) + PENDING_END_TTL_MS : NaN;
  return !Number.isFinite(t) || t < nowMs;
}
/** What the END question is about, for a mid-step question: the visit, what SKIP / a note / CANCEL do. Nothing has ended yet. */
export async function endStepFacts(caregiverId: string, shiftId: string): Promise<string> {
  const snap = await db.collection("shifts").doc(shiftId).get().catch(() => null);
  const shift = snap?.exists ? (snap.data() as Doc) : null;
  const items = shift ? taskItems(shift) : [];
  const visit = shift && shift.caregiverId === caregiverId ? `The visit being ended: ${visitLine(shift)}${items.length ? ` — tasks ${items.filter((t) => t.done).length}/${items.length} done` : ""}.` : "The visit being ended is the care provider's visit in progress.";
  return `${visit} The visit is still in progress — nothing has ended yet. Replying with a note ends the visit and saves that note on it as the closing note, which the family can see; ` +
    "SKIP ends the visit without a note; CANCEL keeps the visit in progress. Ending the visit is the Bookings page's End button: the visit is marked completed and the care provider then replies SUBMIT to submit hours.";
}

/**
 * Deterministic keyword protocol the start text announced ("Reply DONE 1…,
 * NOTE …, END"). Returns "handled" | "passthrough". A pending END question
 * (`pendingShiftEnd`) takes the next text as the closing note, or SKIP.
 */
export async function handleInShiftKeyword(phone: string, chatId: string, caregiverId: string, text: string, session: Record<string, unknown>): Promise<"handled" | "passthrough"> {
  const raw = text.trim();
  const upper = raw.toUpperCase();
  const say = (m: string) => sendMessage(chatId, m);
  // "Which visit?" parked by an ambiguous keyword: a number (or a family name the list holds) picks, then the keyword runs against THAT shift id.
  const choice = session.pendingVisitChoice as { candidates: Array<{ shiftId: string; line: string }>; keyword: string } | undefined;
  if (choice?.candidates?.length) {
    const clearChoice = () => db.collection("agent_sessions").doc(phone).update({ pendingVisitChoice: admin.firestore.FieldValue.delete() }).catch(() => {});
    if (upper === "CANCEL" || upper === "NO") { await clearChoice(); await say("Okay, nothing changed."); return "handled"; }
    const n = /^\d+$/.test(raw) ? Number(raw) : null;
    const lower = raw.toLowerCase();
    const byName = choice.candidates.filter((c) => c.line.toLowerCase().includes(lower));
    const picked = n !== null ? choice.candidates[n - 1] : byName.length === 1 ? byName[0] : undefined;
    if (!picked) { await say(whichVisitPrompt(choice.candidates)); return "handled"; }
    await clearChoice();
    await runKeywordOnShift(phone, chatId, caregiverId, choice.keyword, picked.shiftId, say);
    return "handled";
  }
  const pendingEnd = session.pendingShiftEnd as PendingShiftEnd | undefined;
  if (pendingEnd?.shiftId && pendingEndExpired(pendingEnd)) {
    // An expired END question never consumes a later text as the closing note — it is dropped and the text goes on as usual.
    await db.collection("agent_sessions").doc(phone).update({ pendingShiftEnd: admin.firestore.FieldValue.delete() }).catch(() => {});
  } else if (pendingEnd?.shiftId) {
    const noNote = END_NO_NOTE.has(upper.replace(/[^A-Z ]/g, "").replace(/\s+/g, " ").trim());
    if (upper === "CANCEL") {
      await db.collection("agent_sessions").doc(phone).update({ pendingShiftEnd: admin.firestore.FieldValue.delete() }).catch(() => {});
      await say("Okay, the visit stays in progress.");
      return "handled";
    }
    let declined = noNote;
    if (!noNote) {
      // A question mid-step is answered FROM the step (the visit, what SKIP / a note / CANCEL do) and the END question is
      // re-asked — never saved as the closing note. (Before 2026-10-11 it went to the agent with the step silently still
      // open, so the caregiver's next unrelated text ended the visit as its closing note.)
      // NONE is read for meaning, not matched to a word list (live 2026-12-01: "No ending note" was taken as a
      // question, answered "I'll end it without a note", and the question asked again).
      const kind = (await quickComplete(
        "A care provider was asked: \"Any closing note for the family? If not, just say no.\" Classify their reply with ONE word: " +
        "NONE if they decline or say there is no note, in any wording (\"no ending note\", \"nothing to add\", \"nah\", \"all good\", " +
        "\"no, I finished at 1pm\"); QUESTION if they ask something or ask for something else; NOTE if the reply is the note itself.",
        raw, { maxTokens: 3, model: resolveCaraModelConfig("quick").model },
      ).catch(() => "NOTE")).trim().toUpperCase();
      if (kind.startsWith("Q")) {
        await say(await answerMidFlow(raw, END_PROMPT, { audience: "caregiver", facts: await endStepFacts(caregiverId, pendingEnd.shiftId) }));
        return "handled";
      }
      declined = kind.startsWith("NONE");
    }
    const r = await endVisit(caregiverId, pendingEnd.shiftId, declined ? "" : raw, Date.now(), [pendingEnd.said, raw]);
    await db.collection("agent_sessions").doc(phone).update({ pendingShiftEnd: admin.firestore.FieldValue.delete() }).catch(() => {});
    await say(r.ok ? r.text : r.message);
    return "handled";
  }
  if (upper === "START" || upper === "ARRIVED") {
    const v = await resolveVisit(caregiverId, undefined, "start");
    if (!v.ok && v.reason === "ambiguous" && v.candidates) { await parkVisitChoice(phone, v.candidates, "START"); await say(whichVisitPrompt(v.candidates)); return "handled"; }
    await sayStartResult(phone, chatId, await startVisit(caregiverId, v.ok ? v.id : undefined), say);
    return "handled";
  }
  // FINISH (or "end shift" / "finish shift" / "end visit") — never the bare word END, which is the SMS opt-out keyword.
  if (upper === "FINISH" || upper === "FINISH SHIFT" || upper === "FINISH VISIT" || upper === "END SHIFT" || upper === "END VISIT" || upper === "END THE SHIFT" || upper === "END MY SHIFT") {
    const v = await resolveVisit(caregiverId, undefined, "in_progress");
    if (!v.ok && v.reason === "ambiguous" && v.candidates) { await parkVisitChoice(phone, v.candidates, "FINISH"); await say(whichVisitPrompt(v.candidates)); return "handled"; }
    if (!v.ok) { await say(v.message); return "handled"; }
    await parkShiftEnd(phone, v.id);
    await say(END_PROMPT);
    return "handled";
  }
  if (upper === "TASKS") {
    // The page's Tasks panel, re-listed mid-visit.
    const v = await resolveVisit(caregiverId, undefined, "in_progress");
    if (!v.ok && v.reason === "ambiguous" && v.candidates) { await parkVisitChoice(phone, v.candidates, "TASKS"); await say(whichVisitPrompt(v.candidates)); return "handled"; }
    if (!v.ok) { await say(v.message); return "handled"; }
    const items = taskItems(v.shift);
    if (items.length === 0) { await say("This visit has no care plan tasks."); return "handled"; }
    const doneCount = items.filter((t) => t.done).length;
    await say([`Tasks (${doneCount}/${items.length} done):`, "", ...recipientBlocks(v.shift, items, { withDone: true }), "", "Tell me a number when you've finished one and I'll check it off."].join("\n"));
    return "handled";
  }
  const undo = /^UNDO\b\s*(.*)$/i.exec(raw);
  if (undo) {
    const numbers = (undo[1].match(/\d+/g) ?? []).map(Number);
    if (numbers.length === 0) { await say("Which task should I un-check? Say undo and its number."); return "handled"; }
    const r = await checkTasks(caregiverId, undefined, { numbers, completed: false });
    if (!r.ok && r.reason === "ambiguous" && r.candidates) { await parkVisitChoice(phone, r.candidates, raw); await say(whichVisitPrompt(r.candidates)); return "handled"; }
    await say(r.ok ? r.text : r.message);
    return "handled";
  }
  const done = /^DONE\b\s*(.*)$/i.exec(raw);
  if (done) {
    const numbers = (done[1].match(/\d+/g) ?? []).map(Number);
    // No number: "Done", "Done with shift", "done with the bathing" are free text, not the DONE n shortcut. They go to visit mode,
    // which reads them against the visit (live 2026-11-23: "Done" and "Done with shift" got a canned task prompt twice).
    if (numbers.length === 0) return "passthrough";
    const r = await checkTasks(caregiverId, undefined, { numbers });
    if (!r.ok && r.reason === "ambiguous" && r.candidates) { await parkVisitChoice(phone, r.candidates, raw); await say(whichVisitPrompt(r.candidates)); return "handled"; }
    await say(r.ok ? r.text : r.message);
    return "handled";
  }
  const note = /^NOTE\b[:\s-]*([\s\S]*)$/i.exec(raw);
  if (note) {
    const r = await addVisitNote(caregiverId, undefined, note[1]);
    if (!r.ok && r.reason === "ambiguous" && r.candidates) { await parkVisitChoice(phone, r.candidates, raw); await say(whichVisitPrompt(r.candidates)); return "handled"; }
    await say(r.ok ? r.text : r.message);
    return "handled";
  }
  return "passthrough";
}

export const whichVisitPrompt = (candidates: Array<{ line: string }>) => `Which visit? ${candidates.map((c, i) => `${i + 1} for ${c.line}`).join(", or ")}.`;

/**
 * The start text, or the refusal. A gate refusal (membership / background —
 * the server's rule, since 2026-10-11 also behind the texted START) is the
 * site's modal over SMS: its copy + its CTA link (textCaregiverGateBlock), the
 * same as every other gated action by text.
 */
async function sayStartResult(phone: string, chatId: string, r: StartResult, say: (m: string) => Promise<unknown>): Promise<void> {
  if (!r.ok && r.gate) { await textCaregiverGateBlock(phone, chatId, r.gate, r.caregiver ?? {}); return; }
  await say(r.ok ? r.text : r.message);
}
async function parkVisitChoice(phone: string, candidates: Array<{ shiftId: string; line: string }>, keyword: string): Promise<void> {
  await db.collection("agent_sessions").doc(phone).set({ pendingVisitChoice: { candidates, keyword, at: new Date().toISOString() }, stateExpiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() }, { merge: true }).catch(() => {});
}
/** The keyword the caregiver texted, run against the visit they then picked. */
async function runKeywordOnShift(phone: string, chatId: string, caregiverId: string, keyword: string, shiftId: string, say: (m: string) => Promise<unknown>): Promise<void> {
  const upper = keyword.trim().toUpperCase();
  if (upper === "START") { await sayStartResult(phone, chatId, await startVisit(caregiverId, shiftId), say); return; }
  if (upper === "FINISH") {
    await parkShiftEnd(phone, shiftId);
    await say(END_PROMPT); return;
  }
  if (upper === "TASKS") {
    const v = await resolveVisit(caregiverId, shiftId, "in_progress");
    if (!v.ok) { await say(v.message); return; }
    const items = taskItems(v.shift); const doneCount = items.filter((t) => t.done).length;
    await say(items.length ? [`Tasks (${doneCount}/${items.length} done):`, "", ...recipientBlocks(v.shift, items, { withDone: true }), "", "Tell me a number when you've finished one and I'll check it off."].join("\n") : "This visit has no care plan tasks.");
    return;
  }
  const undo = /^UNDO\b\s*(.*)$/i.exec(keyword);
  if (undo) { const r = await checkTasks(caregiverId, shiftId, { numbers: (undo[1].match(/\d+/g) ?? []).map(Number), completed: false }); await say(r.ok ? r.text : r.message); return; }
  const done = /^DONE\b\s*(.*)$/i.exec(keyword);
  if (done) { const nums = (done[1].match(/\d+/g) ?? []).map(Number); if (nums.length === 0) { await parkShiftEnd(phone, shiftId); await say(END_PROMPT); return; } const r = await checkTasks(caregiverId, shiftId, { numbers: nums }); await say(r.ok ? r.text : r.message); return; }
  const note = /^NOTE\b[:\s-]*([\s\S]*)$/i.exec(keyword);
  if (note) { const r = await addVisitNote(caregiverId, shiftId, note[1]); await say(r.ok ? r.text : r.message); return; }
  await say("Okay.");
}
