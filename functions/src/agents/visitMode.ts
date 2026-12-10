// agents/visitMode.ts — the visit, start to finish, in the caregiver's own
// words (founder, 2026-10-07: "the shift is so important that I want a better
// plan starting shift all the way to ending the shift").
//
// While one of the caregiver's visits is IN PROGRESS, every free-text message
// is read against THAT visit before any other keyword handler, flow or the
// intent classifier can claim it (live 2026-10-07: "I'm done with the visit" was
// classified CANCEL_SHIFT and answered "You don't have any upcoming shifts to
// cancel"). The exact keywords (START · DONE n · UNDO n · NOTE … · TASKS ·
// FINISH · SKIP) stay the fast path in inShift.ts and run first; this module
// handles what they don't match:
//
//   task done ("finished meal prep", "both done")      → checkTasks (the page's task toggle)
//   an explicit request for a note ("tell the family…") → addVisitNote (the page's notes box)
//   an observation nobody asked to send ("he ate well") → nothing saved; the agent replies
//   the visit is over ("I'm done with the visit")       → the FINISH question (the page's End)
//   a question about the visit ("who's the emergency    → answered from the visit's own record
//     contact", "what's left", "when does this end")
//   anything else / a question outside the visit        → falls through to the agent
//   could be a task OR a note                           → ONE question, never a guess
//
// Nothing new is written: every write is the same page button inShift.ts
// already mirrors. The crisis fast path runs before routing (webhooks.ts) and
// is untouched. STOP/opt-out likewise.
//
// With NO visit in progress, an arrival ("I'm here", "starting now") while a
// visit's Start window is open starts it — the same startVisit as START.
import * as admin from "firebase-admin";
import { sendMessage } from "../linq/client";
import { quickComplete } from "../utils/openaiClient";
import { resolveCaraModelConfig } from "../config/caraModels";
import { fmtTime } from "./caregiverBookingRequests";
import { END_PROMPT, endVisit, taskItems, checkTasks, addVisitNote, parkShiftEnd, visitLine, clock, type TaskItem } from "./inShift";
// The one-visit read and the Start window are the shared server rule's (shifts/visitActions.ts, 2026-10-11) — the
// same functions the site's queue and inShift's START run; nothing here re-derives them.
import { CARE_PROVIDER_TERM_RULE } from "./terminology";
import { START_WINDOW_MINUTES, startsInMinutes, loadInProgressVisits } from "../shifts/visitActions";

const db = admin.firestore();
type Doc = Record<string, unknown>;
export { loadInProgressVisits };

export interface VisitClassification {
  kind: "task_done" | "task_undo" | "note" | "observation" | "finish" | "question" | "ambiguous" | "other";
  /** Task numbers (from the numbered list) for task_done / task_undo / ambiguous. */
  tasks?: number[];
  /** The text they ASKED to have saved for the family (for note, or alongside task_done / finish). */
  note?: string | null;
  /** The recipient named in the message, when the visit has more than one. */
  recipient?: string | null;
  /** question: is it about THIS visit (answerable from its record) or outside it? */
  scope?: "visit" | "outside";
}

function recipientNames(shift: Doc): string[] {
  const rs = Array.isArray(shift.careRecipients) ? (shift.careRecipients as Array<Doc | string>) : [];
  return rs.map((r) => (typeof r === "string" ? r : String(r.name ?? ""))).filter(Boolean);
}

function safeJson(raw: string): Record<string, unknown> | null {
  const m = raw.match(/\{[\s\S]*\}/);
  if (!m) return null;
  try { return JSON.parse(m[0]) as Record<string, unknown>; } catch { return null; }
}

