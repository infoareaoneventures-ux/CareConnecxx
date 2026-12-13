// The caregiver Payments page › Timesheets tab, texted
// (components/caregiver/CaregiverPaymentsPage.tsx + components/payroll/SubmitShiftHoursModal.tsx).
//
// Same two reads as the page (shiftHours for this caregiver; completed shifts),
// the same three chips (Unsubmitted = completed shifts with no shiftHours doc;
// Pending = pending_client_review / correction_proposed / caregiver_counter_proposed /
// payment_failed; History = everything else), the same cards, the same two
// modals as scripted flows:
//   - Submit hours worked: clock in/out are the shift's own stamps (read-only on
//     the page too), only additional charges are asked, then SUBMIT runs the
//     site's own server write (shiftHours.ts submitShiftHoursAs) and texts the
//     page's toast.
//   - Review correction (only a correction_proposed row): ACCEPT, or COUNTER →
//     start, end, charge amounts, note, SEND → the same server write
//     (respondToCorrectionAs) and the page's toast.
// The History chip's Report (date range → shifts / total hours / total earnings)
// is a keyword; the CSV itself is content a text can't carry.
//
// Numbered lists: every texted chip stores lastTimesheetList on the session, and
// SUBMIT n / REVIEW n / DETAILS n / VIEW n resolve to document ids from it — never
// by name or guess. Nothing a person reads carries an id.
import { careZoneOf, instantToWall, wallToInstantMs } from "../utils/careTime";
import { hoursEditedFromRecorded, recordedClockTimes, type RecordedHours } from "../billing/recordedHours";
import * as admin from "firebase-admin";
import { sendMessage, type AgentSession } from "../linq/client";
import { reaskOnce } from "./reask";
import { quickComplete } from "../utils/openaiClient";
import { isBackOutRequest, isQuestionOrOther, answerMidFlow as answerMidFlowShared } from "./stepHandler";
// Every mid-flow question here is a CAREGIVER's (2026-10-11): the shared answerer is briefed with what is on their screen.
const answerMidFlow = (text: string, reAsk: string, opts: { facts?: string } = {}) => answerMidFlowShared(text, reAsk, { audience: "caregiver", ...opts });
import { businessTodayStr, parseScheduledTimeMs, DEFAULT_TZ } from "../utils/scheduledTime";
import { visitDetailText, type PastShift } from "./caregiverPastBookings";
import { getAppUrl } from "../config/appUrl";

const db = admin.firestore();
const FLOW_TTL_MS = 60 * 60 * 1000;
const DIDNT_CATCH = "Sorry, I'm not sure I followed.";
const HISTORY_PAGE = 5;
/** Same threshold as the modal / shiftBillingPolicy: gross over $500 needs the family's explicit approval. */
const EXPLICIT_APPROVAL_THRESHOLD_DOLLARS = 500;
const SCHEDULE_GRACE_MS = 15 * 60 * 1000;

type Doc = Record<string, unknown>;
export interface TimesheetRow extends Doc { id: string; status: string }
export interface SubmittableShift extends Doc { id: string }
export type Chip = "unsubmitted" | "pending" | "history";

export const PENDING_STATUSES = ["pending_client_review", "correction_proposed", "caregiver_counter_proposed", "payment_failed"];
/** The page's STATUS_LABEL map, verbatim. */
export const STATUS_LABEL: Record<string, string> = {
  pending_client_review: "Pending client review",
  correction_proposed: "Correction Received",
  caregiver_counter_proposed: "Counter sent",
  approved: "Approved",
  auto_approved: "Auto-approved",
  disputed_admin_review: "Admin reviewing",
  requires_admin_review: "Under review",
  paid: "Paid",
  payment_failed: "Awaiting Payment",
};
const HISTORY_ACTION_LABEL: Record<string, string> = {
  submitted: "Submitted by care provider",
  hours_edited: "Care provider changed hours",
  proposed_correction: "Client proposed correction",
  counter_proposed: "Care Provider sent counter",
  accepted: "Accepted",
  escalated: "Escalated to admin",
  admin_resolved: "Resolved by admin",
};
export const EMPTY_UNSUBMITTED = "No shifts waiting on you to submit hours.";
export const EMPTY_PENDING = "Nothing pending.";
export const EMPTY_HISTORY = "No completed shifts yet.";
export const EMPTY_REPORT = "No history records match the selected date range.";

// ── formatters (the page's fmtTime / fmtDate / fmtDateTime / fmtDuration, business timezone) ──
export function tsMs(v: unknown): number | null {
  if (!v) return null;
  if (typeof v === "string") { const ms = Date.parse(v); return Number.isNaN(ms) ? null : ms; }
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "object") {
    const o = v as { toMillis?: () => number; toDate?: () => Date; seconds?: number; _seconds?: number };
    if (typeof o.toMillis === "function") return o.toMillis();
    if (typeof o.toDate === "function") return o.toDate().getTime();
    const s = typeof o.seconds === "number" ? o.seconds : typeof o._seconds === "number" ? o._seconds : null;
    return s === null ? null : s * 1000;
  }
  return null;
}
export const clock = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { timeZone: DEFAULT_TZ, hour: "numeric", minute: "2-digit", second: "2-digit", hour12: true });
export const clockShort = (ms: number) => new Date(ms).toLocaleTimeString("en-US", { timeZone: DEFAULT_TZ, hour: "numeric", minute: "2-digit", hour12: true });
export const shortDate = (ms: number) => new Date(ms).toLocaleDateString("en-US", { timeZone: DEFAULT_TZ, month: "short", day: "numeric" });
export const longDate = (ms: number) => new Date(ms).toLocaleDateString("en-US", { timeZone: DEFAULT_TZ, month: "short", day: "numeric", year: "numeric" });
export const dateTime = (ms: number) => `${shortDate(ms)}, ${clock(ms)}`;
export const stampShort = (ms: number) => `${shortDate(ms)}, ${clockShort(ms)}`;
/** The page's fmtDuration: hours → "H:MM:SS". */
export function dur(hours: number): string {
  const total = Math.max(0, Math.round(hours * 3600));
  const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}
export const money = (n: number) => `$${(Math.round(n * 100) / 100).toFixed(2)}`;
const round2 = (n: number) => Math.round(n * 100) / 100;
/** The page's `localDate` (en-CA → YYYY-MM-DD) in the business timezone. */
export const localDay = (ms: number) => new Date(ms).toLocaleDateString("en-CA", { timeZone: DEFAULT_TZ });
/** "2026-09-01" → "Sep 1" (a stored YYYY-MM-DD, no timezone shift). */
export function fmtDay(d: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(d);
  if (!m) return d;
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12)).toLocaleDateString("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
}
const monthLabel = (ms: number) => new Date(ms).toLocaleDateString("en-US", { timeZone: DEFAULT_TZ, month: "long", year: "numeric" });

// ── the page's reads ────────────────────────────────────────────────────────
export interface TimesheetsTab { submittable: SubmittableShift[]; pending: TimesheetRow[]; history: TimesheetRow[]; corrections: TimesheetRow[] }
export async function loadTimesheetsTab(caregiverId: string): Promise<TimesheetsTab> {
  const [hoursSnap, shiftsSnap] = await Promise.all([
    db.collection("shiftHours").where("caregiverId", "==", caregiverId).get(),
    db.collection("shifts").where("caregiverId", "==", caregiverId).where("status", "==", "completed").get(),
  ]);
  const rows: TimesheetRow[] = hoursSnap.docs.map((d) => ({ ...(d.data() as Doc), id: d.id, status: String(d.data().status ?? "") }));
  rows.sort((a, b) => (tsMs(b.submittedAt) ?? 0) - (tsMs(a.submittedAt) ?? 0)); // the page's orderBy submittedAt desc
  const withHours = new Set(rows.map((r) => String(r.appointmentId ?? r.id)));
  const submittable: SubmittableShift[] = shiftsSnap.docs
    .map((d) => ({ ...(d.data() as Doc), id: d.id }))
    .filter((s) => !withHours.has(s.id))
    .sort((a, b) => (shiftStartMs(b) ?? 0) - (shiftStartMs(a) ?? 0));
  const pending = rows.filter((r) => PENDING_STATUSES.includes(r.status));
  const history = rows.filter((r) => !PENDING_STATUSES.includes(r.status));
  return { submittable, pending, history, corrections: pending.filter((r) => r.status === "correction_proposed") };
}

/**
 * Which unsubmitted visit their own words name ("submit dec 3", "the one with the Lees", "yesterday's"), or null.
 * The model only picks among the listed numbers; anything else, or a tie, is null and the list is texted.
 */
export async function pickSubmittableFromText(submittable: SubmittableShift[], text: string): Promise<string | null> {
  if (submittable.length < 2 || !text.trim()) return null;
  const lines = submittable.map((s, i) => `${i + 1}. ${String(s.date ?? "")} ${String(s.startTime ?? "")}–${String(s.endTime ?? "")} with ${String(s.clientName ?? "the family")}`);
  const raw = await parse(
    `Today is ${businessTodayStr()} (Pacific). A care provider wants to submit hours for one of these completed visits (dates are YYYY-MM-DD):\n${lines.join("\n")}\n` +
    "Reply ONLY the number of the visit their message clearly names (by date, day or family), or NONE if it names none or could be more than one.",
    text,
  );
  const n = /^\s*(\d+)\s*$/.exec(raw)?.[1];
  const pick = n ? submittable[Number(n) - 1] : undefined;
  return pick ? pick.id : null;
}

/** The modal's actual / scheduled times for an Unsubmitted shift. */
export function shiftTimes(s: Doc): { startMs: number | null; endMs: number | null; scheduledStartMs: number; scheduledEndMs: number; actual: boolean } {
  const date = String(s.date ?? "");
  const startTime = String(s.startTime ?? "00:00");
  const endTime = typeof s.endTime === "string" && s.endTime ? s.endTime : null;
  // The visit's own care-location zone (2026-11-09), not always Pacific.
  const tz = careZoneOf(s as Record<string, unknown>);
  const scheduledStartMs = wallToInstantMs(date, startTime, tz);
  let scheduledEndMs = endTime ? wallToInstantMs(date, endTime, tz) : scheduledStartMs + 3_600_000;
  if (Number.isFinite(scheduledEndMs) && Number.isFinite(scheduledStartMs) && scheduledEndMs <= scheduledStartMs) scheduledEndMs += 24 * 3_600_000;
  const a = tsMs(s.startedAt), b = tsMs(s.completedAt);
  const actual = a !== null && b !== null;
  return { startMs: a ?? (Number.isFinite(scheduledStartMs) ? scheduledStartMs : null), endMs: b ?? (Number.isFinite(scheduledEndMs) ? scheduledEndMs : null), scheduledStartMs, scheduledEndMs, actual };
}
function shiftStartMs(s: Doc): number | null { return shiftTimes(s).startMs; }

