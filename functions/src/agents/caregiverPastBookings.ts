// agents/caregiverPastBookings.ts — the caregiver Bookings page's PAST BOOKINGS
// tab (components/caregiver/CaregiverBookingsPage.tsx PastBookingGroupCard,
// 2026-09-29), texted. Same queries, same grouping, same card, same buttons:
//
//   past    = shifts where caregiverId == me and status in completed / cancelled,
//             date desc
//   missed  = shifts where caregiverId == me and status scheduled, date <= today,
//             kept only when the page would show them Overdue
//   grouped by bookingRequestId || clientId || id, missed first (the page merges
//   [...overdue, ...past]); the card = family · "N completed · N missed · N
//   cancelled" badges; two rows then "Show N more"; a completed row shows the
//   actual Started – Ended stamps and the duration; a missed row shows the
//   Log Hours button (replaced by the gate button while blocked); clicking a
//   completed row expands: scheduled + actual times, tasks per recipient
//   (done / not done), the visit notes log and the closing note.
//
//   Log Hours (the modal) = a scripted flow: actual start, actual end, tasks
//   done, a note, confirm → the page's exact write
//   {status:'completed', startedAt, completedAt, loggedManually:true,
//    tasksCompleted, completionNotes?, updatedAt} + its toast
//   "Hours logged successfully".
//
// Keywords announced in the texts: PAST (the tab), PAST VISITS (every visit),
// VISIT n (a completed visit's detail), LOG n (log hours for a missed visit).
import * as admin from "firebase-admin";
import { sendMessage, type AgentSession } from "../linq/client";
import { reaskOnce } from "./reask";
import { quickComplete } from "../utils/openaiClient";
import { isBackOutRequest, isQuestionOrOther, answerMidFlow as answerMidFlowShared } from "./stepHandler";
// Every mid-flow question here is a CAREGIVER's (2026-10-11): the shared answerer is briefed with what is on their screen.
const answerMidFlow = (text: string, reAsk: string, opts: { facts?: string } = {}) => answerMidFlowShared(text, reAsk, { audience: "caregiver", ...opts });
import { businessTodayStr, parseScheduledTimeMs, DEFAULT_TZ } from "../utils/scheduledTime";
import { shiftDisplayStatus } from "./shiftReschedule";
import { fmtDate, fmtTime } from "./caregiverBookingRequests";
import { taskItems, recipientBlocks, type TaskItem } from "./inShift";
import { checkCaregiverAccess, textCaregiverGateBlock } from "./caregiverAccessGate";
// The modal's write is the shared server rule's (shifts/visitActions.ts logHours, 2026-10-11): owner, missed visit,
// the gate, end after start — the same function the site's Log Hours button reaches through the queue.
import { logHours as logHoursShared } from "../shifts/visitActions";

const db = admin.firestore();
export const PAGE_SIZE = 2;
export const EMPTY_TEXT = "No past bookings. Completed and cancelled shifts will appear here.";
const FLOW_TTL_MS = 60 * 60 * 1000;
const DIDNT_CATCH = "Sorry, I'm not sure I followed.";

type Doc = Record<string, unknown>;
export interface PastShift extends Doc { id: string; date: string; status: string; startTime?: string; endTime?: string; clientName?: string; clientId?: string; bookingRequestId?: string }
export interface PastGroup { key: string; clientName: string; clientId: string; shifts: PastShift[] }

function tsMs(v: unknown): number | null {
  if (!v) return null;
  if (typeof v === "string") { const ms = Date.parse(v); return Number.isNaN(ms) ? null : ms; }
  if (typeof v === "object") {
    const o = v as { toMillis?: () => number; seconds?: number; _seconds?: number };
    if (typeof o.toMillis === "function") return o.toMillis();
    const s = typeof o.seconds === "number" ? o.seconds : typeof o._seconds === "number" ? o._seconds : null;
    return s === null ? null : s * 1000;
  }
  return null;
}
/** The page's fmtTs: "Sep 29, 8:45:51 PM" (business timezone). */
export function fmtStamp(v: unknown): string | null {
  const ms = tsMs(v);
  if (ms === null) return null;
  const d = new Date(ms);
  return `${d.toLocaleDateString("en-US", { timeZone: DEFAULT_TZ, month: "short", day: "numeric" })}, ${d.toLocaleTimeString("en-US", { timeZone: DEFAULT_TZ, hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true })}`;
}
/** The page's fmtDuration: "0:09:08". */
export function fmtDuration(startV: unknown, endV: unknown): string | null {
  const s = tsMs(startV), e = tsMs(endV);
  if (s === null || e === null) return null;
  const total = Math.round((e - s) / 1000);
  if (total <= 0) return null;
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), sec = total % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}
const isMissed = (s: PastShift) => s.status === "scheduled" || s.status === "pending";
const scheduledTimes = (s: PastShift) => `${fmtTime(s.startTime)}${s.endTime ? ` – ${fmtTime(s.endTime)}` : ""}`;