/** One quick-model call: the message against THIS visit's task list and people. Fails closed to "other" (the agent). */
export async function classifyVisitMessage(text: string, shift: Doc, items: TaskItem[]): Promise<VisitClassification> {
  const names = recipientNames(shift);
  const many = names.length > 1;
  const taskList = items.map((t) => `${t.number}. ${t.label}${many && t.recipientName ? ` (${t.recipientName})` : ""}${t.done ? " — already done" : ""}`).join("\n");
  const system =
    `A care provider is in the middle of a home-care visit with ${names.join(" and ") || "the client"}. Their text message is about this visit. ` +
    `Tasks for this visit, numbered:\n${taskList || "(none)"}\n\n` +
    `Classify the message and reply with ONLY a JSON object {"kind","tasks","note","recipient","scope"}:\n` +
    // Live 2026-11-30: "This guy is pooping everywhere. What to do" was saved as a note and texted to the family.
    `A note is texted straight to the family, so it is saved ONLY when the care provider explicitly asks for that ("note: …", "add a note that …", "tell the family …", "let her daughter know …", "write down that …"). Describing what is happening is NOT asking, however useful it would be to the family. "note" stays null unless they asked.\n` +
    `- "task_done": they say they completed one or more of the listed tasks (match by meaning, e.g. "fed him" → Meal Preparation, or by position, e.g. "completed first one" → 1, "completed 2" → 2). "tasks" = the numbers. A message that says a listed task was done is "task_done" even when it also describes how it went ("fed him, he ate well" → task_done with note null). If they also explicitly ask to note or tell the family something, put that in "note".\n` +
    `- "task_undo": they say a task was NOT actually done / undo it. "tasks" = the numbers.\n` +
    `- "note": they explicitly ask you to save a note or pass something on to the family. "note" = what they want passed on, in their words, without the request itself, cleaned of filler but not softened or rewritten.\n` +
    `- "observation": they describe the person or the visit (what they ate, mood, bathroom, anything that happened) without asking for it to be noted or passed on.\n` +
    `- "finish": they say the visit is over / they are done with the visit / the shift / leaving / wrapping up, including a bare "done", "all done", "finished" or "done with shift", and a message that says they finished AND explicitly asks to note or tell the family something (then "note" = that something, in their words). (Being done with a named TASK is task_done, not finish: "done with the housekeeping" is task_done.)\n` +
    `- "question": they are asking something. "scope" = "visit" if the visit's own record can answer it (emergency contact, address, the person's notes/care needs, tasks left, start/end time), else "outside" (pay, other days, jobs, account, or asking what to do about something happening).\n` +
    `- "ambiguous": it might mean a task was completed but they did not clearly say so (e.g. a bare "dinner"). "tasks" = the candidate numbers.\n` +
    `- "other": none of the above (greetings, chatter, a request for something not on this list).\n` +
    `"recipient": the person named in the message if the visit has more than one person (${many ? names.join(", ") : "only one — use null"}), else null.`;
  // Quick tier, not the router default: the smallest model missed plain requests ("add a note: …", live-model run 2026-11-30).
  const raw = await quickComplete(system, text, { maxTokens: 160, model: resolveCaraModelConfig("quick").model }).catch(() => "");
  const j = safeJson(raw);
  const kind = String(j?.kind ?? "other");
  const kinds = ["task_done", "task_undo", "note", "observation", "finish", "question", "ambiguous", "other"];
  if (!j || !kinds.includes(kind)) return { kind: "other" };
  const nums = Array.isArray(j.tasks) ? (j.tasks as unknown[]).map((n) => Number(n)).filter((n) => Number.isInteger(n) && items.some((t) => t.number === n)) : [];
  const note = typeof j.note === "string" && j.note.trim() ? j.note.trim() : null;
  const recipient = typeof j.recipient === "string" && j.recipient.trim() && many ? names.find((n) => n.toLowerCase() === String(j.recipient).trim().toLowerCase()) ?? null : null;
  const scope = j.scope === "outside" ? "outside" : "visit";
  return { kind: kind as VisitClassification["kind"], tasks: nums, note, recipient, scope };
}