function rowStart(r: Doc): number | null { return tsMs(r.finalStartTime ?? r.submittedStartTime); }
function rowEnd(r: Doc): number | null { return tsMs(r.finalEndTime ?? r.submittedEndTime); }
function rowHours(r: Doc): number {
  const s = rowStart(r), e = rowEnd(r);
  if (s !== null && e !== null && e > s) return (e - s) / 3_600_000;
  return Number(r.finalTotalHours ?? r.submittedTotalHours ?? 0) || 0;
}
function rowGross(r: Doc): number {
  if (typeof r.grossPay === "number") return r.grossPay;
  if (typeof r.basePay === "number") return r.basePay;
  return round2(rowHours(r) * (Number(r.payRate) || 0));
}
function items(v: unknown): Array<{ type?: string; label?: string; note?: string; amount?: number }> { return Array.isArray(v) ? (v as Array<Doc>) : []; }
const itemLabel = (li: { type?: string; label?: string }) => (li.type === "custom" ? (li.label || "Custom") : (li.label || li.type || "Custom"));
/** The page's "Corrected" badge rule. */
export function isCorrected(r: Doc): boolean {
  const by = String(r.resolvedBy ?? "");
  if (["caregiver", "admin", "system_auto_accept"].includes(by)) return true;
  const hist = items(r.correctionHistory) as Array<{ action?: string }>;
  return by === "client" && hist.some((h) => h.action === "correction_proposed" || h.action === "proposed_correction" || h.action === "counter_proposed");
}

// ── rows + chip texts ───────────────────────────────────────────────────────
export interface ListItem { number: number; kind: "shift" | "timesheet"; id: string; status?: string }
export interface LastTimesheetList { at: string; chip: Chip; items: ListItem[]; offset?: number; total?: number }

function groupByClient<T extends Doc>(rows: T[]): Array<{ name: string; rows: T[] }> {
  const map = new Map<string, { name: string; rows: T[] }>();
  for (const r of rows) {
    const key = String(r.clientId || r.clientName || "unknown");
    const g = map.get(key) ?? { name: String(r.clientName || "Client"), rows: [] };
    g.rows.push(r); map.set(key, g);
  }
  return [...map.values()];
}

export function unsubmittedRowLine(n: number, s: Doc): string {
  const t = shiftTimes(s);
  const hours = t.startMs !== null && t.endMs !== null && t.endMs > t.startMs ? (t.endMs - t.startMs) / 3_600_000 : 0;
  const rate = Number(s.rate) || 0;
  const bits = [
    t.startMs !== null ? shortDate(t.startMs) : fmtDay(String(s.date ?? "")),
    `${t.actual ? "In" : "Sched in"} ${t.startMs !== null ? clock(t.startMs) : "—"}`,
    `${t.actual ? "Out" : "Sched out"} ${t.endMs !== null ? clock(t.endMs) : "—"}`,
    hours > 0 ? dur(hours) : "—",
    hours > 0 && rate > 0 ? `Est. pay ${money(hours * rate)}` : "Est. pay —",
    "Card",
    s.loggedManually === true ? "Logged" : "",
    "Not submitted",
  ].filter(Boolean);
  return `${n}. ${bits.join(" · ")}`;
}
export function unsubmittedText(shifts: SubmittableShift[]): { text: string; items: ListItem[] } {
  if (shifts.length === 0) return { text: EMPTY_UNSUBMITTED, items: [] };
  const items: ListItem[] = []; let n = 0;
  const blocks = groupByClient(shifts).map((g) => [
    `${g.name} · ${g.rows.length} shift${g.rows.length === 1 ? "" : "s"}`,
    ...g.rows.map((s) => { n++; items.push({ number: n, kind: "shift", id: s.id }); return unsubmittedRowLine(n, s); }),
  ].join("\n"));
  return { text: [`Timesheets · Unsubmitted (${shifts.length})`, "", blocks.join("\n\n"), "", "Want to submit one? Say submit and its number. Say view and the number to see the visit, or pending or history for the other tabs."].join("\n"), items };
}

export function timesheetRowLine(n: number, r: TimesheetRow): string {
  const s = rowStart(r), e = rowEnd(r);
  const label = STATUS_LABEL[r.status] ?? r.status;
  const bits = [
    s !== null ? shortDate(s) : "—",
    s !== null && e !== null ? `${clock(s)} – ${clock(e)}` : "",
    dur(rowHours(r)),
    money(rowGross(r)),
    r.loggedManually === true ? "Logged" : "",
    isCorrected(r) && !PENDING_STATUSES.includes(r.status) ? "Corrected" : "",
    r.status === "correction_proposed" ? `${label} (say review ${n} to answer it)` : label,
  ].filter(Boolean);
  return `${n}. ${bits.join(" · ")}`;
}
export function pendingText(rows: TimesheetRow[]): { text: string; items: ListItem[] } {
  if (rows.length === 0) return { text: EMPTY_PENDING, items: [] };
  const items: ListItem[] = []; let n = 0;
  const blocks = groupByClient(rows).map((g) => [
    `${g.name} · ${g.rows.length} shift${g.rows.length === 1 ? "" : "s"}`,
    ...g.rows.map((r) => { n++; items.push({ number: n, kind: "timesheet", id: r.id, status: r.status }); return timesheetRowLine(n, r); }),
  ].join("\n"));
  const corrections = rows.filter((r) => r.status === "correction_proposed").length;
  const footer = [corrections > 0 ? `${corrections} correction${corrections === 1 ? " needs" : "s need"} your answer, say review and its number.` : "", "Say details and a number for the full card, or view and the number for the visit."].filter(Boolean).join(" ");
  return { text: [`Timesheets · Pending (${rows.length})`, "", blocks.join("\n\n"), "", footer].join("\n"), items };
}
export function historyText(rows: TimesheetRow[], from = 0): { text: string; items: ListItem[]; shown: number; remaining: number } {
  if (rows.length === 0) return { text: EMPTY_HISTORY, items: [], shown: 0, remaining: 0 };
  const sorted = [...rows].sort((a, b) => (rowStart(b) ?? tsMs(b.submittedAt) ?? 0) - (rowStart(a) ?? tsMs(a.submittedAt) ?? 0));
  const page = sorted.slice(from, from + HISTORY_PAGE);
  const items: ListItem[] = []; let n = from;
  // The page's month groups (label + "n shifts · $total") — totals cover the whole month, rows are the ones on this text.
  const months = new Map<string, { label: string; all: TimesheetRow[]; here: TimesheetRow[] }>();
  for (const r of sorted) {
    const ms = rowStart(r) ?? tsMs(r.submittedAt) ?? 0;
    const key = localDay(ms).slice(0, 7);
    const m = months.get(key) ?? { label: monthLabel(ms), all: [], here: [] };
    m.all.push(r); if (page.includes(r)) m.here.push(r); months.set(key, m);
  }
  const blocks: string[] = [];
  for (const m of months.values()) {
    if (m.here.length === 0) continue;
    const lines = [`${m.label} · ${m.all.length} shift${m.all.length === 1 ? "" : "s"} · ${money(m.all.reduce((s, r) => s + rowGross(r), 0))}`];
    // Within the month the page groups by client (avatar, name, "n shifts").
    for (const g of groupByClient(m.here)) {
      lines.push(`${g.name} · ${g.rows.length} shift${g.rows.length === 1 ? "" : "s"}`);
      for (const r of g.rows) { n++; items.push({ number: n, kind: "timesheet", id: r.id, status: r.status }); lines.push(timesheetRowLine(n, r)); }
    }
    blocks.push(lines.join("\n"));
  }
  const remaining = Math.max(0, sorted.length - (from + page.length));
  const footer = [remaining > 0 ? `There are ${remaining} older, just say more.` : "", "Say details and a number for the full card, view and the number for the visit, or report for totals (you can give a range, like report Sep 1 to Sep 30)."].filter(Boolean).join(" ");
  return { text: [from === 0 ? `Timesheets · History (${rows.length})` : "Here are the next ones:", "", blocks.join("\n\n"), "", footer].join("\n"), items, shown: page.length, remaining };
}

/** The History chip's Report panel: the page's date filter + Shifts / Total hours / Total earnings. */
export function reportText(history: TimesheetRow[], range: { from?: string; to?: string } = {}): string {
  const rows = history.filter((r) => {
    if (!range.from && !range.to) return true;
    const raw = rowStart(r) ?? tsMs(r.submittedAt);
    if (raw === null) return false;
    const d = localDay(raw);
    if (range.from && d < range.from) return false;
    if (range.to && d > range.to) return false;
    return true;
  });
  const title = range.from || range.to ? `Report · ${range.from ? fmtDay(range.from) : "start"} – ${range.to ? fmtDay(range.to) : "today"}` : "Report · All history";
  if (rows.length === 0) return [title, "", EMPTY_REPORT].join("\n");
  const hours = rows.reduce((s, r) => s + rowHours(r), 0);
  const pay = rows.reduce((s, r) => s + rowGross(r), 0);
  return [title, `Shifts ${rows.length}`, `Total hours ${dur(hours)}`, `Total earnings ${money(pay)}`, "", `The CSV export is on your Payments page: ${getAppUrl()}/care-provider/payments?tab=timesheets`].join("\n");
}