/** The tab's two listeners, merged and grouped the way the page does. */
export async function loadPastTab(caregiverId: string): Promise<PastGroup[]> {
  const today = businessTodayStr();
  const [pastSnap, overdueSnap] = await Promise.all([
    db.collection("shifts").where("caregiverId", "==", caregiverId).where("status", "in", ["completed", "cancelled"]).orderBy("date", "desc").get(),
    db.collection("shifts").where("caregiverId", "==", caregiverId).where("status", "in", ["scheduled"]).where("date", "<=", today).get(),
  ]);
  const toShift = (d: FirebaseFirestore.QueryDocumentSnapshot): PastShift => ({ ...(d.data() as Doc), id: d.id, date: String(d.data().date ?? ""), status: String(d.data().status ?? "") });
  const past = pastSnap.docs.map(toShift).filter((s) => s.caregiverId === caregiverId && (s.status === "completed" || s.status === "cancelled"))
    .sort((a, b) => b.date.localeCompare(a.date) || String(b.startTime ?? "").localeCompare(String(a.startTime ?? "")));
  const missed = overdueSnap.docs.map(toShift).filter((s) => s.caregiverId === caregiverId && s.status === "scheduled" && s.date <= today && shiftDisplayStatus(s) === "overdue");
  const groups = new Map<string, PastGroup>();
  for (const s of [...missed, ...past]) {
    const key = String(s.bookingRequestId || s.clientId || s.id);
    if (!groups.has(key)) groups.set(key, { key, clientName: String(s.clientName || "Client"), clientId: String(s.clientId ?? ""), shifts: [] });
    groups.get(key)!.shifts.push(s);
  }
  return [...groups.values()];
}

// ── The card ─────────────────────────────────────────────────────────────────
export function badgeLine(g: PastGroup): string {
  const completed = g.shifts.filter((s) => s.status === "completed").length;
  const cancelled = g.shifts.filter((s) => s.status === "cancelled").length;
  const missed = g.shifts.filter(isMissed).length;
  const badges = [completed > 0 ? `${completed} completed` : "", missed > 0 ? `${missed} missed` : "", cancelled > 0 ? `${cancelled} cancelled` : ""].filter(Boolean);
  return `${g.clientName}${badges.length ? ` · ${badges.join(" · ")}` : ""}`;
}
/** One row, numbered across the whole tab so VISIT n / LOG n are unambiguous. */
export function rowLine(n: number, s: PastShift): string {
  if (isMissed(s)) return `${n}. ${fmtDate(s.date)} · ${scheduledTimes(s)} · Missed (say log ${n} to log the hours)`;
  if (s.status === "completed") {
    const a = fmtStamp(s.startedAt), b = fmtStamp(s.completedAt), d = fmtDuration(s.startedAt, s.completedAt);
    const times = a && b ? `${a} – ${b}${d ? ` · ${d}` : ""}` : scheduledTimes(s);
    return `${n}. ${fmtDate(s.date)} · ${times} · Completed`;
  }
  return `${n}. ${fmtDate(s.date)} · ${scheduledTimes(s)} · Cancelled`;
}

export interface LastPastBookingList { at: string; items: Array<{ number: number; shiftId: string; status: string; clientName: string }>; offset?: number; total?: number }