/** The visit's own record, in words, for answering a question about it. */
export function visitRecordText(shift: Doc, items: TaskItem[], bookingNote: string | null, nowMs = Date.now()): string {
  const lines: string[] = [];
  lines.push(`Visit: ${visitLine(shift)}`);
  if (shift.address) lines.push(`Address: ${String(shift.address)}`);
  const startedMs = (shift.startedAt as { toMillis?: () => number } | undefined)?.toMillis?.() ?? (typeof shift.startedAt === "string" ? Date.parse(shift.startedAt) : NaN);
  if (Number.isFinite(startedMs)) lines.push(`Started at ${clock(startedMs)} (now ${clock(nowMs)})`);
  if (shift.endTime) lines.push(`Scheduled to end at ${fmtTime(String(shift.endTime))}`);
  const ec = shift.emergencyContact as { name?: string; relationship?: string; phone?: string } | null | undefined;
  lines.push(ec?.name ? `Emergency contact: ${ec.name}${ec.relationship ? ` (${ec.relationship})` : ""}${ec.phone ? ` · ${ec.phone}` : ""}` : "Emergency contact: none on the booking");
  const rs = Array.isArray(shift.careRecipients) ? (shift.careRecipients as Array<Doc | string>) : [];
  for (const r of rs) {
    if (typeof r === "string") { lines.push(`Care recipient: ${r}`); continue; }
    const needs = Array.isArray(r.careNeeds) ? (r.careNeeds as string[]).join(", ") : "";
    lines.push(`Care recipient: ${String(r.name ?? "")}${r.relationship ? ` (${String(r.relationship)})` : ""}${needs ? ` — care needs: ${needs}` : ""}${r.notes ? ` — notes: ${String(r.notes)}` : ""}`);
  }
  if (bookingNote) lines.push(`Booking note from the family: ${bookingNote}`);
  if (shift.notes && shift.notes !== bookingNote) lines.push(`This visit's note: ${String(shift.notes)}`);
  const open = items.filter((t) => !t.done), done = items.filter((t) => t.done);
  if (items.length) lines.push(`Tasks done: ${done.length ? done.map((t) => t.label).join(", ") : "none yet"}`, `Tasks still open: ${open.length ? open.map((t) => `${t.number}. ${t.label}`).join(", ") : "none"}`);
  return lines.join("\n");
}

const DURING_VISIT_HELP = "During a visit I can check off a task (just tell me which one), save a note for the family when you ask, or end the visit when you say you're done.";

/**
 * Free text while a visit is in progress. "handled" when this module answered;
 * "passthrough" when there is no visit in progress, the message is outside the
 * visit, or nothing here applies (the agent takes it).
 */