/** The expanded card (Pending or History row), the History timeline included. */
export function timesheetDetailText(r: TimesheetRow, n?: number): string {
  const s = rowStart(r), e = rowEnd(r);
  const rate = Number(r.payRate) || 0;
  const hours = rowHours(r);
  const lis = items(r.lineItems);
  const base = typeof r.basePay === "number" ? r.basePay : round2(hours * rate);
  const gross = rowGross(r);
  const head = [String(r.clientName || "Client"), s !== null ? shortDate(s) : "", STATUS_LABEL[r.status] ?? r.status, isCorrected(r) && !PENDING_STATUSES.includes(r.status) ? "Corrected" : ""].filter(Boolean).join(" · ");
  const lines = [head];
  if (rate > 0) lines.push(`Rate $${rate}/hr`);
  if (s !== null && e !== null) lines.push(`${r.loggedManually === true ? "Reported in / out" : "Clock in / out"} ${dateTime(s)} – ${dateTime(e)}`);
  lines.push(`Total hours ${dur(hours)}`);
  if (lis.length > 0) {
    lines.push(`Base pay ${money(base)}`);
    for (const li of lis) lines.push(`${itemLabel(li)}${li.note ? ` · ${li.note}` : ""} +${money(Number(li.amount) || 0)}`);
    lines.push(`Total ${money(gross)}`);
  } else lines.push(`Gross pay ${money(gross)}`);
  if (r.status === "pending_client_review" || r.status === "payment_failed") {
    const auto = tsMs(r.autoApproveAt);
    lines.push(`Auto-approves ${auto !== null ? stampShort(auto) : r.status === "pending_client_review" ? "No — needs the family's approval" : "—"}`);
  }
  if (!PENDING_STATUSES.includes(r.status)) { const sub = tsMs(r.submittedAt); if (sub !== null) lines.push(`Submitted ${longDate(sub)}`); }
  // Plain words (never Stripe's own error text): the payment hasn't gone through, the family is told, and it retries.
  if (r.status === "payment_failed") lines.push("⚠ This payment didn't go through yet, so you haven't been paid for this visit. The family has been told and it retries automatically — nothing for you to do.");
  const hist = items(r.correctionHistory) as Array<{ action?: string; at?: string; startTime?: string; endTime?: string; hours?: number; basePay?: number; grossPay?: number; note?: string; lineItems?: unknown }>;
  // The page: a counter / correction row shows the timeline whenever it has entries; every other row only once
  // something beyond the submission happened — and then it lists ALL entries, the submission included.
  const showTimeline = hist.length > 0 && ((r.status === "caregiver_counter_proposed" || r.status === "correction_proposed") || hist.some((h) => h.action !== "submitted" && h.action !== "accepted"));
  if (showTimeline) {
    lines.push("", "History");
    for (const h of hist) {
      const at = tsMs(h.at);
      const bits = [`${HISTORY_ACTION_LABEL[String(h.action)] ?? String(h.action)}${at !== null ? ` — ${stampShort(at)}` : ""}`];
      const hs = tsMs(h.startTime), he = tsMs(h.endTime);
      if (hs !== null && he !== null && typeof h.hours === "number") {
        const hBase = typeof h.basePay === "number" ? h.basePay : h.action === "submitted" ? base : round2(h.hours * rate);
        const hItems = items(h.action === "submitted" ? (h.lineItems ?? r.lineItems) : h.lineItems);
        const hGross = typeof h.grossPay === "number" ? h.grossPay : h.action === "submitted" ? gross : round2(hBase + hItems.reduce((t, li) => t + (Number(li.amount) || 0), 0));
        bits.push(`${clockShort(hs)} – ${clockShort(he)} · ${dur(h.hours)}`, `$${rate}/hr · Base pay ${money(hBase)}`, ...hItems.map((li) => `${itemLabel(li)} +${money(Number(li.amount) || 0)}`), `Total ${money(hGross)}`);
      }
      if (h.note) bits.push(`"${h.note}"`);
      lines.push(`• ${bits.join(" · ")}`);
    }
  }
  lines.push("", r.status === "correction_proposed" ? `Want to answer this correction? Say review${n ? ` ${n}` : ""} and we'll go through it.` : `Say view${n ? ` ${n}` : ""} if you want to see the visit.`);
  return lines.join("\n");
}

/** The expanded Unsubmitted card: rate, the scheduled window, the clock stamps, who was cared for, the two buttons as reply words. */
export function unsubmittedDetailText(s: SubmittableShift, n?: number): string {
  const t = shiftTimes(s);
  const rate = Number(s.rate) || 0;
  const lines = [`${String(s.clientName || "Client")} · ${t.startMs !== null ? shortDate(t.startMs) : fmtDay(String(s.date ?? ""))} · Not submitted${s.loggedManually === true ? " · Logged" : ""}`];
  if (rate > 0) lines.push(`Rate $${rate}/hr`);
  if (Number.isFinite(t.scheduledStartMs) && Number.isFinite(t.scheduledEndMs)) lines.push(`Scheduled ${shortDate(t.scheduledStartMs)} · ${clock(t.scheduledStartMs)}–${clock(t.scheduledEndMs)}`);
  if (t.actual && t.startMs !== null && t.endMs !== null) {
    const logged = s.loggedManually === true;
    lines.push(`${logged ? "Reported in" : "Clock in"} ${dateTime(t.startMs)}`, `${logged ? "Reported out" : "Clock out"} ${dateTime(t.endMs)}`, `Duration ${dur((t.endMs - t.startMs) / 3_600_000)}`);
    if (rate > 0) lines.push(`Est. pay ${money(((t.endMs - t.startMs) / 3_600_000) * rate)}`);
  }
  const recipients = (Array.isArray(s.careRecipients) ? s.careRecipients : []) as Array<{ name?: string } | string>;
  const names = recipients.map((r) => (typeof r === "string" ? r : r.name)).filter((x): x is string => !!x);
  if (names.length > 0) lines.push(`${names.length === 1 ? "Recipient" : "Recipients"} ${names.join(", ")}`);
  lines.push("", `Want to submit these hours? Say submit${n ? ` ${n}` : ""}. Or say view${n ? ` ${n}` : ""} to see the visit.`);
  return lines.join("\n");
}

// ── send + resolve ──────────────────────────────────────────────────────────
export async function sendCaregiverTimesheets(phone: string, chatId: string, caregiverId: string, chip: Chip, opts: { more?: boolean } = {}) {
  const tab = await loadTimesheetsTab(caregiverId);
  let from = 0;
  if (chip === "history" && opts.more) {
    const s = await db.collection("agent_sessions").doc(phone).get().catch(() => null);
    const prev = s?.data()?.lastTimesheetList as LastTimesheetList | undefined;
    if (prev?.chip === "history") from = Number(prev.offset ?? 0);
  }
  const r = chip === "unsubmitted" ? { ...unsubmittedText(tab.submittable), shown: tab.submittable.length, remaining: 0 }
    : chip === "pending" ? { ...pendingText(tab.pending), shown: tab.pending.length, remaining: 0 }
    : historyText(tab.history, from);
  await sendMessage(chatId, r.text);
  const list: LastTimesheetList = { at: new Date().toISOString(), chip, items: r.items, offset: from + r.shown, total: chip === "unsubmitted" ? tab.submittable.length : chip === "pending" ? tab.pending.length : tab.history.length };
  await db.collection("agent_sessions").doc(phone).set({ lastTimesheetList: list }, { merge: true }).catch(() => {});
  // Named counts, not the page's combined nav badge: a bare "badge: 2" (1 unsubmitted + 1 correction) reads as "2 unsubmitted".
  return { sent: true, chip, count: r.shown, remaining: r.remaining, items: r.items, unsubmittedCount: tab.submittable.length, correctionsWaiting: tab.corrections.length };
}

/** SUBMIT n / REVIEW n / DETAILS n / VIEW n → the document the last texted list named. */
export function resolveTimesheetRef(session: Record<string, unknown>, ref: { number?: unknown; id?: unknown }): ListItem | null {
  if (typeof ref.id === "string" && ref.id) return { number: 0, kind: "timesheet", id: ref.id };
  const list = session.lastTimesheetList as LastTimesheetList | undefined;
  const n = Number(ref.number);
  const it = list?.items.find((x) => x.number === n);
  return it ?? null;
}

export async function sendTimesheetDetail(chatId: string, caregiverId: string, ref: ListItem): Promise<boolean> {
  if (ref.kind === "shift") {
    const snap = await db.collection("shifts").doc(ref.id).get();
    if (!snap.exists || snap.data()?.caregiverId !== caregiverId) { await sendMessage(chatId, "That visit isn't on your Timesheets tab."); return false; }
    await sendMessage(chatId, unsubmittedDetailText({ ...(snap.data() as Doc), id: snap.id }, ref.number || undefined));
    return true;
  }
  const snap = await db.collection("shiftHours").doc(ref.id).get();
  if (!snap.exists || snap.data()?.caregiverId !== caregiverId) { await sendMessage(chatId, "That timesheet isn't on your Timesheets tab."); return false; }
  await sendMessage(chatId, timesheetDetailText({ ...(snap.data() as Doc), id: snap.id, status: String(snap.data()?.status ?? "") }, ref.number || undefined));
  return true;
}
/** VIEW n → the "View shift" modal (the visit's tasks and notes). */
export async function sendTimesheetVisit(chatId: string, caregiverId: string, ref: ListItem): Promise<boolean> {
  let shiftId = ref.id;
  if (ref.kind === "timesheet") {
    const snap = await db.collection("shiftHours").doc(ref.id).get();
    if (!snap.exists || snap.data()?.caregiverId !== caregiverId) { await sendMessage(chatId, "That timesheet isn't on your Timesheets tab."); return false; }
    shiftId = String(snap.data()?.shiftId ?? snap.data()?.appointmentId ?? ref.id);
  }
  const snap = await db.collection("shifts").doc(shiftId).get();
  if (!snap.exists || snap.data()?.caregiverId !== caregiverId) { await sendMessage(chatId, "I couldn't find that visit."); return false; }
  await sendMessage(chatId, visitDetailText({ ...(snap.data() as Doc), id: snap.id, date: String(snap.data()?.date ?? ""), status: String(snap.data()?.status ?? "") } as PastShift));
  return true;
}