export function pastTabText(groups: PastGroup[], opts: { from?: number; allVisits?: boolean } = {}): { text: string; shown: PastGroup[]; remaining: number; items: LastPastBookingList["items"] } {
  const from = opts.from ?? 0;
  if (groups.length === 0) return { text: EMPTY_TEXT, shown: [], remaining: 0, items: [] };
  const shown = groups.slice(from, from + PAGE_SIZE);
  const remaining = Math.max(0, groups.length - (from + shown.length));
  if (shown.length === 0) return { text: "That's all your past bookings.", shown, remaining: 0, items: [] };
  // Numbers run across the whole tab (all groups, all visits) so a later VISIT n / LOG n is exact.
  const items: LastPastBookingList["items"] = [];
  let n = 0;
  const numberFor = new Map<string, number>();
  for (const g of groups) for (const s of g.shifts) { n += 1; numberFor.set(s.id, n); items.push({ number: n, shiftId: s.id, status: isMissed(s) ? "missed" : s.status, clientName: g.clientName }); }
  const blocks = shown.map((g) => {
    const visible = opts.allVisits ? g.shifts : g.shifts.slice(0, 2);
    const lines = [badgeLine(g), ...visible.map((s) => rowLine(numberFor.get(s.id)!, s))];
    const hidden = g.shifts.length - visible.length;
    if (hidden > 0) lines.push(`+${hidden} more visit${hidden === 1 ? "" : "s"}. Say past visits and I'll show them all.`);
    return lines.join("\n");
  });
  const footer = ["Want the tasks and notes from a completed visit? Say visit and its number.", remaining > 0 ? "There are more too, just say more and I'll keep going." : ""].filter(Boolean).join(" ");
  return { text: [from === 0 ? "Here are your past bookings:" : "Here are the next ones:", "", blocks.join("\n\n"), "", footer].join("\n"), shown, remaining, items };
}

export async function sendCaregiverPastBookings(phone: string, chatId: string, caregiverId: string, opts: { more?: boolean; allVisits?: boolean } = {}) {
  const groups = await loadPastTab(caregiverId);
  let prev: LastPastBookingList | undefined;
  if (opts.more) {
    const sess = await db.collection("agent_sessions").doc(phone).get().catch(() => null);
    prev = (sess?.data()?.lastPastBookingList as LastPastBookingList | undefined) ?? undefined;
  }
  const from = opts.more && prev ? (prev.offset ?? 0) : 0;
  const r = pastTabText(groups, { from, allVisits: opts.allVisits === true });
  await sendMessage(chatId, r.text);
  await db.collection("agent_sessions").doc(phone).set(
    { lastPastBookingList: { at: new Date().toISOString(), items: r.items, offset: from + r.shown.length, total: groups.length } satisfies LastPastBookingList },
    { merge: true },
  ).catch(() => {});
  return { sent: true, count: r.shown.length, total: groups.length, remaining: r.remaining, items: r.items };
}

/** VISIT n / LOG n → the shift it named (from the last texted list). */
export function resolvePastRef(session: Record<string, unknown>, ref: { number?: unknown; shiftId?: unknown }): { shiftId: string; status?: string } | null {
  if (typeof ref.shiftId === "string" && ref.shiftId) return { shiftId: ref.shiftId };
  const list = session.lastPastBookingList as LastPastBookingList | undefined;
  const n = Number(ref.number);
  const it = list?.items.find((x) => x.number === n);
  return it ? { shiftId: it.shiftId, status: it.status } : null;
}