export async function handleVisitModeMessage(
  phone: string, chatId: string, caregiverId: string, text: string, _session: Record<string, unknown>, nowMs = Date.now(),
): Promise<"handled" | "passthrough"> {
  const raw = text.trim();
  if (!raw) return "passthrough";
  const say = (m: string) => sendMessage(chatId, m);

  const open = await loadInProgressVisits(caregiverId);
  if (open.length > 1) return "passthrough"; // the keywords' "which visit?" handles this; a second START is refused since 2026-10-07
  if (open.length === 0) return handleArrival(phone, chatId, caregiverId, raw, say, nowMs);

  const { id: shiftId, shift } = open[0];
  const items = taskItems(shift);
  const c = await classifyVisitMessage(raw, shift, items);
  const many = recipientNames(shift).length > 1;
  const prefixed = (note: string) => (c.recipient && many && !note.toLowerCase().startsWith(c.recipient.toLowerCase()) ? `${c.recipient}: ${note}` : note);

  switch (c.kind) {
    case "task_done":
    case "task_undo": {
      if (!c.tasks?.length) { await say(`Which task? ${items.map((t) => `${t.number}. ${t.label}`).join(", ")}. Tell me the number.`); return "handled"; }
      const r = await checkTasks(caregiverId, shiftId, { numbers: c.tasks, completed: c.kind === "task_done" });
      const parts = [r.ok ? r.text : r.message];
      if (r.ok && c.kind === "task_done" && c.note) {
        const n = await addVisitNote(caregiverId, shiftId, prefixed(c.note), nowMs);
        if (n.ok) parts.push("Noted for the family too.");
      }
      await say(parts.join(" "));
      return "handled";
    }
    case "note": {
      const n = await addVisitNote(caregiverId, shiftId, prefixed(c.note ?? raw), nowMs);
      await say(n.ok ? n.text : n.message);
      return "handled";
    }
    case "finish":
      // "Finished, tell them I stayed 15 minutes over": they asked for a closing note, so end the visit with it instead of asking.
      if (c.note) {
        const r = await endVisit(caregiverId, shiftId, prefixed(c.note), nowMs, [raw]);
        await say(r.ok ? r.text : r.message);
        return "handled";
      }
      // The same parked END question the FINISH keyword asks (inShift.ts), for THIS visit by id, with the same
      // 30-minute expiry — the reply (the closing note, or SKIP) is then handled by handleInShiftKeyword's pendingShiftEnd branch.
      // Their words ride along, so "finished at 1pm" is the clock-out once the note question is answered.
      await parkShiftEnd(phone, shiftId, nowMs, raw);
      await say(END_PROMPT);
      return "handled";
    case "ambiguous": {
      const which = c.tasks?.length ? ` (${c.tasks.join(" or ")})` : "";
      await say(`Did you finish a task? Say done and the task number${which}. To send the family a note, say note and then your message.`);
      return "handled";
    }
    case "question": {
      if (c.scope === "outside") return "passthrough";
      const bookingSnap = shift.bookingRequestId ? await db.collection("booking_requests").doc(String(shift.bookingRequestId)).get().catch(() => null) : null;
      const bookingNote = bookingSnap?.exists ? ((bookingSnap.data()?.notes as string | undefined) ?? null) : null;
      const record = visitRecordText(shift, items, bookingNote, nowMs);
      const answer = await quickComplete(
        CARE_PROVIDER_TERM_RULE + " " +
        `You are RosalyCares, texting a care provider who is in the middle of a visit. Answer their question in one or two short sentences using ONLY this record of the visit. ` +
        `If the record does not contain the answer, say so plainly and suggest asking the family. Never invent a name, phone number or instruction.\n\n${record}`,
        raw, { maxTokens: 160 },
      ).catch(() => "");
      if (!answer.trim()) return "passthrough";
      await say(answer.trim());
      return "handled";
    }
    default:
      return "passthrough";
  }
}

/**
 * No visit in progress. START is the clock-in — the page's Start Shift button, pay time runs from it — so an
 * arrival ("I'm here", "at the house") never starts the visit by itself (founder, 2026-10-07: "when you arrive"
 * would be misleading). Inside the Start window it points at START; before the window it says when Start opens.
 * Everything else passes through. The model is only asked when a visit of theirs is scheduled today.
 */
async function handleArrival(
  _phone: string, _chatId: string, caregiverId: string, raw: string, say: (m: string) => Promise<unknown>, nowMs: number,
): Promise<"handled" | "passthrough"> {
  const { resolveVisit } = await import("./inShift");
  const v = await resolveVisit(caregiverId, undefined, "start");
  if (!v.ok || v.shift.status !== "scheduled") return "passthrough";
  const mins = startsInMinutes(v.shift, nowMs);
  if (mins === null) return "passthrough";
  const verdict = await quickComplete(
    `A care provider has a home-care visit today at ${fmtTime(String(v.shift.startTime ?? ""))}. ` +
    `Does their text message say they have ARRIVED at the client's home or are about to start the visit ("I'm here", "arrived", "at the house", "starting now")? Reply ARRIVED or OTHER.`,
    raw, { maxTokens: 3 },
  ).catch(() => "OTHER");
  if (!verdict.trim().toUpperCase().startsWith("ARRIVED")) return "passthrough";
  if (mins <= START_WINDOW_MINUTES) {
    await say(`Start is open for your ${fmtTime(String(v.shift.startTime ?? ""))} visit with ${String(v.shift.clientName || "the family")}. Say start when you're ready.`);
  } else {
    const opensMs = nowMs + (mins - START_WINDOW_MINUTES) * 60_000;
    await say(`You're early. Start opens at ${clock(opensMs)} for the ${fmtTime(String(v.shift.startTime ?? ""))} visit. Say start then.`);
  }
  return "handled";
}

export { DURING_VISIT_HELP };