// ── Submit hours worked — the modal as a scripted flow ──────────────────────
type TimeSide = "start" | "end";
export interface SubmitHoursFlowData {
  shiftId: string; clientName: string; date: string;
  startIso: string; endIso: string; totalHours: number; rate: number;
  scheduledStartMs: number | null; scheduledEndMs: number | null;
  /** the system's own clock-in / clock-out, when there is one: hours changed from it never auto-approve */
  recorded?: RecordedHours | null;
  /** the visit's care-location zone — the real finish time she texts is read in it */
  tz?: string;
  /** where the "which time is wrong" question came from, so the flow returns there */
  afterFix?: "sh_items" | "sh_confirm";
  /** the time they said is wrong without giving it ("can you update the clock out time"), so a bare "1:10" answers that one */
  fixWhich?: TimeSide;
  /** a stated time that can't stand until its other half is known (a start after the recorded clock-out) */
  stated?: Partial<Record<TimeSide, string>>;
  /** a bare time they gave without saying which one it is, held while we ask */
  bareTime?: string;
  items: Array<{ type: "custom"; label: string; amount: number; note?: string }>;
}
// How every figure on the Timesheets page is worked out — briefed with any mid-flow question (live 2026-10-11:
// "Is the base correct" was answered with guesses about mattresses).
const MONEY_FACTS = "Base pay = the time between the start and end shown × the hourly rate (the page calls it Base pay). Additional charges (mileage, supplies, overtime, a custom item) are flat amounts the care provider entered and are added on top. The total = base pay + additional charges. The family's card is billed that total plus RosalyCares' service fee; the care provider receives the total.";
const modalHeader = (d: SubmitHoursFlowData) => `Submit hours worked — ${d.clientName} · ${shortDate(Date.parse(d.startIso))}`;
const basePayLine = (d: SubmitHoursFlowData) => `Base pay (${dur(d.totalHours)} @ $${d.rate}/hr) ${money(d.totalHours * d.rate)}`;
const ITEMS_Q = (d: SubmitHoursFlowData) => [
  modalHeader(d),
  `Clock in ${clock(Date.parse(d.startIso))}, ${shortDate(Date.parse(d.startIso))}`,
  `Clock out ${clock(Date.parse(d.endIso))}, ${shortDate(Date.parse(d.endIso))}`,
  `Duration ${dur(d.totalHours)}`,
  d.rate > 0 ? basePayLine(d) : null,
  "",
  "Any additional charges, like overtime, mileage or supplies? Tell me one with the amount, for example mileage 12.50, and add a note after a dash if you like. If none, just say no.",
].filter((l) => l !== null).join("\n");
const ANOTHER_Q = (li: { label: string; amount: number }) => `Added ${li.label} · ${money(li.amount)}. Anything else to add? If not, just say no.`;
/** The modal's payment note — its exact two sentences, its exact reason. */
export function approvalNote(d: SubmitHoursFlowData): string {
  const hasItems = d.items.some((li) => li.amount > 0);
  const s = Date.parse(d.startIso), e = Date.parse(d.endIso);
  const outside = d.scheduledStartMs !== null && d.scheduledEndMs !== null && Number.isFinite(s) && Number.isFinite(e)
    && (s < d.scheduledStartMs - SCHEDULE_GRACE_MS || e > d.scheduledEndMs + SCHEDULE_GRACE_MS);
  const total = d.totalHours * d.rate + d.items.reduce((t, li) => t + li.amount, 0);
  const over = total > EXPLICIT_APPROVAL_THRESHOLD_DOLLARS;
  const edited = hoursEditedFromRecorded(d.recorded ?? null, d.startIso, d.endIso);
  if (edited || hasItems || outside || over) {
    const reason = edited ? "hours changed from what was recorded at the visit" : hasItems ? "submissions with extra charges" : outside ? "hours that don't match the scheduled time" : `totals over $${EXPLICIT_APPROVAL_THRESHOLD_DOLLARS}`;
    return `Payment method: Card. The client needs to review and approve this manually — there's no automatic approval for ${reason}.`;
  }
  return "Payment method: Card. Client has 24 hours to approve or propose a correction. After that, hours auto-approve and Stripe processes payment.";
}
const SUBMIT_CONFIRM_Q = (d: SubmitHoursFlowData) => {
  const base = d.totalHours * d.rate;
  const itemsTotal = d.items.reduce((t, li) => t + li.amount, 0);
  return [
    modalHeader(d),
    d.rate > 0 ? basePayLine(d) : `Duration ${dur(d.totalHours)}`,
    ...d.items.map((li) => `${li.label}${li.note ? ` · ${li.note}` : ""} ${money(li.amount)}`),
    d.items.length > 0 ? `Total ${money(base + itemsTotal)}` : null,
    "",
    approvalNote(d),
    "",
    "Want me to submit this?",
  ].filter((l) => l !== null).join("\n");
};
/** The Submit hours modal's facts at any of its steps: the summary so far, the modal's payment note, the money rules. */
const SUBMIT_FACTS = (d: SubmitHoursFlowData) =>
  `The Submit hours modal so far:\n${SUBMIT_CONFIRM_Q(d)}\n\nNothing is submitted until the care provider says yes to that summary; saying no / cancel leaves the visit under Unsubmitted. ${MONEY_FACTS}`;

async function parse(prompt: string, text: string, maxTokens = 80): Promise<string> {
  return quickComplete(prompt + "\nReply with ONLY the requested value — no explanation.", text, { maxTokens }).catch(() => "__parse_error__");
}
/** One additional charge from free text → {label, amount, note} | NONE | DONE | INVALID (missing amount / label). */
export async function parseCharge(text: string): Promise<{ kind: "none" } | { kind: "item"; label: string; amount: number; note?: string } | { kind: "no_amount" } | { kind: "no_label" } | null> {
  const norm = text.trim().toUpperCase();
  if (norm === "NONE" || norm === "NO" || norm === "DONE" || norm === "SKIP") return { kind: "none" };
  const raw = await parse(`The care provider is naming ONE additional charge for a completed visit (overtime, mileage, supplies, a bonus, or anything custom) with a dollar amount and an optional note. Reply JSON {"label": string, "amount": number, "note": string|null}. Use null for a missing label or a missing/zero amount. If they are saying there are no charges, reply NONE. If the message is not about charges at all, reply OTHER.`, text);
  if (raw.trim().toUpperCase().startsWith("NONE")) return { kind: "none" };
  try {
    const j = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as { label?: unknown; amount?: unknown; note?: unknown };
    const amount = round2(Number(j.amount));
    const label = typeof j.label === "string" ? j.label.trim() : "";
    if (!(amount > 0)) return { kind: "no_amount" };
    if (!label) return { kind: "no_label" };
    return { kind: "item", label: label.slice(0, 100), amount, note: typeof j.note === "string" && j.note.trim() ? j.note.trim().slice(0, 500) : undefined };
  } catch { return null; }
}

/** A recorded clock-out that cannot be the real one: over 24 h after clock-in, or more than 4 h past the visit's scheduled end. */
export function isImplausibleEnd(startMs: number | null, endMs: number | null, scheduledEndMs: number | null): boolean {
  if (startMs === null || endMs === null) return false;
  if (endMs - startMs > 24 * 3_600_000) return true;
  return scheduledEndMs !== null && endMs - scheduledEndMs > 4 * 3_600_000;
}
const ENDTIME_Q = (d: SubmitHoursFlowData) =>
  `Your clock-out was recorded as ${clock(Date.parse(d.endIso))}, ${shortDate(Date.parse(d.endIso))}, which is much later than this visit was meant to run` +
  `${d.scheduledEndMs ? ` (it was scheduled to end ${clock(d.scheduledEndMs)})` : ""}. What time did you actually finish on ${shortDate(Date.parse(d.startIso))}? For example 8:30 AM. (Say cancel to leave it under Unsubmitted.)`;
/** "I left around 8:30" → "08:30" (24 h) or null when no clock time is in the text. */
async function parseFinishTime(text: string): Promise<string | null> {
  const raw = await parse('The care provider is telling RosalyCares what time they actually finished a visit. Reply with ONLY the time as 24-hour HH:MM (for example 08:30 or 17:45). If there is no clock time in the message, reply NONE.', text);
  const m = raw.trim().match(/^([01]?\d|2[0-3]):([0-5]\d)$/);
  return m ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
}

/** What a message says about the visit's clock times. Times are 24-hour HH:MM in the visit's zone. */
export interface TimeFix {
  start: string | null; end: string | null;
  /** a clock time given without saying whether it is the start or the finish */
  bare: string | null;
  /** which time they are talking about, when they said so */
  which: TimeSide | null;
}
/**
 * The real clock-in / clock-out in a care provider's message ("I finished 10:15am", "clock out 1:08pm"), or that a
 * recorded time needs changing without giving it. Null = the message is about something else.
 * Live 2026-11-23 (founders): "Submit but I finished 10;15am" was read as a charge and the recorded clock-out went through.
 * Live 2026-12-12 (founders): the check asked whether the message says the recorded time is WRONG, so a plainly stated
 * time ("Started 1:02pm and finished 1:10pm") came back "not a correction" and was dropped — every time on the backup
 * model. It now asks only what they said; any time they state for the visit counts.
 */
export async function parseTimeFix(text: string, d: SubmitHoursFlowData, asked?: string): Promise<TimeFix | null> {
  const raw = await parse(
    `A care provider is submitting hours for a home-care visit that already happened. The system recorded a start (clock-in) of ${clockShort(Date.parse(d.startIso))} and a finish (clock-out) of ${clockShort(Date.parse(d.endIso))}. ` +
    (asked ? `RosalyCares just asked: "${asked}" ` : "") +
    'Read the care provider\'s message and reply ONLY JSON {"start": string|null, "end": string|null, "bare": string|null, "which": "start"|"end"|null, "change": true|false}.\n' +
    '"start" = the clock time they give for starting, arriving or clocking in. "end" = the clock time they give for finishing, ending, leaving or clocking out. "bare" = a clock time they give without saying which of the two it is. ' +
    'Any clock time they give for the visit counts, whether or not they say the recorded one is wrong: "started 9am and finished 11am" gives both, "clock out 11:05" gives end, "11:05" alone gives bare.\n' +
    'Write a time as "H:MM AM" or "H:MM PM" when they said AM or PM (or noon, midnight, "in the afternoon"), and as plain "H:MM" when they did not. Typos like "10;15am" count. ' +
    'Dollar amounts, miles, the number of a visit in a list ("visit 2") and lengths of time ("2 hours") are not clock times.\n' +
    '"which" = the one they are talking about, if they name only one, even with no time ("update the clock out time" is end). ' +
    '"change" = true when they say a recorded time or the hours are wrong or ask to change them, even with no time. A charge, a plain yes or no, or a question that asks for no change is false. Never invent a time.',
    text, 150,
  );
  try {
    const j = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as Record<string, unknown>;
    const start = statedTime(j.start, d, "start"), end = statedTime(j.end, d, "end");
    const which = j.which === "start" || j.which === "end" ? j.which : null;
    const bare = start || end ? null : statedTime(j.bare, d, which ?? d.fixWhich ?? "end");
    if (!start && !end && !bare && j.change !== true && !(d.bareTime && which)) return null;
    return { start, end, bare, which };
  } catch { return null; }
}
/** "1:08 PM" / "13:08" → 24-hour HH:MM. With no AM / PM, the reading nearest the recorded time (1:08 on a 1:07 PM clock-out is 13:08). */
function statedTime(v: unknown, d: SubmitHoursFlowData, side: TimeSide): string | null {
  const m = typeof v === "string" ? /^(\d{1,2})(?::([0-5]\d))?\s*(?:([AP])\.?M\.?)?$/i.exec(v.trim()) : null;
  if (!m || Number(m[1]) > 23) return null;
  const h = Number(m[1]), min = m[2] ?? "00", half = m[3]?.toUpperCase(); // "1 PM" has no minutes
  const out = (hour: number) => `${String(hour).padStart(2, "0")}:${min}`;
  if (half && h <= 12) return out((h % 12) + (half === "P" ? 12 : 0));
  if (h > 12 || h === 0) return out(h);
  const { time } = instantToWall(Date.parse(side === "start" ? d.startIso : d.endIso), d.tz || DEFAULT_TZ);
  const anchor = Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
  const gap = (hour: number) => { const diff = Math.abs(hour * 60 + Number(min) - anchor); return Math.min(diff, 1440 - diff); };
  const am = h % 12, pm = am + 12;
  return out(gap(am) <= gap(pm) ? am : pm);
}
/** The stated times applied to the flow's clock-in / clock-out (read on the visit's own day, in its zone), or null when they cannot work. */
export function applyTimeFix(d: SubmitHoursFlowData, fix: { start?: string | null; end?: string | null }): SubmitHoursFlowData | null {
  const tz = d.tz || DEFAULT_TZ;
  const dayOf = (iso: string) => new Date(Date.parse(iso)).toLocaleDateString("en-CA", { timeZone: tz });
  let startMs = Date.parse(d.startIso), endMs = Date.parse(d.endIso);
  if (fix.start) startMs = wallToInstantMs(dayOf(d.startIso), fix.start, tz);
  if (fix.end) {
    endMs = wallToInstantMs(dayOf(d.startIso), fix.end, tz);
    if (Number.isFinite(endMs) && endMs <= startMs) {
      endMs += 24 * 3_600_000; // finished after midnight
      // …unless that makes a visit nobody worked: "finished at 1pm" on a 1:04 PM clock-in is not a 24-hour visit.
      if (endMs - startMs > 12 * 3_600_000 && isImplausibleEnd(startMs, endMs, d.scheduledEndMs)) return null;
    }
  }
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs || endMs - startMs > 24 * 3_600_000) return null;
  return { ...d, startIso: new Date(startMs).toISOString(), endIso: new Date(endMs).toISOString(), totalHours: (endMs - startMs) / 3_600_000 };
}
const FIXTIME_Q = (which?: TimeSide | null) =>
  `${which === "start" ? "What time did you actually start? For example 10:15 AM." : which === "end" ? "What time did you actually finish? For example 10:15 AM." : "What time did you actually start and finish? For example finished 10:15 AM."} (Say cancel to leave it under Unsubmitted.)`;