// ── A completed visit, expanded (the page's click-through) ───────────────────
export function visitDetailText(s: PastShift): string {
  if (isMissed(s)) return `${fmtDate(s.date)} · ${scheduledTimes(s)}. This visit was missed. Say log and its number and I'll log the hours.`;
  if (s.status !== "completed") return `${fmtDate(s.date)} · ${scheduledTimes(s)}. This visit was cancelled, so there's nothing to show.`;
  const lines = [`${fmtDate(s.date)} · Scheduled ${scheduledTimes(s)}`];
  const a = fmtStamp(s.startedAt), b = fmtStamp(s.completedAt), d = fmtDuration(s.startedAt, s.completedAt);
  if (a || b) lines.push(`Started ${a ?? "—"} · Ended ${b ?? "—"}${d ? ` · ${d}` : ""}`);
  const items = taskItems(s);
  if (items.length > 0) {
    const done = items.filter((t) => t.done).length;
    lines.push("", `Tasks (${done}/${items.length} done)`);
    const recipients = (Array.isArray(s.careRecipients) ? s.careRecipients : []) as Array<{ name?: string; relationship?: string } | string>;
    recipients.forEach((r, ri) => {
      if (typeof r === "string") return;
      const mine = items.filter((t) => t.recipientIndex === ri);
      if (mine.length === 0) return;
      lines.push(`${r.name}${r.relationship ? ` (${r.relationship})` : ""}`, ...mine.map((t) => `• ${t.label} — ${t.done ? "done" : "not done"}`));
    });
  }
  const log = (Array.isArray(s.notesLog) ? s.notesLog : []) as Array<{ at?: string; text?: string }>;
  const notes = log.filter((n) => typeof n.text === "string" && n.text.trim());
  if (notes.length) {
    lines.push("", "Visit notes");
    for (const n of notes) { const ms = typeof n.at === "string" ? Date.parse(n.at) : NaN; const t = Number.isFinite(ms) ? new Date(ms).toLocaleTimeString("en-US", { timeZone: DEFAULT_TZ, hour: "numeric", minute: "2-digit" }) : ""; lines.push(`• ${t ? `${t} — ` : ""}${String(n.text).trim()}`); }
  }
  const closing = typeof s.completionNotes === "string" ? s.completionNotes.trim() : "";
  if (closing) lines.push("", "Care Provider note", closing);
  return lines.join("\n");
}

export async function sendPastVisitDetail(chatId: string, caregiverId: string, shiftId: string): Promise<boolean> {
  const snap = await db.collection("shifts").doc(shiftId).get();
  if (!snap.exists || snap.data()?.caregiverId !== caregiverId) { await sendMessage(chatId, "That visit isn't on your Past Bookings tab."); return false; }
  await sendMessage(chatId, visitDetailText({ ...(snap.data() as Doc), id: snap.id, date: String(snap.data()?.date ?? ""), status: String(snap.data()?.status ?? "") }));
  return true;
}

// ── Log Hours — the modal as a scripted flow ─────────────────────────────────
export interface LogHoursFlowData {
  shiftId: string; clientName: string; date: string; startTime: string; endTime: string;
  startDate?: string; startAt?: string; endDate?: string; endAt?: string;
  tasks?: string[]; note?: string;
  taskList: Array<{ number: number; key: string; label: string; recipientName: string }>;
}
// Evia's voice (2026-10-26): the questions a person would ask; KEEP / SAME, ALL /
// NONE, SKIP / NO and LOG / YES still work exactly as before.
const START_Q = (d: LogHoursFlowData) => `Let's log your hours for ${d.clientName} on ${fmtDate(d.date)}. What time did you actually start? If it was the scheduled ${fmtTime(d.startTime)}, just say same.`;
const END_Q = (d: LogHoursFlowData) => `And what time did you finish? If it was the scheduled ${fmtTime(d.endTime)}, just say same.`;
const TASKS_ASK = "Which ones did you get to? Tell me the numbers, or say all or none.";
const TASKS_Q = (d: LogHoursFlowData, shift: Doc) => [`Which tasks were done?`, ...recipientBlocks(shift, taskItems(shift) as TaskItem[], { withNotes: true }), "", TASKS_ASK].join("\n");
const NOTE_Q = "Any notes about the visit for the family? If not, just say no.";
/** The Log Hours modal's facts at any step: the visit, what has been entered so far, the task list, and what LOG does. */
const VISIT_FACTS = (d: LogHoursFlowData) => [
  `Log Hours is for a visit that was missed on the schedule: ${d.clientName}, ${fmtDate(d.date)}, scheduled ${fmtTime(d.startTime)} – ${fmtTime(d.endTime)}.`,
  d.startAt ? `Actual start entered: ${fmtDate(d.startDate ?? d.date)} ${fmtTime(d.startAt)}.` : "Actual start: not entered yet.",
  d.endAt ? `Actual end entered: ${fmtDate(d.endDate ?? d.date)} ${fmtTime(d.endAt)}.` : "Actual end: not entered yet.",
  d.taskList.length ? `The visit's tasks, numbered: ${d.taskList.map((t) => `${t.number}. ${t.label}${t.recipientName ? ` (${t.recipientName})` : ""}`).join("; ")}.` : "The visit has no care plan tasks.",
  d.tasks ? `Tasks marked done: ${d.tasks.length}/${d.taskList.length}.` : "",
  d.note !== undefined ? (d.note ? `Note entered: "${d.note}".` : "No note.") : "",
  "\"Same\" uses the scheduled time. Saying yes to the final recap marks the visit completed with these times, tasks and note — the modal's Log Hours — and then \"submit\" submits the hours for payment; nothing is saved before that yes. Saying no / cancel leaves the visit as missed.",
].filter(Boolean).join(" ");
function totalLabel(d: LogHoursFlowData): string | null {
  const s = parseScheduledTimeMs(`${d.startDate}T${d.startAt}:00`), e = parseScheduledTimeMs(`${d.endDate}T${d.endAt}:00`);
  if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return null;
  const mins = Math.round((e - s) / 60000);
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}
const CONFIRM_Q = (d: LogHoursFlowData) => {
  const doneCount = (d.tasks ?? []).length;
  return [
    `Log hours for ${d.clientName}, ${fmtDate(d.date)}:`,
    `Started ${fmtDate(d.startDate ?? d.date)} ${fmtTime(d.startAt)} · Ended ${fmtDate(d.endDate ?? d.date)} ${fmtTime(d.endAt)}${totalLabel(d) ? ` · ${totalLabel(d)}` : ""}`,
    `Tasks done: ${doneCount}/${d.taskList.length}`,
    d.note ? `Note: ${d.note}` : "No note.",
    "", "Want me to save that?",
  ].join("\n");
};