/** "13:08" → "1:08 PM" */
const hhmmLabel = (t: string) => `${Number(t.slice(0, 2)) % 12 || 12}:${t.slice(3)} ${Number(t.slice(0, 2)) < 12 ? "AM" : "PM"}`;
const WHICH_Q = (t: string) => `Is ${hhmmLabel(t)} when you started or when you finished?`;
/** The question the sh_fixtime step is waiting on. */
const fixQuestion = (d: SubmitHoursFlowData) => (d.bareTime ? WHICH_Q(d.bareTime) : FIXTIME_Q(d.fixWhich));
/**
 * What to do with a message about the times, at any step: the corrected hours, or the one thing still to ask.
 * Nothing they said is dropped — a time that can't stand alone is kept while its other half is asked for.
 */
export function takeTimeFix(d: SubmitHoursFlowData, fix: TimeFix, nowMs = Date.now()): { fixed: SubmitHoursFlowData } | { ask: string; data: SubmitHoursFlowData } {
  const clean: SubmitHoursFlowData = { ...d };
  delete clean.stated; delete clean.bareTime; delete clean.fixWhich;
  const ask = (patch: Partial<SubmitHoursFlowData>, lead = "") => { const data = { ...clean, ...patch }; return { ask: `${lead}${fixQuestion(data)}`, data }; };
  const stated: Partial<Record<TimeSide, string>> = { ...d.stated, ...(fix.start ? { start: fix.start } : {}), ...(fix.end ? { end: fix.end } : {}) };
  if (!fix.start && !fix.end) {
    const time = fix.bare ?? d.bareTime;
    const side = fix.which ?? d.fixWhich;
    if (time && !side) return ask({ bareTime: time, stated });
    if (!time || !side) return ask({ ...(side ? { fixWhich: side } : {}), stated });
    stated[side] = time;
  }
  const fixed = applyTimeFix(clean, stated);
  if (fixed && stated.end && Date.parse(fixed.endIso) > nowMs) return ask({ fixWhich: "end", ...(stated.start ? { stated: { start: stated.start } } : {}) }, `${hhmmLabel(stated.end)} hasn't happened yet. `);
  if (fixed) return { fixed };
  if (stated.start && stated.end) return ask({}, `${hhmmLabel(stated.start)} to ${hhmmLabel(stated.end)} doesn't work for this visit. `);
  return stated.start ? ask({ stated, fixWhich: "end" }, `Got it, you started at ${hhmmLabel(stated.start)}. `) : ask({ stated, fixWhich: "start" }, `Got it, you finished at ${hhmmLabel(stated.end!)}. `);
}

export async function startSubmitHoursFlow(phone: string, chatId: string, _session: AgentSession, args: { caregiverId: string; shiftId: string; charges?: string[]; times?: string }): Promise<{ started: boolean; reason?: string }> {
  const snap = await db.collection("shifts").doc(args.shiftId).get();
  const shift = snap.data() as Doc | undefined;
  if (!snap.exists || !shift || shift.caregiverId !== args.caregiverId) { await sendMessage(chatId, "That visit isn't on your Timesheets tab."); return { started: false, reason: "not_found" }; }
  if (shift.status !== "completed") { await sendMessage(chatId, `That visit is ${String(shift.status)}, so there's nothing to submit yet. Hours go in once a visit is completed.`); return { started: false, reason: "not_completed" }; }
  const existing = await db.collection("shiftHours").doc(String(shift.appointmentId || snap.id)).get();
  if (existing.exists) { await sendMessage(chatId, `Those hours were already submitted, they're ${STATUS_LABEL[String(existing.data()?.status)] ?? String(existing.data()?.status)}. Say pending or history and I'll show you.`); return { started: false, reason: "already_submitted" }; }
  const t = shiftTimes(shift);
  if (t.startMs === null || t.endMs === null || t.endMs <= t.startMs) { await sendMessage(chatId, "End time must be after start time."); return { started: false, reason: "bad_times" }; }
  const data: SubmitHoursFlowData = {
    shiftId: snap.id, clientName: String(shift.clientName || "the family"), date: String(shift.date ?? localDay(t.startMs)),
    startIso: new Date(t.startMs).toISOString(), endIso: new Date(t.endMs).toISOString(),
    totalHours: (t.endMs - t.startMs) / 3_600_000, rate: Number(shift.rate) || 0,
    scheduledStartMs: Number.isFinite(t.scheduledStartMs) ? t.scheduledStartMs : null, scheduledEndMs: Number.isFinite(t.scheduledEndMs) ? t.scheduledEndMs : null,
    items: [],
  };
  data.tz = careZoneOf(shift as Record<string, unknown>);
  data.recorded = recordedClockTimes(shift);
  // She forgot to tap Finish: the recorded clock-out is when she finally said so (live 2026-11-20: two days later,
  // "38:54:47 · $972.83", then "A visit cannot exceed 24 hours" and the flow dropped with no way out). Ask what time
  // she really finished instead of letting her submit — or fail on — a clock-out that cannot be right.
  if (isImplausibleEnd(t.startMs, t.endMs, Number.isFinite(t.scheduledEndMs) ? t.scheduledEndMs : null)) {
    await db.collection("agent_sessions").doc(phone).update({ submitHoursFlowStep: "sh_endtime", submitHoursFlowData: data, stateExpiresAt: new Date(Date.now() + FLOW_TTL_MS).toISOString() });
    await sendMessage(chatId, ENDTIME_Q(data));
    return { started: true };
  }
  // A real time named in the message that started the flow ("submit, but I finished at 10:15") replaces the recorded one.
  let fixNote = "", askTime = "";
  if (args.times) {
    const fix = await parseTimeFix(args.times, data);
    const r = fix ? takeTimeFix(data, fix) : null;
    if (r && "fixed" in r) { Object.assign(data, r.fixed); fixNote = "Using the times you gave me.\n\n"; }
    else if (r) { Object.assign(data, r.data, { afterFix: "sh_items" }); askTime = r.ask; }
  }
  // Charges already named in the message that started the flow ("submit my hours, I spent $12.50 on groceries") are
  // kept — only "anything else?" is asked, never the question they already answered.
  for (const c of args.charges ?? []) {
    const p = await parseCharge(c);
    if (p && p.kind === "item") data.items.push({ type: "custom" as const, label: p.label, amount: p.amount, ...(p.note ? { note: p.note } : {}) });
  }
  await db.collection("agent_sessions").doc(phone).update({ submitHoursFlowStep: askTime ? "sh_fixtime" : "sh_items", submitHoursFlowData: data, stateExpiresAt: new Date(Date.now() + FLOW_TTL_MS).toISOString() });
  if (askTime) { await sendMessage(chatId, askTime); return { started: true }; }
  await sendMessage(chatId, fixNote + (data.items.length ? `${ITEMS_Q(data).split("\n").slice(0, -2).join("\n")}\n\n${ANOTHER_Q(data.items[data.items.length - 1])}` : ITEMS_Q(data)));
  return { started: true };
}

export async function handleSubmitHoursFlowStep(phone: string, chatId: string, text: string, session: AgentSession): Promise<void> {
  const step = (session as unknown as Record<string, unknown>).submitHoursFlowStep as string;
  const data = (((session as unknown as Record<string, unknown>).submitHoursFlowData ?? {}) as SubmitHoursFlowData);
  const ref = db.collection("agent_sessions").doc(phone);
  const clear = () => ref.update({ submitHoursFlowStep: admin.firestore.FieldValue.delete(), submitHoursFlowData: admin.firestore.FieldValue.delete(), stateExpiresAt: admin.firestore.FieldValue.delete() });
  const cancelled = async () => { await clear(); await sendMessage(chatId, "No problem, I didn't submit anything. The visit still shows under Unsubmitted."); };
  const next = async (patch: Partial<SubmitHoursFlowData>, stepName: string, question: string) => {
    await ref.update({ submitHoursFlowStep: stepName, submitHoursFlowData: { ...data, ...patch } });
    await sendMessage(chatId, question);
  };

  if (step === "sh_endtime") {
    const q = ENDTIME_Q(data);
    if (text.trim().toUpperCase() === "CANCEL" || await isBackOutRequest(text, q)) return cancelled();
    const hhmm = await parseFinishTime(text);
    if (!hhmm) {
      if (await isQuestionOrOther(text, q)) { await sendMessage(chatId, await answerMidFlow(text, q, { facts: SUBMIT_FACTS(data) })); return; }
      await reaskOnce(chatId, DIDNT_CATCH, q); return;
    }
    const fixed = applyTimeFix(data, { end: hhmm });
    if (!fixed) { await sendMessage(chatId, `That doesn't work with your clock-in (${clock(Date.parse(data.startIso))}). ${q}`); return; }
    await ref.update({ submitHoursFlowStep: "sh_items", submitHoursFlowData: fixed });
    await sendMessage(chatId, ITEMS_Q(fixed));
    return;
  }
  // Any step: the times they gave are used, or the one thing missing is asked; `back` is the step that asked.
  const applyStated = async (fix: TimeFix, back: "sh_items" | "sh_confirm") => {
    const r = takeTimeFix(data, fix);
    if ("ask" in r) { await ref.update({ submitHoursFlowStep: "sh_fixtime", submitHoursFlowData: { ...r.data, afterFix: back } }); await sendMessage(chatId, r.ask); return; }
    const { afterFix: _done, ...fixed } = r.fixed;
    await ref.update({ submitHoursFlowStep: back, submitHoursFlowData: fixed });
    await sendMessage(chatId, back === "sh_confirm"
      ? `Updated. That's ${clockShort(Date.parse(fixed.startIso))} to ${clockShort(Date.parse(fixed.endIso))}.\n\n${SUBMIT_CONFIRM_Q(fixed)}`
      : `Updated.\n\n${ITEMS_Q(fixed)}`);
  };
  if (step === "sh_fixtime") {
    const q = fixQuestion(data);
    if (text.trim().toUpperCase() === "CANCEL" || await isBackOutRequest(text, q)) return cancelled();
    const fix = await parseTimeFix(text, data, q);
    if (fix && (fix.start || fix.end || fix.bare || (data.bareTime && fix.which))) return applyStated(fix, data.afterFix ?? "sh_items");
    if (!fix && await isQuestionOrOther(text, q)) { await sendMessage(chatId, await answerMidFlow(text, q, { facts: SUBMIT_FACTS(data) })); return; }
    await reaskOnce(chatId, DIDNT_CATCH, q); return;
  }
  if (step === "sh_items") {
    const q = data.items.length === 0 ? ITEMS_Q(data) : ANOTHER_Q(data.items[data.items.length - 1]);
    // The question itself says "just say no" — a bare no is the answer (no more charges), never a back-out
    // (live 2026-11-21: "no" after "Anything else to add?" cancelled the whole submission).
    const bare = text.trim().toUpperCase().replace(/[.!]+$/g, "");
    if (["NO", "N", "NOPE", "NAH", "NONE", "NO THANKS", "NOTHING"].includes(bare)) return next({}, "sh_confirm", SUBMIT_CONFIRM_Q(data));
    if (bare === "CANCEL" || await isBackOutRequest(text, q)) return cancelled();
    const fix = await parseTimeFix(text, data, "Any additional charges, like overtime, mileage or supplies?");
    if (fix) return applyStated(fix, "sh_items");
    const parsed = await parseCharge(text);
    if (parsed === null || parsed.kind === "no_amount" || parsed.kind === "no_label") {
      if (parsed === null && await isQuestionOrOther(text, q)) { await sendMessage(chatId, await answerMidFlow(text, q, { facts: SUBMIT_FACTS(data) })); return; }
      // The modal's own validation messages.
      const msg = parsed?.kind === "no_amount" ? "Please enter an amount for each additional charge." : parsed?.kind === "no_label" ? "Please enter a label for each Custom charge." : DIDNT_CATCH;
      await sendMessage(chatId, `${msg} ${q}`); return;
    }
    if (parsed.kind === "none") return next({}, "sh_confirm", SUBMIT_CONFIRM_Q(data));
    const items = [...data.items, { type: "custom" as const, label: parsed.label, amount: parsed.amount, ...(parsed.note ? { note: parsed.note } : {}) }];
    return next({ items }, "sh_items", ANOTHER_Q(items[items.length - 1]));
  }
  if (step === "sh_confirm") {
    const q = SUBMIT_CONFIRM_Q(data);
    const norm = text.trim().toUpperCase();
    let action: "submit" | "cancel" | "other";
    if (norm === "SUBMIT" || norm === "SUBMIT HOURS" || norm === "CONFIRM" || norm === "YES" || norm === "SEND") action = "submit";
    else if (norm === "CANCEL" || norm === "NO") action = "cancel";
    else if (await isBackOutRequest(text, q)) action = "cancel";
    else if (await parseTimeFix(text, data, "Want me to submit this?").then(async (fix) => { if (fix) await applyStated(fix, "sh_confirm"); return !!fix; })) return;
    else {
      const v = await parse("RosalyCares showed the care provider the hours summary and asked \"Want me to submit this?\". Classify: SUBMIT (yes / go ahead / send it / submit), CANCEL (no / hold off / never mind / cancel), or OTHER (a question / a change).", text);
      action = v.toUpperCase().startsWith("SUBMIT") ? "submit" : v.toUpperCase().startsWith("CANCEL") ? "cancel" : "other";
    }
    if (action === "cancel") return cancelled();
    if (action === "other") {
      if (await isQuestionOrOther(text, q)) await sendMessage(chatId, await answerMidFlow(text, q, { facts: SUBMIT_FACTS(data) }));
      else await reaskOnce(chatId, DIDNT_CATCH, q);
      return;
    }
    await clear();
    const sess = (await ref.get().catch(() => null))?.data() as Record<string, unknown> | undefined;
    const caregiverId = String(sess?.caregiverId ?? (session as unknown as Record<string, unknown>).caregiverId ?? "");
    // The modal's write: the site's own server function, same fields, same validation.
    const { submitShiftHoursAs } = await import("../shiftHours");
    try {
      await submitShiftHoursAs(caregiverId, { shiftId: data.shiftId, startTime: data.startIso, endTime: data.endIso, lineItems: data.items.filter((li) => li.amount > 0) });
    } catch (err) {
      // The page's error toast shows the callable's own message (an HttpsError, string code like "invalid-argument").
      // Anything else is a raw server error and never reaches the phone (live 2026-10-07: "6 ALREADY_EXISTS:
      // Document already exists: projects/…" was texted verbatim).
      const code = (err as { code?: unknown } | null)?.code;
      const message = err instanceof Error ? err.message : "";
      // Raw = a gRPC/Firestore error (numeric code, or a document path in the text) or no message at all.
      const isRaw = typeof code === "number" || !message || /projects\/\S+\/databases\//.test(message) || /^\d+ [A-Z_]+:/.test(message);
      if (isRaw) console.error("submitHoursFlow: submit failed", err);
      await sendMessage(chatId, isRaw ? "I couldn't submit those hours just now. Give it another try in a minute, or submit them from your Timesheets page." : message);
      return;
    }
    await sendMessage(chatId, "Submitted! I'll let you know when the family approves them."); // the page's toast, in Evia's voice
    return;
  }
  await clear();
}

// ── Review correction — the modal as a scripted flow ────────────────────────
export interface ReviewCorrectionFlowData {
  appointmentId: string; clientName: string; payRate: number;
  proposedStart: string; proposedEnd: string; proposedHours: number; proposedGross: number;
  proposedItems: Array<{ type?: string; label?: string; note?: string; amount?: number }>;
  reason: string | null;
  counterStart?: string; counterEnd?: string;
  counterItems?: Array<{ type?: string; label?: string; note?: string; amount?: number }>;
  note?: string;
}
const proposedBlock = (d: ReviewCorrectionFlowData) => {
  const s = Date.parse(d.proposedStart), e = Date.parse(d.proposedEnd);
  const base = round2(d.proposedHours * d.payRate);
  return [
    `Review correction — ${d.clientName}`,
    `Client proposed: ${clock(s)} – ${clock(e)} · ${dur(d.proposedHours)}`,
    `$${d.payRate}/hr · Base pay ${money(base)}`,
    ...d.proposedItems.map((li) => `${itemLabel(li)} +${money(Number(li.amount) || 0)}`),
    `Total ${money(d.proposedGross)}`,
    d.reason ? `"${d.reason}"` : null,
  ].filter((l) => l !== null).join("\n");
};
// Evia's voice (2026-10-26): questions a person would ask; ACCEPT / COUNTER, KEEP / SAME, SKIP / NO and SEND / YES still work exactly as before.
const CHOICE_Q = (d: ReviewCorrectionFlowData) => `${proposedBlock(d)}\n\nDo you want to accept ${money(d.proposedGross)}, or send a counter?`;
const C_START_Q = (d: ReviewCorrectionFlowData) => `What start time are you countering with? If ${clockShort(Date.parse(d.proposedStart))} is right, just say keep.`;
const C_END_Q = (d: ReviewCorrectionFlowData) => `And the end time? If ${clockShort(Date.parse(d.proposedEnd))} is right, just say keep.`;
const C_ITEMS_Q = (d: ReviewCorrectionFlowData) => `Additional charges: ${d.proposedItems.map((li) => `${itemLabel(li)} ${money(Number(li.amount) || 0)}`).join(", ")}. Want to change any amount? Tell me which and the new amount, like mileage 10. If they're right, just say keep.`;
const C_NOTE_Q = "Want to add a note for the family on why you disagree? If not, just say no.";
function counterGross(d: ReviewCorrectionFlowData): { hours: number; base: number; gross: number } {
  const s = Date.parse(d.counterStart ?? ""), e = Date.parse(d.counterEnd ?? "");
  const hours = Number.isFinite(s) && Number.isFinite(e) && e > s ? (e - s) / 3_600_000 : 0;
  const base = round2(hours * d.payRate);
  const itemsTotal = (d.counterItems ?? d.proposedItems).reduce((t, li) => t + (Number(li.amount) || 0), 0);
  return { hours, base, gross: round2(base + itemsTotal) };
}
/** The Review correction modal's facts: the family's proposal as shown, what each reply does, and the money rules. */
const REVIEW_FACTS = (d: ReviewCorrectionFlowData) =>
  `The family's proposed correction on their screen:\n${proposedBlock(d)}\n\n` +
  "ACCEPT accepts the family's corrected hours and total as proposed. COUNTER sends different hours (and amounts) back to the family, who then accepts or proposes again. " +
  "Only the amounts of the existing additional charges can change on a counter (none added or removed). Nothing is accepted or sent until the care provider says yes to accepting, or yes on the counter recap. " +
  MONEY_FACTS;
const C_CONFIRM_Q = (d: ReviewCorrectionFlowData) => {
  const g = counterGross(d);
  return [
    `Your counter — ${d.clientName}`,
    `${clock(Date.parse(d.counterStart ?? ""))} – ${clock(Date.parse(d.counterEnd ?? ""))} · ${dur(g.hours)}`,
    `$${d.payRate}/hr · Base pay ${money(g.base)}`,
    ...(d.counterItems ?? d.proposedItems).map((li) => `${itemLabel(li)} +${money(Number(li.amount) || 0)}`),
    `Your total ${money(g.gross)}`,
    d.note ? `Note: "${d.note}"` : null,
    "",
    "Want me to send this counter to the family?",
  ].filter((l) => l !== null).join("\n");
};
/** "2:05 pm" / "14:05" / "KEEP" → an ISO instant on the proposed day (Pacific); an explicit date is honoured. */
async function parseCounterTime(text: string, keepIso: string): Promise<string | null> {
  const norm = text.trim().toUpperCase();
  if (norm === "KEEP" || norm === "SAME") return keepIso;
  const raw = await parse(`Today is ${businessTodayStr()} (Pacific). The care provider is naming the ACTUAL clock time of a visit that already happened. Reply "YYYY-MM-DD HH:MM" (24-hour) when they gave a date too, otherwise "HH:MM" alone. Reply NONE if no time is given.`, text);
  const dt = /(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})/.exec(raw);
  const day = dt ? dt[1] : localDay(Date.parse(keepIso));
  const t = dt ? { h: dt[2], m: dt[3] } : (() => { const x = /(\d{1,2}):(\d{2})/.exec(raw); return x ? { h: x[1], m: x[2] } : null; })();
  if (!t) return null;
  const ms = parseScheduledTimeMs(`${day}T${t.h.padStart(2, "0")}:${t.m}:00`);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Times the care provider already stated in a counter message ("counter: I stayed until 2:15 AM" → end only). */