async function parse(prompt: string, text: string): Promise<string> {
  return quickComplete(prompt + "\nReply with ONLY the requested value — no explanation.", text, { maxTokens: 60 }).catch(() => "__parse_error__");
}
/** "7:30 pm" / "19:30" / "KEEP" → HH:MM; an explicit date ("Sep 29 at 7pm") is returned too. */
async function parseWhen(text: string, keepTime: string, defaultDate: string): Promise<{ time: string; date: string } | null> {
  const norm = text.trim().toUpperCase();
  if (norm === "KEEP" || norm === "SAME") return { time: keepTime, date: defaultDate };
  const raw = await parse(`Today is ${businessTodayStr()} (Pacific). The care provider is naming the ACTUAL clock time of a visit that already happened. Reply "YYYY-MM-DD HH:MM" (24-hour) when they gave a date too, otherwise "HH:MM" alone. Reply NONE if no time is given.`, text);
  const dt = /(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})/.exec(raw);
  if (dt) return { date: dt[1], time: `${dt[2].padStart(2, "0")}:${dt[3]}` };
  const t = /(\d{1,2}):(\d{2})/.exec(raw);
  if (!t) return null;
  return { date: defaultDate, time: `${t[1].padStart(2, "0")}:${t[2]}` };
}

export async function startLogHoursFlow(phone: string, chatId: string, session: AgentSession, args: { caregiverId: string; shiftId: string }): Promise<{ started: boolean; reason?: string }> {
  const snap = await db.collection("shifts").doc(args.shiftId).get();
  const shift = snap.data() as Doc | undefined;
  if (!snap.exists || !shift || shift.caregiverId !== args.caregiverId) { await sendMessage(chatId, "That visit isn't on your Past Bookings tab."); return { started: false, reason: "not_found" }; }
  const asPast: PastShift = { ...shift, id: snap.id, date: String(shift.date ?? ""), status: String(shift.status ?? "") };
  if (!isMissed(asPast) || shiftDisplayStatus(asPast) !== "overdue") { await sendMessage(chatId, `That visit is ${asPast.status === "completed" ? "already completed" : asPast.status}, so there's nothing to log. Logging hours is only for a missed visit.`); return { started: false, reason: "not_missed" }; }
  // The page swaps Log Hours for the gate button while blocked.
  const access = await checkCaregiverAccess(args.caregiverId);
  if (!access.ok && access.block !== "transport") { await textCaregiverGateBlock(phone, chatId, access.block, access.caregiver as Record<string, unknown>); return { started: false, reason: "gated" }; }
  const items = taskItems(shift);
  const data: LogHoursFlowData = {
    shiftId: snap.id, clientName: String(shift.clientName || "the family"), date: asPast.date,
    startTime: String(shift.startTime ?? ""), endTime: String(shift.endTime ?? shift.startTime ?? ""),
    taskList: items.map((t) => ({ number: t.number, key: t.key, label: t.label, recipientName: t.recipientName })),
  };
  await db.collection("agent_sessions").doc(phone).update({ logHoursFlowStep: "lh_start", logHoursFlowData: data, stateExpiresAt: new Date(Date.now() + FLOW_TTL_MS).toISOString() });
  await sendMessage(chatId, START_Q(data));
  return { started: true };
}