async function parseCounterBoth(text: string, d: ReviewCorrectionFlowData): Promise<{ start?: string; end?: string }> {
  const raw = await parse(`Today is ${businessTodayStr()} (Pacific). The care provider is countering a family's corrected hours for a visit that already happened. Reply ONLY JSON {"start":"HH:MM"|null,"end":"HH:MM"|null} (24-hour) for the clock times they actually STATED: "until / till / stayed until / left at / finished at" is the END, "from / started at / arrived at" is the START, a range gives both. null for any they did not state ("keep" counts as not stated). Never invent a time.`, text);
  let j: { start?: unknown; end?: unknown } = {};
  try { j = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch { return {}; }
  const toIso = (v: unknown, day: string): string | undefined => {
    const m = typeof v === "string" ? /^(\d{1,2}):(\d{2})$/.exec(v.trim()) : null;
    if (!m) return undefined;
    const ms = parseScheduledTimeMs(`${day}T${m[1].padStart(2, "0")}:${m[2]}:00`);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
  };
  return { start: toIso(j.start, localDay(Date.parse(d.proposedStart))), end: toIso(j.end, localDay(Date.parse(d.proposedEnd))) };
}

export async function startReviewCorrectionFlow(phone: string, chatId: string, _session: AgentSession, args: { caregiverId: string; appointmentId: string }): Promise<{ started: boolean; reason?: string }> {
  const snap = await db.collection("shiftHours").doc(args.appointmentId).get();
  const row = snap.data() as Doc | undefined;
  if (!snap.exists || !row || row.caregiverId !== args.caregiverId) { await sendMessage(chatId, "That timesheet isn't on your Timesheets tab."); return { started: false, reason: "not_found" }; }
  if (row.status !== "correction_proposed") { await sendMessage(chatId, `That timesheet is ${STATUS_LABEL[String(row.status)] ?? String(row.status)} — Review & Respond is only for a correction the family sent.`); return { started: false, reason: "not_correction" }; }
  const proposedItems = items(row.proposedLineItems ?? row.lineItems);
  const payRate = Number(row.payRate) || 0;
  const hours = Number(row.proposedTotalHours) || (Date.parse(String(row.proposedEndTime)) - Date.parse(String(row.proposedStartTime))) / 3_600_000;
  const gross = typeof row.proposedGrossPay === "number" ? row.proposedGrossPay : round2(hours * payRate + proposedItems.reduce((t, li) => t + (Number(li.amount) || 0), 0));
  const data: ReviewCorrectionFlowData = {
    appointmentId: snap.id, clientName: String(row.clientName || "the family"), payRate,
    proposedStart: String(row.proposedStartTime), proposedEnd: String(row.proposedEndTime), proposedHours: hours, proposedGross: gross,
    proposedItems, reason: typeof row.proposalReason === "string" && row.proposalReason ? row.proposalReason : null,
  };
  await db.collection("agent_sessions").doc(phone).update({ reviewCorrectionFlowStep: "rc_choice", reviewCorrectionFlowData: data, stateExpiresAt: new Date(Date.now() + FLOW_TTL_MS).toISOString() });
  await sendMessage(chatId, CHOICE_Q(data));
  return { started: true };
}

export async function handleReviewCorrectionFlowStep(phone: string, chatId: string, text: string, session: AgentSession): Promise<void> {
  const step = (session as unknown as Record<string, unknown>).reviewCorrectionFlowStep as string;
  const data = (((session as unknown as Record<string, unknown>).reviewCorrectionFlowData ?? {}) as ReviewCorrectionFlowData);
  const ref = db.collection("agent_sessions").doc(phone);
  const clear = () => ref.update({ reviewCorrectionFlowStep: admin.firestore.FieldValue.delete(), reviewCorrectionFlowData: admin.firestore.FieldValue.delete(), stateExpiresAt: admin.firestore.FieldValue.delete() });
  const cancelled = async () => { await clear(); await sendMessage(chatId, "No problem, I didn't send anything. The correction is still waiting for your answer under Pending."); };
  const next = async (patch: Partial<ReviewCorrectionFlowData>, stepName: string, question: string) => {
    await ref.update({ reviewCorrectionFlowStep: stepName, reviewCorrectionFlowData: { ...data, ...patch } });
    await sendMessage(chatId, question);
  };
  const caregiverId = async () => {
    const sess = (await ref.get().catch(() => null))?.data() as Record<string, unknown> | undefined;
    return String(sess?.caregiverId ?? (session as unknown as Record<string, unknown>).caregiverId ?? "");
  };
  const norm = text.trim().toUpperCase();

  if (step === "rc_choice") {
    const q = CHOICE_Q(data);
    let action: "accept" | "counter" | "cancel" | "other";
    if (norm === "ACCEPT" || norm === "YES") action = "accept";
    else if (norm === "COUNTER" || norm === "SEND COUNTER" || norm === "NO") action = "counter";
    else if (norm === "CANCEL") action = "cancel";
    else if (await isBackOutRequest(text, q)) action = "cancel";
    else {
      const v = await parse("RosalyCares showed the care provider the family's corrected hours and asked whether they want to accept them or send a counter. Classify: ACCEPT (yes / take it / that's fine / accept), COUNTER (no / counter / I want to send different hours), CANCEL (never mind / not now), or OTHER (a question).", text);
      action = v.toUpperCase().startsWith("ACCEPT") ? "accept" : v.toUpperCase().startsWith("COUNTER") ? "counter" : v.toUpperCase().startsWith("CANCEL") ? "cancel" : "other";
    }
    if (action === "cancel") return cancelled();
    if (action === "other") {
      if (await isQuestionOrOther(text, q)) await sendMessage(chatId, await answerMidFlow(text, q, { facts: REVIEW_FACTS(data) }));
      else await reaskOnce(chatId, DIDNT_CATCH, q);
      return;
    }
    if (action === "counter") {
      // "counter: I stayed until 2:15 AM" already says the end — keep it, ask only for what is missing.
      const bareWord = norm === "COUNTER" || norm === "SEND COUNTER" || norm === "NO";
      const got = bareWord ? {} as { start?: string; end?: string } : await parseCounterBoth(text, data);
      if (got.start && got.end && Date.parse(got.end) > Date.parse(got.start)) {
        const patch = { counterStart: got.start, counterEnd: got.end };
        return data.proposedItems.length > 0 ? next(patch, "rc_items", C_ITEMS_Q(data)) : next({ ...patch, counterItems: [] }, "rc_note", C_NOTE_Q);
      }
      if (got.start) return next({ counterStart: got.start }, "rc_end", C_END_Q(data));
      if (got.end) return next({ counterEnd: got.end }, "rc_start", C_START_Q(data));
      return next({}, "rc_start", C_START_Q(data));
    }
    await clear();
    const { respondToCorrectionAs } = await import("../shiftHours");
    try { await respondToCorrectionAs(await caregiverId(), { appointmentId: data.appointmentId, action: "accept" }); }
    catch (err) { await sendMessage(chatId, err instanceof Error && err.message ? err.message : "That didn't go through. Give it another try in a minute."); return; }
    await sendMessage(chatId, "Done, the correction is accepted."); // the page's toast, in Evia's voice
    return;
  }
  if (step === "rc_start") {
    const q = C_START_Q(data);
    if (norm === "CANCEL" || await isBackOutRequest(text, q)) return cancelled();
    if (await isQuestionOrOther(text, q)) { await sendMessage(chatId, await answerMidFlow(text, q, { facts: REVIEW_FACTS(data) })); return; }
    const iso = await parseCounterTime(text, data.proposedStart);
    if (!iso) { await reaskOnce(chatId, DIDNT_CATCH, q); return; }
    if (data.counterEnd) { // the end was already given with the counter — don't ask for it again
      if (Date.parse(data.counterEnd) <= Date.parse(iso)) { await sendMessage(chatId, `The start has to be before your end (${clockShort(Date.parse(data.counterEnd))}). ${q}`); return; }
      return data.proposedItems.length > 0 ? next({ counterStart: iso }, "rc_items", C_ITEMS_Q(data)) : next({ counterStart: iso, counterItems: [] }, "rc_note", C_NOTE_Q);
    }
    return next({ counterStart: iso }, "rc_end", C_END_Q(data));
  }
  if (step === "rc_end") {
    const q = C_END_Q(data);
    if (norm === "CANCEL" || await isBackOutRequest(text, q)) return cancelled();
    if (await isQuestionOrOther(text, q)) { await sendMessage(chatId, await answerMidFlow(text, q, { facts: `${REVIEW_FACTS(data)} Counter start chosen so far: ${clockShort(Date.parse(data.counterStart ?? ""))}.` })); return; }
    const iso = await parseCounterTime(text, data.proposedEnd);
    if (!iso) { await reaskOnce(chatId, DIDNT_CATCH, q); return; }
    if (Date.parse(iso) <= Date.parse(data.counterStart ?? "")) { await sendMessage(chatId, `The end has to be after the start (${clockShort(Date.parse(data.counterStart ?? ""))}). ${q}`); return; }
    if (data.proposedItems.length > 0) return next({ counterEnd: iso }, "rc_items", C_ITEMS_Q(data));
    return next({ counterEnd: iso, counterItems: [] }, "rc_note", C_NOTE_Q);
  }
  if (step === "rc_items") {
    const q = C_ITEMS_Q(data);
    if (norm === "CANCEL" || await isBackOutRequest(text, q)) return cancelled();
    if (norm === "KEEP" || norm === "SAME" || norm === "SKIP") return next({ counterItems: data.proposedItems }, "rc_note", C_NOTE_Q);
    if (await isQuestionOrOther(text, q)) { await sendMessage(chatId, await answerMidFlow(text, q, { facts: REVIEW_FACTS(data) })); return; }
    // The modal lets only the AMOUNTS change (no add, no remove).
    const raw = await parse(`The existing charges are: ${data.proposedItems.map((li, i) => `${i + 1}. ${itemLabel(li)} $${Number(li.amount) || 0}`).join("; ")}. The care provider is giving a new dollar amount for one or more of them. Reply JSON {"<index>": <amount>, ...} using the 1-based index. Reply NONE if no amount is given.`, text);
    let patch: Record<string, number> = {};
    try { patch = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)); } catch { patch = {}; }
    const entries = Object.entries(patch).filter(([k, v]) => Number(k) >= 1 && Number(k) <= data.proposedItems.length && Number(v) >= 0);
    if (entries.length === 0) { await reaskOnce(chatId, DIDNT_CATCH, q); return; }
    const counterItems = data.proposedItems.map((li, i) => { const hit = entries.find(([k]) => Number(k) === i + 1); return hit ? { ...li, amount: round2(Number(hit[1])) } : li; });
    return next({ counterItems }, "rc_note", C_NOTE_Q);
  }
  if (step === "rc_note") {
    if (norm === "SKIP" || norm === "NONE" || norm === "NO") return next({}, "rc_confirm", C_CONFIRM_Q(data)); // the question says "just say no"
    if (norm === "CANCEL" || await isBackOutRequest(text, C_NOTE_Q)) return cancelled();
    // A question here is answered and the note re-asked — it never becomes the note the family reads (2026-10-11).
    // The note IS an objection ("I stayed to settle her for her nap"), so the generic isQuestionOrOther — which treats any
    // objection as "not an answer" — echoed it back and the next text became the note (live 2026-11-22). Classify the
    // reply as the note itself, a question to Evia, or a decline, like the log-hours note step does.
    const kind = await parse(`A care provider disagreed with the family's proposed hours and was asked: "${C_NOTE_Q}" Classify their reply: NOTE if the message is the note itself (their reason or explanation, even if it pushes back), QUESTION if they are asking RosalyCares something or it is unrelated, NONE if they are declining to add one ("nothing", "nope", "I'm good"). Reply with ONE word.`, text);
    if (kind.toUpperCase().startsWith("NONE")) return next({}, "rc_confirm", C_CONFIRM_Q(data));
    if (kind.toUpperCase().startsWith("Q")) { await sendMessage(chatId, await answerMidFlow(text, C_NOTE_Q, { facts: `${REVIEW_FACTS(data)} The note goes to the family with the counter, in the care provider's own words.` })); return; }
    return next({ note: text.trim().slice(0, 500) }, "rc_confirm", C_CONFIRM_Q({ ...data, note: text.trim() }));
  }
  if (step === "rc_confirm") {
    const q = C_CONFIRM_Q(data);
    let action: "send" | "cancel" | "other";
    if (norm === "SEND" || norm === "SEND COUNTER" || norm === "CONFIRM" || norm === "YES") action = "send";
    else if (norm === "CANCEL" || norm === "NO") action = "cancel";
    else if (await isBackOutRequest(text, q)) action = "cancel";
    else {
      const v = await parse("RosalyCares showed the care provider their counter and asked \"Want me to send this counter to the family?\". Classify: SEND (yes / go ahead / send it), CANCEL (no / hold off / never mind), or OTHER.", text);
      action = v.toUpperCase().startsWith("SEND") ? "send" : v.toUpperCase().startsWith("CANCEL") ? "cancel" : "other";
    }
    if (action === "cancel") return cancelled();
    if (action === "other") {
      if (await isQuestionOrOther(text, q)) await sendMessage(chatId, await answerMidFlow(text, q, { facts: REVIEW_FACTS(data) }));
      else await reaskOnce(chatId, DIDNT_CATCH, q);
      return;
    }
    await clear();
    const { respondToCorrectionAs } = await import("../shiftHours");
    try {
      await respondToCorrectionAs(await caregiverId(), {
        appointmentId: data.appointmentId, action: "counter_propose",
        counterStartTime: data.counterStart, counterEndTime: data.counterEnd,
        counterNote: data.note || undefined,
        counterLineItems: data.proposedItems.length > 0 ? (data.counterItems ?? data.proposedItems) : undefined,
      });
    } catch (err) { await sendMessage(chatId, err instanceof Error && err.message ? err.message : "That didn't go through. Give it another try in a minute."); return; }
    await sendMessage(chatId, "Sent. I'll let you know when the family answers."); // the page's toast, in Evia's voice
    return;
  }
  await clear();
}