export async function handleLogHoursFlowStep(phone: string, chatId: string, text: string, session: AgentSession): Promise<void> {
  const step = (session as unknown as Record<string, unknown>).logHoursFlowStep as string;
  const data = (((session as unknown as Record<string, unknown>).logHoursFlowData ?? {}) as LogHoursFlowData);
  const ref = db.collection("agent_sessions").doc(phone);
  const clear = () => ref.update({ logHoursFlowStep: admin.firestore.FieldValue.delete(), logHoursFlowData: admin.firestore.FieldValue.delete(), stateExpiresAt: admin.firestore.FieldValue.delete() });
  const cancelled = async () => { await clear(); await sendMessage(chatId, "No problem, I didn't log anything. The visit still shows as missed."); };
  const next = async (patch: Partial<LogHoursFlowData>, stepName: string, question: string) => {
    await ref.update({ logHoursFlowStep: stepName, logHoursFlowData: { ...data, ...patch } });
    await sendMessage(chatId, question);
  };

  if (step === "lh_start") {
    const q = START_Q(data);
    if (await isBackOutRequest(text, q)) return cancelled();
    if (await isQuestionOrOther(text, q)) { await sendMessage(chatId, await answerMidFlow(text, q, { facts: VISIT_FACTS(data) })); return; }
    const w = await parseWhen(text, data.startTime, data.date);
    if (!w) { await reaskOnce(chatId, DIDNT_CATCH, q); return; }
    return next({ startDate: w.date, startAt: w.time }, "lh_end", END_Q(data));
  }
  if (step === "lh_end") {
    const q = END_Q(data);
    if (await isBackOutRequest(text, q)) return cancelled();
    if (await isQuestionOrOther(text, q)) { await sendMessage(chatId, await answerMidFlow(text, q, { facts: VISIT_FACTS(data) })); return; }
    // The page defaults the end DATE to the next day when the scheduled end is before the start (crosses midnight).
    const crosses = (data.endTime || "") < (data.startTime || "");
    const defaultEndDate = crosses ? addDays(data.startDate ?? data.date, 1) : (data.startDate ?? data.date);
    const w = await parseWhen(text, data.endTime, defaultEndDate);
    if (!w) { await reaskOnce(chatId, DIDNT_CATCH, q); return; }
    // Like the modal: the end date is the start date (next day when the scheduled visit crosses midnight) unless they name one; an earlier clock is refused, not guessed.
    const endDate = w.date;
    if (parseScheduledTimeMs(`${endDate}T${w.time}:00`) <= parseScheduledTimeMs(`${data.startDate}T${data.startAt}:00`)) {
      await sendMessage(chatId, `The end has to be after the start (${fmtTime(data.startAt)}). ${q}`); return;
    }
    const withEnd = { endDate, endAt: w.time };
    if (data.taskList.length === 0) return next({ ...withEnd, tasks: [] }, "lh_note", NOTE_Q);
    const snap = await db.collection("shifts").doc(data.shiftId).get();
    return next(withEnd, "lh_tasks", TASKS_Q(data, (snap.data() ?? {}) as Doc));
  }
  if (step === "lh_tasks") {
    const q = `Which tasks were done? ${TASKS_ASK}`;
    if (await isBackOutRequest(text, q)) return cancelled();
    const norm = text.trim().toUpperCase();
    let keys: string[] | null = null;
    if (norm === "ALL") keys = data.taskList.map((t) => t.key);
    else if (norm === "NONE") keys = [];
    else {
      const nums = (text.match(/\d+/g) ?? []).map(Number);
      if (nums.length) {
        const bad = nums.find((n) => !data.taskList.some((t) => t.number === n));
        if (bad !== undefined) { await sendMessage(chatId, `There's no task ${bad}, the list runs 1 to ${data.taskList.length}. ${q}`); return; }
        keys = data.taskList.filter((t) => nums.includes(t.number)).map((t) => t.key);
      }
    }
    const isQuestion = keys === null ? await isQuestionOrOther(text, q) : false;
    if (keys === null && !isQuestion) {
      // "all of them" / "none of those" / "I did everything" — the meaning, never a keyword scan.
      const v = await parse("A care provider was asked which of the visit's numbered tasks were done, and could answer with numbers, \"all\" or \"none\". Classify: ALL (every task was done), NONE (none were), or OTHER (anything else — numbers are handled elsewhere, so treat a bare list of numbers as OTHER).", text);
      if (v.toUpperCase().startsWith("ALL")) keys = data.taskList.map((t) => t.key);
      else if (v.toUpperCase().startsWith("NONE")) keys = [];
    }
    if (keys === null) {
      if (isQuestion) {
        // The screen is the full task list (with the recipients' notes) they were just sent — re-read from the visit.
        const snap = await db.collection("shifts").doc(data.shiftId).get().catch(() => null);
        const screen = snap?.exists ? TASKS_Q(data, (snap.data() ?? {}) as Doc) : q;
        await sendMessage(chatId, await answerMidFlow(text, q, { facts: `${screen === q ? "" : `The task list on their screen:\n${screen}\n\n`}${VISIT_FACTS(data)}` }));
        return;
      }
      await reaskOnce(chatId, DIDNT_CATCH, q); return;
    }
    return next({ tasks: keys }, "lh_note", NOTE_Q);
  }
  if (step === "lh_note") {
    if (await isBackOutRequest(text, NOTE_Q)) return cancelled();
    const norm = text.trim().toUpperCase();
    let note = "";
    if (norm !== "SKIP" && norm !== "NONE" && norm !== "NO") {
      const kind = await parse("A care provider was asked: \"Any notes about the visit for the family? If not, just say no.\" Classify: NOTE if the message is the note itself, QUESTION if it is a question or something else, NONE if they are declining to add one (\"nothing\", \"nope\", \"I'm good\").", text);
      if (kind.toUpperCase().startsWith("NONE")) { const merged = { ...data, note: "" }; await ref.update({ logHoursFlowStep: "lh_confirm", logHoursFlowData: merged }); await sendMessage(chatId, CONFIRM_Q(merged)); return; }
      if (kind.toUpperCase().startsWith("Q")) { await sendMessage(chatId, await answerMidFlow(text, NOTE_Q, { facts: `${VISIT_FACTS(data)} The note is saved on the visit with the logged hours, in the care provider's own words, and the family can see it.` })); return; }
      note = text.trim();
    }
    const merged = { ...data, note };
    await ref.update({ logHoursFlowStep: "lh_confirm", logHoursFlowData: merged });
    await sendMessage(chatId, CONFIRM_Q(merged));
    return;
  }
  if (step === "lh_confirm") {
    const q = CONFIRM_Q(data);
    const norm = text.trim().toUpperCase();
    let action: "log" | "cancel" | "other";
    // The page's button is "Log Hours"; CONFIRM is what a caregiver who just used the site will type (founder 2026-09-29). Fixed words, matched before any classifier.
    if (norm === "LOG" || norm === "LOG HOURS" || norm === "CONFIRM" || norm === "YES" || norm === "SAVE") action = "log";
    else if (norm === "CANCEL" || norm === "NO") action = "cancel";
    else if (await isBackOutRequest(text, q)) action = "cancel";
    else {
      const v = await parse("RosalyCares showed the care provider the hours, tasks and note for a visit and asked \"Want me to save that?\". Classify: LOG (save — yes, go ahead, save it, log it), CANCEL (don't — no, hold off, never mind), or OTHER (a question / a change).", text);
      action = v.toUpperCase().startsWith("LOG") ? "log" : v.toUpperCase().startsWith("CANCEL") ? "cancel" : "other";
    }
    if (action === "cancel") return cancelled();
    if (action === "other") {
      if (await isQuestionOrOther(text, q)) await sendMessage(chatId, await answerMidFlow(text, q, { facts: VISIT_FACTS(data) }));
      else await reaskOnce(chatId, DIDNT_CATCH, q);
      return;
    }
    const startMs = parseScheduledTimeMs(`${data.startDate}T${data.startAt}:00`);
    const endMs = parseScheduledTimeMs(`${data.endDate}T${data.endAt}:00`);
    const caregiverId = String((session as unknown as Record<string, unknown>).caregiverId ?? "");
    await clear();
    // The modal's write, field for field — the shared server function (also the site's Log Hours, via the queue).
    const r = await logHoursShared({ caregiverId, shiftId: data.shiftId, startedAtMs: startMs, completedAtMs: endMs, tasksCompleted: data.tasks ?? [], completionNotes: data.note });
    if (!r.ok) {
      if (r.reason === "membership" || r.reason === "background") { await textCaregiverGateBlock(phone, chatId, r.reason, (r.caregiver ?? {}) as Record<string, unknown>); return; }
      if (r.reason === "not_found") { await sendMessage(chatId, "That visit is already gone — nothing to log."); return; }
      await sendMessage(chatId, r.message);
      return;
    }
    await sendMessage(chatId, "Saved, those hours are logged. When you're ready, say submit and I'll send them in for payment."); // the page's toast + the Timesheets tab's next step, in Evia's voice
    return;
  }
  await clear();
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10);
}

// ── Keywords (routeCaregiver): PAST · PAST VISITS · VISIT n · LOG n ──────────
export async function handlePastBookingsKeyword(phone: string, chatId: string, caregiverId: string, text: string, session: Record<string, unknown>): Promise<"handled" | "passthrough"> {
  const raw = text.trim(); const upper = raw.toUpperCase();
  if (upper === "PAST" || upper === "PAST BOOKINGS") { await sendCaregiverPastBookings(phone, chatId, caregiverId); return "handled"; }
  if (upper === "PAST VISITS") { await sendCaregiverPastBookings(phone, chatId, caregiverId, { allVisits: true }); return "handled"; }
  const visit = /^VISIT\s+(\d+)$/i.exec(raw);
  if (visit) {
    const r = resolvePastRef(session, { number: Number(visit[1]) });
    if (!r) { await sendMessage(chatId, `I don't see a visit ${visit[1]} on the list I sent. Say past and I'll send your past bookings again.`); return "handled"; }
    await sendPastVisitDetail(chatId, caregiverId, r.shiftId); return "handled";
  }
  // Bare LOG — what the missed-visit reminder announces (scheduled/shiftEndReminder.ts).
  // One missed visit → straight into its Log Hours flow; several → the tab, numbered.
  if (upper === "LOG" || upper === "LOG HOURS") {
    const missed = (await loadPastTab(caregiverId)).flatMap((g) => g.shifts).filter(isMissed);
    if (missed.length === 1) { await startLogHoursFlow(phone, chatId, session as unknown as AgentSession, { caregiverId, shiftId: missed[0].id }); return "handled"; }
    if (missed.length === 0) { await sendMessage(chatId, "You don't have any missed visits to log. Every past visit is already completed or cancelled."); return "handled"; }
    await sendCaregiverPastBookings(phone, chatId, caregiverId, { allVisits: true });
    await sendMessage(chatId, "Which one? Say log and the visit's number.");
    return "handled";
  }
  const log = /^LOG\s+(\d+)$/i.exec(raw);
  if (log) {
    const r = resolvePastRef(session, { number: Number(log[1]) });
    if (!r) { await sendMessage(chatId, `I don't see a visit ${log[1]} on the list I sent. Say past and I'll send your past bookings again.`); return "handled"; }
    await startLogHoursFlow(phone, chatId, session as unknown as AgentSession, { caregiverId, shiftId: r.shiftId }); return "handled";
  }
  return "passthrough";
}