// ── Keywords (routeCaregiver): TIMESHEETS · UNSUBMITTED · PENDING · HISTORY · REPORT · SUBMIT n · REVIEW n · DETAILS n · VIEW n ──
export async function handleTimesheetsKeyword(phone: string, chatId: string, caregiverId: string, text: string, session: Record<string, unknown>): Promise<"handled" | "passthrough"> {
  const raw = text.trim(); const upper = raw.toUpperCase();
  const list = session.lastTimesheetList as LastTimesheetList | undefined;
  if (upper === "TIMESHEETS" || upper === "TIMESHEET" || upper === "HOURS" || upper === "MY HOURS" || upper === "UNSUBMITTED") { await sendCaregiverTimesheets(phone, chatId, caregiverId, "unsubmitted"); return "handled"; }
  if (upper === "PENDING" || upper === "PENDING HOURS") { await sendCaregiverTimesheets(phone, chatId, caregiverId, "pending"); return "handled"; }
  if (upper === "HISTORY" || upper === "TIMESHEET HISTORY") { await sendCaregiverTimesheets(phone, chatId, caregiverId, "history"); return "handled"; }
  if (upper === "MORE" && list?.chip === "history" && listIsLatest(session)) { await sendCaregiverTimesheets(phone, chatId, caregiverId, "history", { more: true }); return "handled"; }
  if (upper === "REPORT" || upper.startsWith("REPORT ")) {
    const tab = await loadTimesheetsTab(caregiverId);
    const range = upper === "REPORT" ? {} : await parseReportRange(raw.slice(6).trim());
    if (range === null) { await sendMessage(chatId, `${DIDNT_CATCH} Say report for all your history, or give me a range like report Sep 1 to Sep 30.`); return "handled"; }
    await sendMessage(chatId, reportText(tab.history, range)); return "handled";
  }
  // Bare SUBMIT — one unsubmitted visit → straight into its modal; several → the tab, numbered.
  if (upper === "SUBMIT" || upper === "SUBMIT HOURS") {
    const tab = await loadTimesheetsTab(caregiverId);
    if (tab.submittable.length === 1) { await startSubmitHoursFlow(phone, chatId, session as unknown as AgentSession, { caregiverId, shiftId: tab.submittable[0].id }); return "handled"; }
    if (tab.submittable.length === 0) { await sendMessage(chatId, EMPTY_UNSUBMITTED); return "handled"; }
    await sendCaregiverTimesheets(phone, chatId, caregiverId, "unsubmitted");
    await sendMessage(chatId, "Which one? Say submit and the visit's number.");
    return "handled";
  }
  const submit = /^SUBMIT\s+(\d+)$/i.exec(raw);
  if (submit) {
    const r = resolveTimesheetRef(session, { number: Number(submit[1]) });
    if (!r || r.kind !== "shift") { await sendMessage(chatId, `I don't see an unsubmitted visit ${submit[1]} on the list I sent. Say timesheets and I'll send it again.`); return "handled"; }
    await startSubmitHoursFlow(phone, chatId, session as unknown as AgentSession, { caregiverId, shiftId: r.id }); return "handled";
  }
  // Bare REVIEW — one correction waiting → its modal; several → Pending, numbered.
  if (upper === "REVIEW" || upper === "REVIEW CORRECTION") {
    const tab = await loadTimesheetsTab(caregiverId);
    if (tab.corrections.length === 1) { await startReviewCorrectionFlow(phone, chatId, session as unknown as AgentSession, { caregiverId, appointmentId: tab.corrections[0].id }); return "handled"; }
    if (tab.corrections.length === 0) { await sendMessage(chatId, "No corrections are waiting for your answer."); return "handled"; }
    await sendCaregiverTimesheets(phone, chatId, caregiverId, "pending");
    await sendMessage(chatId, "Which one? Say review and its number.");
    return "handled";
  }
  const review = /^REVIEW\s+(\d+)$/i.exec(raw);
  if (review) {
    const r = resolveTimesheetRef(session, { number: Number(review[1]) });
    if (!r || r.kind !== "timesheet") { await sendMessage(chatId, `I don't see a timesheet ${review[1]} on the list I sent. Say pending and I'll send it again.`); return "handled"; }
    await startReviewCorrectionFlow(phone, chatId, session as unknown as AgentSession, { caregiverId, appointmentId: r.id }); return "handled";
  }
  const details = /^DETAILS\s+(\d+)$/i.exec(raw);
  if (details && list && listIsLatest(session)) {
    const r = resolveTimesheetRef(session, { number: Number(details[1]) });
    if (!r) { await sendMessage(chatId, `I don't see a ${details[1]} on the list I sent. Say timesheets, pending or history and I'll send it again.`); return "handled"; }
    await sendTimesheetDetail(chatId, caregiverId, r); return "handled";
  }
  const view = /^VIEW\s+(\d+)$/i.exec(raw);
  if (view && list && listIsLatest(session)) {
    const r = resolveTimesheetRef(session, { number: Number(view[1]) });
    if (!r) { await sendMessage(chatId, `I don't see a ${view[1]} on the list I sent. Say timesheets, pending or history and I'll send it again.`); return "handled"; }
    await sendTimesheetVisit(chatId, caregiverId, r); return "handled";
  }
  return "passthrough";
}

/** The Timesheets list owns MORE / DETAILS n / VIEW n only while it is the most recent numbered list texted. */
export function listIsLatest(session: Record<string, unknown>): boolean {
  const mine = tsMs((session.lastTimesheetList as LastTimesheetList | undefined)?.at) ?? 0;
  if (!mine) return false;
  for (const k of ["lastPastBookingList", "lastCalendarList", "lastFamilyList", "lastActiveBookingList", "lastBookingRequestList", "lastJobList"]) {
    const other = tsMs((session[k] as { at?: string } | undefined)?.at) ?? 0;
    if (other > mine) return false;
  }
  return true;
}

/** "Sep 1 to Sep 30" / "last month" / "September" → {from, to} as YYYY-MM-DD (business timezone). */
export async function parseReportRange(text: string): Promise<{ from?: string; to?: string } | null> {
  const raw = await parse(`Today is ${businessTodayStr()} (Pacific). The care provider is naming a DATE RANGE for an earnings report. Reply JSON {"from": "YYYY-MM-DD" | null, "to": "YYYY-MM-DD" | null}. A single month means its first and last day; "last month" / "this week" etc. are relative to today. Reply NONE if no range is given.`, text);
  if (raw.trim().toUpperCase().startsWith("NONE")) return null;
  try {
    const j = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1)) as { from?: unknown; to?: unknown };
    const ok = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
    const out: { from?: string; to?: string } = {};
    if (ok(j.from)) out.from = j.from; if (ok(j.to)) out.to = j.to;
    return out.from || out.to ? out : null;
  } catch { return null; }
}
