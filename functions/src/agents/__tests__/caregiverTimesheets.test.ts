import { describe, it, expect, vi, beforeEach } from "vitest";

// The caregiver Payments page's Timesheets tab, texted (caregiverTimesheets.ts):
// the page's two reads and three chips, its rows and cards, the Report, and the
// two modals (Submit hours worked / Review correction) as flows that run the
// site's own server functions.

const hoisted = vi.hoisted(() => ({
  docs: new Map<string, any>(),
  updates: [] as Array<{ path: string; data: any }>,
  sessionWrites: [] as any[],
  sent: [] as string[],
  quick: vi.fn(async () => "NONE"),
  submit: vi.fn(async () => ({ success: true })),
  respond: vi.fn(async () => ({ success: true })),
}));
vi.mock("firebase-admin", () => {
  const firestore = Object.assign(() => ({
    collection: (name: string) => {
      const q = (filters: Array<[string, string, any]>): any => ({
        where: (f: string, op: string, v: any) => q([...filters, [f, op, v]]),
        orderBy: () => q(filters), limit: () => q(filters),
        get: vi.fn(async () => {
          const docs = [...hoisted.docs.entries()].filter(([p, d]) => p.startsWith(`${name}/`) && filters.every(([f, , v]) => d[f] === v))
            .map(([p, d]) => ({ id: p.split("/")[1], data: () => d }));
          return { docs, empty: docs.length === 0 };
        }),
      });
      return {
        where: (f: string, op: string, v: any) => q([[f, op, v]]),
        doc: (id: string) => ({
          get: vi.fn(async () => ({ exists: hoisted.docs.has(`${name}/${id}`), id, data: () => hoisted.docs.get(`${name}/${id}`) })),
          update: vi.fn(async (d: any) => { hoisted.updates.push({ path: `${name}/${id}`, data: d }); if (name === "agent_sessions") { hoisted.sessionWrites.push(d); hoisted.docs.set(`${name}/${id}`, { ...(hoisted.docs.get(`${name}/${id}`) ?? {}), ...d }); } }),
          set: vi.fn(async (d: any) => { if (name === "agent_sessions") { hoisted.sessionWrites.push(d); hoisted.docs.set(`${name}/${id}`, { ...(hoisted.docs.get(`${name}/${id}`) ?? {}), ...d }); } }),
        }),
      };
    },
  }), { FieldValue: { delete: () => "__delete__", serverTimestamp: () => "__ts__" }, Timestamp: { fromMillis: (ms: number) => ({ __ms: ms }) } });
  return { __esModule: true, default: { firestore }, firestore };
});
vi.mock("../../linq/client", () => ({ sendMessage: vi.fn(async (_c: string, m: string) => { hoisted.sent.push(m); return { message_id: "m" }; }) }));
vi.mock("../../utils/openaiClient", () => ({ quickComplete: (...a: any[]) => (hoisted.quick as any)(...a) }));
vi.mock("../stepHandler", () => ({ isBackOutRequest: vi.fn(async () => false), isQuestionOrOther: vi.fn(async () => false), answerMidFlow: vi.fn(async (_t: string, q: string) => `Answer. ${q}`) }));
vi.mock("../caregiverPastBookings", () => ({ visitDetailText: (s: any) => `VISIT ${s.id}` }));
vi.mock("../../config/appUrl", () => ({ getAppUrl: () => "https://app.test" }));
vi.mock("../../shiftHours", () => ({ submitShiftHoursAs: (...a: any[]) => (hoisted.submit as any)(...a), respondToCorrectionAs: (...a: any[]) => (hoisted.respond as any)(...a) }));

import {
  loadTimesheetsTab, unsubmittedText, pendingText, historyText, reportText, timesheetDetailText, unsubmittedDetailText, approvalNote,
  sendCaregiverTimesheets, resolveTimesheetRef, startSubmitHoursFlow, handleSubmitHoursFlowStep, takeTimeFix, applyTimeFix,
  startReviewCorrectionFlow, handleReviewCorrectionFlowStep, handleTimesheetsKeyword,
  EMPTY_UNSUBMITTED, EMPTY_PENDING, EMPTY_HISTORY, EMPTY_REPORT, dur, type TimesheetRow, type SubmitHoursFlowData,
} from "../caregiverTimesheets";
import { answerMidFlow, isQuestionOrOther } from "../stepHandler";

// 2:05:09 PM – 5:10:00 PM PDT on Sep 18, 2026 → 3:04:51 → $77.02 at $25/hr.
const IN = "2026-09-18T21:05:09.000Z", OUT = "2026-09-19T00:10:00.000Z";
const shift = (id: string, over: Record<string, unknown> = {}) => hoisted.docs.set(`shifts/${id}`, { caregiverId: "cg1", clientId: "fam1", clientName: "Basra Yousuf", date: "2026-09-18", startTime: "14:00", endTime: "17:00", rate: 25, status: "completed", startedAt: IN, completedAt: OUT, ...over });
const hours = (id: string, over: Record<string, unknown> = {}) => hoisted.docs.set(`shiftHours/${id}`, { caregiverId: "cg1", clientId: "fam1", clientName: "Basra Yousuf", appointmentId: id, shiftId: id, payRate: 25, submittedStartTime: IN, submittedEndTime: OUT, submittedTotalHours: 3.0808, basePay: 77.02, grossPay: 77.02, lineItems: [], submittedAt: "2026-09-19T00:12:00.000Z", status: "pending_client_review", autoApproveAt: "2026-09-20T00:12:00.000Z", ...over });
const session = () => ({ caregiverId: "cg1", ...(hoisted.docs.get("agent_sessions/+1") ?? {}) });

beforeEach(() => {
  hoisted.docs.clear(); hoisted.updates.length = 0; hoisted.sessionWrites.length = 0; hoisted.sent.length = 0;
  hoisted.quick.mockReset(); hoisted.quick.mockResolvedValue("NONE"); hoisted.submit.mockReset(); hoisted.submit.mockResolvedValue({ success: true }); hoisted.respond.mockReset(); hoisted.respond.mockResolvedValue({ success: true });
  hoisted.docs.set("agent_sessions/+1", { caregiverId: "cg1" });
});

describe("the tab — the page's reads and chips", () => {
  it("Unsubmitted = completed shifts with no shiftHours doc; Pending / History by status; corrections counted", async () => {
    shift("s1"); shift("s2"); shift("s3", { status: "scheduled" });
    hours("s2", { status: "correction_proposed" }); hours("h2", { status: "paid", appointmentId: "h2" }); hours("h3", { status: "requires_admin_review", appointmentId: "h3" });
    const tab = await loadTimesheetsTab("cg1");
    expect(tab.submittable.map((s) => s.id)).toEqual(["s1"]);
    expect(tab.pending.map((r) => r.id)).toEqual(["s2"]);
    expect(tab.history.map((r) => r.id).sort()).toEqual(["h2", "h3"]);
    expect(tab.corrections.map((r) => r.id)).toEqual(["s2"]);
  });
  it("Unsubmitted rows read like the card; the empty state is the page's", () => {
    expect(unsubmittedText([]).text).toBe(EMPTY_UNSUBMITTED);
    const r = unsubmittedText([{ id: "s1", clientName: "Basra Yousuf", date: "2026-09-18", startTime: "14:00", endTime: "17:00", rate: 25, startedAt: IN, completedAt: OUT, loggedManually: true }]);
    expect(r.text).toContain("Timesheets · Unsubmitted (1)");
    expect(r.text).toContain("Basra Yousuf · 1 shift");
    expect(r.text).toContain("1. Sep 18 · In 2:05:09 PM · Out 5:10:00 PM · 3:04:51 · Est. pay $77.02 · Card · Logged · Not submitted");
    expect(r.text).toContain("Want to submit one? Say submit and its number.");
    expect(r.items).toEqual([{ number: 1, kind: "shift", id: "s1" }]);
  });
  it("Pending rows carry the page's status labels; a correction says how to answer", () => {
    expect(pendingText([]).text).toBe(EMPTY_PENDING);
    const rows: TimesheetRow[] = [
      { id: "a", status: "pending_client_review", clientName: "B", submittedStartTime: IN, submittedEndTime: OUT, grossPay: 77.02 },
      { id: "b", status: "correction_proposed", clientName: "B", submittedStartTime: IN, submittedEndTime: OUT, grossPay: 77.02 },
      { id: "c", status: "payment_failed", clientName: "B", submittedStartTime: IN, submittedEndTime: OUT, grossPay: 77.02 },
    ];
    const r = pendingText(rows);
    expect(r.text).toContain("1. Sep 18 · 2:05:09 PM – 5:10:00 PM · 3:04:51 · $77.02 · Pending client review");
    expect(r.text).toContain("2. Sep 18 · 2:05:09 PM – 5:10:00 PM · 3:04:51 · $77.02 · Correction Received (say review 2 to answer it)");
    expect(r.text).toContain("· Awaiting Payment");
    expect(r.text).toContain("1 correction needs your answer, say review and its number.");
    expect(r.items.map((i) => i.id)).toEqual(["a", "b", "c"]);
  });
  it("History groups by month with the page's totals, badges Corrected, pages 5 at a time with MORE", () => {
    expect(historyText([]).text).toBe(EMPTY_HISTORY);
    const rows: TimesheetRow[] = [1, 2, 3, 4, 5, 6].map((n) => ({ id: `h${n}`, status: n === 1 ? "paid" : "approved", clientName: "B", submittedStartTime: `2026-09-${String(10 + n).padStart(2, "0")}T21:00:00.000Z`, submittedEndTime: `2026-09-${String(10 + n).padStart(2, "0")}T23:00:00.000Z`, grossPay: 50, resolvedBy: n === 2 ? "caregiver" : "client" }));
    rows.push({ id: "aug", status: "paid", clientName: "B", submittedStartTime: "2026-08-02T21:00:00.000Z", submittedEndTime: "2026-08-02T23:00:00.000Z", grossPay: 40 });
    const p1 = historyText(rows);
    expect(p1.text).toContain("Timesheets · History (7)");
    expect(p1.text).toContain("September 2026 · 6 shifts · $300.00\nB · 5 shifts\n1. Sep 16");
    expect(p1.text).toContain("1. Sep 16 · 2:00:00 PM – 4:00:00 PM · 2:00:00 · $50.00 · Approved"); // newest first
    expect(p1.text).toContain("· Corrected · Approved");
    expect(p1.shown).toBe(5); expect(p1.remaining).toBe(2);
    expect(p1.text).toContain("There are 2 older, just say more.");
    const p2 = historyText(rows, 5);
    expect(p2.text).toContain("Here are the next ones:");
    expect(p2.text).toContain("August 2026 · 1 shift · $40.00");
    expect(p2.items.map((i) => i.number)).toEqual([6, 7]);
    expect(p2.text).toContain("6. Sep 11 · 2:00:00 PM – 4:00:00 PM · 2:00:00 · $50.00 · Paid");
  });
  it("Report = the History chip's date filter + Shifts / Total hours / Total earnings; the page's empty line", () => {
    const rows: TimesheetRow[] = [
      { id: "a", status: "paid", submittedStartTime: "2026-09-10T21:00:00.000Z", submittedEndTime: "2026-09-10T23:30:00.000Z", grossPay: 62.5 },
      { id: "b", status: "paid", submittedStartTime: "2026-08-10T21:00:00.000Z", submittedEndTime: "2026-08-10T22:00:00.000Z", grossPay: 25 },
    ];
    expect(reportText(rows)).toContain("Report · All history\nShifts 2\nTotal hours 3:30:00\nTotal earnings $87.50");
    expect(reportText(rows)).toContain("https://app.test/care-provider/payments?tab=timesheets");
    expect(reportText(rows, { from: "2026-09-01", to: "2026-09-30" })).toContain("Shifts 1\nTotal hours 2:30:00\nTotal earnings $62.50");
    expect(reportText(rows, { from: "2026-01-01", to: "2026-01-31" })).toContain(EMPTY_REPORT);
  });
  it("a row's card: rate, clock in/out, charges with base + total, auto-approve, the correction timeline", () => {
    const t = timesheetDetailText({
      id: "a", status: "correction_proposed", clientName: "Basra Yousuf", payRate: 25, submittedStartTime: IN, submittedEndTime: OUT, basePay: 77.02, grossPay: 89.52,
      lineItems: [{ type: "custom", label: "Mileage", note: "20 miles", amount: 12.5 }],
      correctionHistory: [
        { by: "caregiver", action: "submitted", at: "2026-09-19T00:12:00.000Z", startTime: IN, endTime: OUT, hours: 3.0808, basePay: 77.02, grossPay: 89.52 },
        { by: "client", action: "proposed_correction", at: "2026-09-19T03:04:00.000Z", startTime: "2026-09-18T21:30:00.000Z", endTime: "2026-09-19T00:00:00.000Z", hours: 2.5, basePay: 62.5, grossPay: 75, lineItems: [{ type: "custom", label: "Mileage", amount: 12.5 }], note: "She left early" },
      ],
    }, 2);
    expect(t).toContain("Basra Yousuf · Sep 18 · Correction Received");
    expect(t).toContain("Rate $25/hr");
    expect(t).toContain("Clock in / out Sep 18, 2:05:09 PM – Sep 18, 5:10:00 PM");
    expect(t).toContain("Base pay $77.02\nMileage · 20 miles +$12.50\nTotal $89.52");
    expect(t).toContain("History\n• Submitted by care provider — Sep 18, 5:12 PM · 2:05 PM – 5:10 PM · 3:04:51 · $25/hr · Base pay $77.02 · Mileage +$12.50 · Total $89.52");
    expect(t).toContain("• Client proposed correction — Sep 18, 8:04 PM · 2:30 PM – 5:00 PM · 2:30:00 · $25/hr · Base pay $62.50 · Mileage +$12.50 · Total $75.00 · \"She left early\"");
    expect(t.endsWith("Want to answer this correction? Say review 2 and we'll go through it.")).toBe(true);
    const p = timesheetDetailText({ id: "b", status: "pending_client_review", clientName: "B", payRate: 25, submittedStartTime: IN, submittedEndTime: OUT, grossPay: 77.02, autoApproveAt: "2026-09-20T00:12:00.000Z" });
    expect(p).toContain("Gross pay $77.02\nAuto-approves Sep 19, 5:12 PM");
    const q = timesheetDetailText({ id: "c", status: "pending_client_review", clientName: "B", payRate: 25, submittedStartTime: IN, submittedEndTime: OUT, grossPay: 77.02, autoApproveAt: null,
      correctionHistory: [{ by: "caregiver", action: "submitted", at: "2026-09-19T00:12:00.000Z", startTime: IN, endTime: OUT, hours: 3.08 }] });
    expect(q).toContain("Auto-approves No — needs the family's approval");
    expect(q).not.toContain("History"); // the page hides a timeline that only has the submission itself
    // The expanded Unsubmitted card.
    const u = unsubmittedDetailText({ id: "s1", clientName: "Basra Yousuf", date: "2026-09-18", startTime: "14:00", endTime: "17:00", rate: 25, startedAt: IN, completedAt: OUT, careRecipients: [{ name: "H M" }, { name: "A M" }] }, 1);
    expect(u).toBe([
      "Basra Yousuf · Sep 18 · Not submitted",
      "Rate $25/hr",
      "Scheduled Sep 18 · 2:00:00 PM–5:00:00 PM",
      "Clock in Sep 18, 2:05:09 PM",
      "Clock out Sep 18, 5:10:00 PM",
      "Duration 3:04:51",
      "Est. pay $77.02",
      "Recipients H M, A M",
      "",
      "Want to submit these hours? Say submit 1. Or say view 1 to see the visit.",
    ].join("\n"));
  });
  it("sends a chip and stores the numbered list; MORE pages History from the stored offset", async () => {
    shift("s1");
    const r = await sendCaregiverTimesheets("+1", "chat", "cg1", "unsubmitted");
    expect(r.unsubmittedCount).toBe(1); expect(r.correctionsWaiting).toBe(0);
    const list = hoisted.docs.get("agent_sessions/+1").lastTimesheetList;
    expect(list.chip).toBe("unsubmitted"); expect(list.items).toEqual([{ number: 1, kind: "shift", id: "s1" }]);
    expect(resolveTimesheetRef(session(), { number: 1 })).toEqual({ number: 1, kind: "shift", id: "s1" });
    expect(resolveTimesheetRef(session(), { number: 9 })).toBeNull();
  });
});

describe("Submit hours worked — the modal as a flow", () => {
  // Live 2026-11-20: a visit finished two days late recorded "38:54:47 · $972.83" and the submit failed with
  // "A visit cannot exceed 24 hours", dropping the flow. Now she is asked what time she really finished.
  it("a clock-out days after the visit asks for the real finish time instead of showing 38 hours of pay; the time she gives replaces it", async () => {
    shift("late", { startedAt: IN, completedAt: "2026-09-20T04:30:00.000Z" }); // ~31 h after clock-in
    const r = await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "late" });
    expect(r.started).toBe(true);
    expect(hoisted.sessionWrites[0].submitHoursFlowStep).toBe("sh_endtime");
    expect(hoisted.sent[0]).toContain("What time did you actually finish on Sep 18?");
    expect(hoisted.sent[0]).not.toContain("Base pay");
    hoisted.quick.mockResolvedValueOnce("17:10");
    await handleSubmitHoursFlowStep("+1", "chat", "I left at 5:10 pm", session() as never);
    const w = hoisted.docs.get("agent_sessions/+1");
    expect(w.submitHoursFlowStep).toBe("sh_items");
    expect(w.submitHoursFlowData.endIso).toBe(OUT);
    expect(hoisted.sent.at(-1)).toContain("Base pay (3:04:51 @ $25/hr) $77.02");
  });
  it("a finish time before the clock-in is refused and re-asked; cancel leaves it under Unsubmitted", async () => {
    shift("late", { startedAt: IN, completedAt: "2026-09-20T04:30:00.000Z" });
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "late" });
    hoisted.quick.mockResolvedValueOnce("NONE");
    await handleSubmitHoursFlowStep("+1", "chat", "no idea", session() as never);
    expect(hoisted.sent.at(-1)).toMatch(/^Sorry, I'm not sure I followed\./);
    await handleSubmitHoursFlowStep("+1", "chat", "CANCEL", session() as never);
    expect(hoisted.sent.at(-1)).toMatch(/didn't submit anything/);
  });
  it("a charge named in the message that starts the flow is kept — only 'anything else?' is asked", async () => {
    shift("s1");
    hoisted.quick.mockResolvedValueOnce('{"label":"Supplies","amount":12.5,"note":"groceries"}');
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1", charges: ["supplies 12.50 - groceries"] });
    const w = hoisted.sessionWrites.at(-1);
    expect(w.submitHoursFlowStep).toBe("sh_items");
    expect(w.submitHoursFlowData.items).toEqual([{ type: "custom", label: "Supplies", amount: 12.5, note: "groceries" }]);
    expect(hoisted.sent.at(-1)).toContain("Added Supplies · $12.50. Anything else to add?");
    expect(hoisted.sent.at(-1)).not.toContain("Any additional charges, like overtime");
  });
  it("starts with the modal (clock in/out from the visit, duration, base pay) and asks for additional charges", async () => {
    shift("s1");
    const r = await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" });
    expect(r.started).toBe(true);
    expect(hoisted.sent[0]).toBe([
      "Submit hours worked — Basra Yousuf · Sep 18",
      "Clock in 2:05:09 PM, Sep 18",
      "Clock out 5:10:00 PM, Sep 18",
      "Duration 3:04:51",
      "Base pay (3:04:51 @ $25/hr) $77.02",
      "",
      "Any additional charges, like overtime, mileage or supplies? Tell me one with the amount, for example mileage 12.50, and add a note after a dash if you like. If none, just say no.",
    ].join("\n"));
    const w = hoisted.sessionWrites[0];
    expect(w.submitHoursFlowStep).toBe("sh_items");
    expect(w.submitHoursFlowData.startIso).toBe(IN); expect(w.submitHoursFlowData.endIso).toBe(OUT);
    expect(w.submitHoursFlowData.rate).toBe(25); expect(w.submitHoursFlowData.items).toEqual([]);
  });
  it("refuses a visit that already has hours (and says where it is), and a visit that isn't completed", async () => {
    shift("s1"); hours("s1", { status: "paid" });
    expect((await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" })).reason).toBe("already_submitted");
    expect(hoisted.sent[0]).toBe("Those hours were already submitted, they're Paid. Say pending or history and I'll show you.");
    shift("s2", { status: "in-progress" });
    expect((await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s2" })).reason).toBe("not_completed");
  });
  it("NONE → the recap with the page's 24-hour note → SUBMIT runs the site's server function and texts the page's toast", async () => {
    shift("s1");
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" });
    await handleSubmitHoursFlowStep("+1", "chat", "none", session() as never);
    expect(hoisted.sent.at(-1)).toBe([
      "Submit hours worked — Basra Yousuf · Sep 18",
      "Base pay (3:04:51 @ $25/hr) $77.02",
      "",
      "Payment method: Card. Client has 24 hours to approve or propose a correction. After that, hours auto-approve and Stripe processes payment.",
      "",
      "Want me to submit this?",
    ].join("\n"));
    await handleSubmitHoursFlowStep("+1", "chat", "SUBMIT", session() as never);
    expect(hoisted.submit).toHaveBeenCalledWith("cg1", { shiftId: "s1", startTime: IN, endTime: OUT, lineItems: [] });
    expect(hoisted.sent.at(-1)).toBe("Submitted! I'll let you know when the family approves them.");
    expect(hoisted.docs.get("agent_sessions/+1").submitHoursFlowStep).toBe("__delete__");
  });
  it("SUBMIT failure: the callable's own message is texted (the page's toast); a raw server error is NOT — a plain line instead (live 2026-10-07: '6 ALREADY_EXISTS: Document already exists: projects/…' reached the phone)", async () => {
    shift("s1");
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" });
    await handleSubmitHoursFlowStep("+1", "chat", "none", session() as never);
    const raw: any = new Error("6 ALREADY_EXISTS: Document already exists: projects/x/databases/(default)/documents/billingApprovalOutbox/s1:approval-request:v1");
    raw.code = 6;
    hoisted.submit.mockRejectedValueOnce(raw);
    await handleSubmitHoursFlowStep("+1", "chat", "SUBMIT", session() as never);
    expect(hoisted.sent.at(-1)).toBe("I couldn't submit those hours just now. Give it another try in a minute, or submit them from your Timesheets page.");
    expect(hoisted.sent.at(-1)).not.toContain("ALREADY_EXISTS");

    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" });
    await handleSubmitHoursFlowStep("+1", "chat", "none", session() as never);
    const https: any = new Error("Different hours were already submitted for this shift");
    https.code = "already-exists";
    hoisted.submit.mockRejectedValueOnce(https);
    await handleSubmitHoursFlowStep("+1", "chat", "SUBMIT", session() as never);
    expect(hoisted.sent.at(-1)).toBe("Different hours were already submitted for this shift");
  });

  it("a charge is parsed, confirmed, and listed with base + total and the extra-charges note; validation uses the modal's words", async () => {
    shift("s1");
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" });
    hoisted.quick.mockResolvedValueOnce('{"start":null,"end":null,"bare":null,"which":null,"change":false}'); // the time-correction check runs first
    hoisted.quick.mockResolvedValueOnce('{"label": "Mileage", "amount": 12.5, "note": "20 miles"}');
    await handleSubmitHoursFlowStep("+1", "chat", "mileage 12.50 - 20 miles", session() as never);
    expect(hoisted.sent.at(-1)).toBe("Added Mileage · $12.50. Anything else to add? If not, just say no.");
    hoisted.quick.mockResolvedValueOnce('{"start":null,"end":null,"bare":null,"which":null,"change":false}'); // the time-correction check runs first
    hoisted.quick.mockResolvedValueOnce('{"label": "Supplies", "amount": null, "note": null}');
    await handleSubmitHoursFlowStep("+1", "chat", "supplies", session() as never);
    expect(hoisted.sent.at(-1)).toContain("Please enter an amount for each additional charge.");
    hoisted.quick.mockResolvedValueOnce('{"start":null,"end":null,"bare":null,"which":null,"change":false}'); // the time-correction check runs first
    hoisted.quick.mockResolvedValueOnce('{"label": null, "amount": 5, "note": null}');
    await handleSubmitHoursFlowStep("+1", "chat", "5 dollars", session() as never);
    expect(hoisted.sent.at(-1)).toContain("Please enter a label for each Custom charge.");
    await handleSubmitHoursFlowStep("+1", "chat", "DONE", session() as never);
    expect(hoisted.sent.at(-1)).toContain("Base pay (3:04:51 @ $25/hr) $77.02\nMileage · 20 miles $12.50\nTotal $89.52");
    expect(hoisted.sent.at(-1)).toContain("Payment method: Card. The client needs to review and approve this manually — there's no automatic approval for submissions with extra charges.");
    await handleSubmitHoursFlowStep("+1", "chat", "yes", session() as never);
    expect(hoisted.submit).toHaveBeenCalledWith("cg1", { shiftId: "s1", startTime: IN, endTime: OUT, lineItems: [{ type: "custom", label: "Mileage", amount: 12.5, note: "20 miles" }] });
  });
  it("the payment note's reasons match the modal: off-schedule hours, totals over $500", () => {
    const base: SubmitHoursFlowData = { shiftId: "s", clientName: "B", date: "2026-09-18", startIso: IN, endIso: OUT, totalHours: 3.08, rate: 25, scheduledStartMs: Date.parse("2026-09-18T21:00:00.000Z"), scheduledEndMs: Date.parse("2026-09-19T00:00:00.000Z"), items: [] };
    expect(approvalNote(base)).toContain("Client has 24 hours to approve");
    expect(approvalNote({ ...base, scheduledEndMs: Date.parse("2026-09-18T23:00:00.000Z") })).toContain("no automatic approval for hours that don't match the scheduled time.");
    expect(approvalNote({ ...base, rate: 200 })).toContain("no automatic approval for totals over $500.");
  });
  it("CANCEL backs out without a write; a server refusal is texted like the page's error toast", async () => {
    shift("s1");
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" });
    await handleSubmitHoursFlowStep("+1", "chat", "cancel", session() as never);
    expect(hoisted.sent.at(-1)).toBe("No problem, I didn't submit anything. The visit still shows under Unsubmitted.");
    expect(hoisted.submit).not.toHaveBeenCalled();
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" });
    await handleSubmitHoursFlowStep("+1", "chat", "NONE", session() as never);
    hoisted.submit.mockRejectedValueOnce(new Error("Different hours were already submitted for this shift"));
    await handleSubmitHoursFlowStep("+1", "chat", "SUBMIT", session() as never);
    expect(hoisted.sent.at(-1)).toBe("Different hours were already submitted for this shift");
  });
});

describe("a real clock time said during Submit hours (live 2026-11-23, founders)", () => {
  const fix = (start: string | null, end: string | null) => hoisted.quick.mockResolvedValueOnce(JSON.stringify({ start, end, bare: null, which: null, change: true }));
  it("'submit but I finished 10;15am' starts the flow with that clock-out instead of the recorded one", async () => {
    shift("s1");
    fix(null, "17:30");
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1", times: "I finished 5;30pm" });
    const w = hoisted.sessionWrites.at(-1);
    expect(w.submitHoursFlowData.endIso).toBe("2026-09-19T00:30:00.000Z");
    expect(hoisted.sent.at(-1)).toMatch(/^Using the times you gave me\./);
    expect(hoisted.sent.at(-1)).toContain("Clock out 5:30:00 PM, Sep 18");
  });
  it("'my end time is wrong' on the charges question asks which time, instead of 'Please enter an amount'; the answer updates the hours and returns to the charges question", async () => {
    shift("s1");
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" });
    fix(null, null);
    await handleSubmitHoursFlowStep("+1", "chat", "Not but my end time is wrong", session() as never);
    expect(hoisted.docs.get("agent_sessions/+1").submitHoursFlowStep).toBe("sh_fixtime");
    expect(hoisted.sent.at(-1)).toMatch(/^What time did you actually start and finish\?/);
    expect(hoisted.sent.at(-1)).not.toContain("Please enter an amount");
    fix(null, "16:15");
    await handleSubmitHoursFlowStep("+1", "chat", "finished 4:15", session() as never);
    const w = hoisted.docs.get("agent_sessions/+1");
    expect(w.submitHoursFlowStep).toBe("sh_items");
    expect(hoisted.sent.at(-1)).toMatch(/^Updated\./);
    expect(hoisted.sent.at(-1)).toContain("Clock out 4:15:00 PM, Sep 18");
  });
  it("a time said on the final confirm updates the summary and keeps asking to submit", async () => {
    shift("s1");
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" });
    await handleSubmitHoursFlowStep("+1", "chat", "no", session() as never);
    expect(hoisted.docs.get("agent_sessions/+1").submitHoursFlowStep).toBe("sh_confirm");
    fix("14:30", "16:00");
    await handleSubmitHoursFlowStep("+1", "chat", "actually I worked 2:30 to 4", session() as never);
    expect(hoisted.docs.get("agent_sessions/+1").submitHoursFlowStep).toBe("sh_confirm");
    expect(hoisted.sent.at(-1)).toMatch(/^Updated\./);
    expect(hoisted.sent.at(-1)).toContain("Want me to submit this?");
  });
});

// Live 2026-12-12 (founders, two care providers): "Clock out 1:08pm", "Started 1:02pm and finished 1:10pm", "Finished at
// 1:10pm" were all dropped. The old check asked whether the message says the recorded time is WRONG; the backup model
// answered no to a plainly stated time. Any stated time now counts, at every step.
describe("stated clock times are never dropped (live 2026-12-12, founders)", () => {
  // Clock-in 1:04:52 PM, clock-out 1:07:29 PM PST, scheduled 1:00 – 1:15 PM, $15/hr.
  const visit = () => shift("s1", { date: "2026-12-12", startTime: "13:00", endTime: "13:15", rate: 15, startedAt: "2026-12-12T21:04:52.000Z", completedAt: "2026-12-12T21:07:29.000Z" });
  const reads = (o: Record<string, unknown>) => hoisted.quick.mockResolvedValueOnce("```json\n" + JSON.stringify({ start: null, end: null, bare: null, which: null, change: false, ...o }) + "\n```");
  const begin = async (times?: string) => startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1", ...(times ? { times } : {}) });
  const say = (text: string) => handleSubmitHoursFlowStep("+1", "chat", text, session() as never);
  const state = () => { const s = hoisted.docs.get("agent_sessions/+1"); return { step: s.submitHoursFlowStep, data: s.submitHoursFlowData }; };

  it("a stated time is used even when the model does not call it a correction; with no AM / PM it is the reading nearest the recorded time", async () => {
    visit();
    reads({ end: "1:08" });
    await begin("I ended 1:08");
    expect(state().data.endIso).toBe("2026-12-12T21:08:00.000Z");
    reads({ start: "1:02 PM", end: "1:10 PM" });
    await say("Started 1:02pm and finished 1:10pm");
    expect(state().step).toBe("sh_items");
    expect(state().data.startIso).toBe("2026-12-12T21:02:00.000Z"); expect(state().data.endIso).toBe("2026-12-12T21:10:00.000Z");
    expect(hoisted.sent.at(-1)).toContain("Duration 0:08:00");
    reads({ start: "1 PM", end: "1:10 p.m." }); // the model sometimes leaves the minutes off
    await say("I started at 1pm and finished at 1:10pm");
    expect(hoisted.sent.at(-1)).toContain("Duration 0:10:00");
  });
  it("'can you update the clock out time' at the confirm asks for that one, and a bare time answers it", async () => {
    visit();
    await begin(); await say("no");
    reads({ which: "end", change: true });
    await say("Can you update the clock out time");
    expect(hoisted.sent.at(-1)).toMatch(/^What time did you actually finish\?/);
    reads({ bare: "1:10 PM" });
    await say("1:10pm");
    expect(state().step).toBe("sh_confirm");
    expect(hoisted.sent.at(-1)).toMatch(/^Updated\. That's 1:04 PM to 1:10 PM\./);
    // Changed hours need the family's approval by hand, so the text must not promise the 24-hour one.
    expect(hoisted.sent.at(-1)).toContain("no automatic approval for hours changed from what was recorded at the visit.");
  });
  it("a bare time that could be either is asked about once, and the answer uses it", async () => {
    visit();
    await begin();
    reads({ bare: "1:02 PM" });
    await say("1:02pm");
    expect(hoisted.sent.at(-1)).toBe("Is 1:02 PM when you started or when you finished?");
    reads({ which: "start" });
    await say("when I started");
    expect(state().step).toBe("sh_items"); expect(state().data.startIso).toBe("2026-12-12T21:02:00.000Z");
    expect(state().data.bareTime).toBeUndefined();
  });
  it("a finish before the recorded clock-in is not a 24-hour visit: it is kept and the start is asked", async () => {
    visit();
    await begin();
    reads({ end: "1:00 PM" });
    await say("finished at 1pm");
    expect(hoisted.sent.at(-1)).toMatch(/^Got it, you finished at 1:00 PM\. What time did you actually start\?/);
    expect(state().data.totalHours).toBeLessThan(1);
    reads({ bare: "12:30" });
    await say("12:30");
    expect(state().data.startIso).toBe("2026-12-12T20:30:00.000Z"); expect(state().data.endIso).toBe("2026-12-12T21:00:00.000Z");
    expect(state().data.stated).toBeUndefined();
  });
  it("a start after the recorded clock-out is kept and the finish is asked", async () => {
    visit();
    await begin();
    reads({ start: "1:15 PM" });
    await say("started 1:15");
    expect(hoisted.sent.at(-1)).toMatch(/^Got it, you started at 1:15 PM\. What time did you actually finish\?/);
    reads({ end: "1:40 PM" });
    await say("finished 1:40");
    expect(state().data.startIso).toBe("2026-12-12T21:15:00.000Z"); expect(state().data.endIso).toBe("2026-12-12T21:40:00.000Z");
  });
  it("a finish that hasn't happened yet is asked again (the server refuses it at submit)", () => {
    const d: SubmitHoursFlowData = { shiftId: "s1", clientName: "B", date: "2026-12-12", startIso: "2026-12-12T21:04:52.000Z", endIso: "2026-12-12T21:07:29.000Z", totalHours: 0.04, rate: 15, scheduledStartMs: null, scheduledEndMs: null, items: [] };
    const r = takeTimeFix(d, { start: null, end: "15:00", bare: null, which: "end" }, Date.parse("2026-12-12T21:16:00.000Z"));
    expect("ask" in r && r.ask).toMatch(/^3:00 PM hasn't happened yet\. What time did you actually finish\?/);
  });
  it("a finish after midnight still works", () => {
    const d: SubmitHoursFlowData = { shiftId: "s1", clientName: "B", date: "2026-12-11", startIso: "2026-12-12T06:00:00.000Z", endIso: "2026-12-12T07:30:00.000Z", totalHours: 1.5, rate: 15, scheduledStartMs: Date.parse("2026-12-12T06:00:00.000Z"), scheduledEndMs: Date.parse("2026-12-12T08:00:00.000Z"), items: [] };
    expect(applyTimeFix(d, { end: "00:30" })?.endIso).toBe("2026-12-12T08:30:00.000Z");
  });
  it("a message that is neither a time nor a charge never moves on to the confirm", async () => {
    visit();
    await begin();
    reads({}); hoisted.quick.mockResolvedValueOnce("OTHER");
    await say("the weather was nice");
    expect(state().step).toBe("sh_items");
  });
});

describe("Review correction — the modal as a flow", () => {
  const correction = () => hours("a1", {
    status: "correction_proposed", proposedStartTime: "2026-09-18T21:30:00.000Z", proposedEndTime: "2026-09-19T00:00:00.000Z", proposedTotalHours: 2.5,
    proposedLineItems: [{ type: "custom", label: "Mileage", note: "", amount: 12.5 }], proposedGrossPay: 75, proposalReason: "She left early",
  });
  it("only a Correction Received row opens; it texts what the family proposed and the two buttons", async () => {
    hours("ok", { status: "pending_client_review" });
    expect((await startReviewCorrectionFlow("+1", "chat", session() as never, { caregiverId: "cg1", appointmentId: "ok" })).reason).toBe("not_correction");
    expect(hoisted.sent.at(-1)).toBe("That timesheet is Pending client review — Review & Respond is only for a correction the family sent.");
    correction();
    const r = await startReviewCorrectionFlow("+1", "chat", session() as never, { caregiverId: "cg1", appointmentId: "a1" });
    expect(r.started).toBe(true);
    expect(hoisted.sent.at(-1)).toBe([
      "Review correction — Basra Yousuf",
      "Client proposed: 2:30:00 PM – 5:00:00 PM · 2:30:00",
      "$25/hr · Base pay $62.50",
      "Mileage +$12.50",
      "Total $75.00",
      "\"She left early\"",
      "",
      "Do you want to accept $75.00, or send a counter?",
    ].join("\n"));
  });
  it("ACCEPT runs the site's accept write and texts the page's toast", async () => {
    correction();
    await startReviewCorrectionFlow("+1", "chat", session() as never, { caregiverId: "cg1", appointmentId: "a1" });
    await handleReviewCorrectionFlowStep("+1", "chat", "accept", session() as never);
    expect(hoisted.respond).toHaveBeenCalledWith("cg1", { appointmentId: "a1", action: "accept" });
    expect(hoisted.sent.at(-1)).toBe("Done, the correction is accepted.");
  });
  it("a counter that already names the end ('counter: I stayed until 5:30 PM') is kept — only the start is asked, and the end is not asked again", async () => {
    correction();
    await startReviewCorrectionFlow("+1", "chat", session() as never, { caregiverId: "cg1", appointmentId: "a1" });
    hoisted.quick.mockResolvedValueOnce("COUNTER").mockResolvedValueOnce('{"start":null,"end":"17:30"}');
    await handleReviewCorrectionFlowStep("+1", "chat", "counter: I stayed until 5:30 PM", session() as never);
    expect(hoisted.sent.at(-1)).toBe("What start time are you countering with? If 2:30 PM is right, just say keep.");
    expect(hoisted.docs.get("agent_sessions/+1").reviewCorrectionFlowStep).toBe("rc_start");
    expect(hoisted.docs.get("agent_sessions/+1").reviewCorrectionFlowData.counterEnd).toBeTruthy();
    await handleReviewCorrectionFlowStep("+1", "chat", "KEEP", session() as never);
    expect(hoisted.sent.at(-1)).not.toContain("And the end time?");
    expect(hoisted.sent.at(-1)).toContain("Additional charges");
  });
  it("COUNTER asks start (KEEP), end, the charge amounts, a note, then SEND runs the counter write with the modal's payload", async () => {
    correction();
    await startReviewCorrectionFlow("+1", "chat", session() as never, { caregiverId: "cg1", appointmentId: "a1" });
    await handleReviewCorrectionFlowStep("+1", "chat", "counter", session() as never);
    expect(hoisted.sent.at(-1)).toBe("What start time are you countering with? If 2:30 PM is right, just say keep.");
    await handleReviewCorrectionFlowStep("+1", "chat", "KEEP", session() as never);
    expect(hoisted.sent.at(-1)).toBe("And the end time? If 5:00 PM is right, just say keep.");
    hoisted.quick.mockResolvedValueOnce("14:00");
    await handleReviewCorrectionFlowStep("+1", "chat", "2pm", session() as never);
    expect(hoisted.sent.at(-1)).toBe("The end has to be after the start (2:30 PM). And the end time? If 5:00 PM is right, just say keep.");
    hoisted.quick.mockResolvedValueOnce("17:10");
    await handleReviewCorrectionFlowStep("+1", "chat", "5:10 pm", session() as never);
    expect(hoisted.sent.at(-1)).toBe("Additional charges: Mileage $12.50. Want to change any amount? Tell me which and the new amount, like mileage 10. If they're right, just say keep.");
    hoisted.quick.mockResolvedValueOnce('{"1": 10}');
    await handleReviewCorrectionFlowStep("+1", "chat", "mileage 10", session() as never);
    expect(hoisted.sent.at(-1)).toBe("Want to add a note for the family on why you disagree? If not, just say no.");
    hoisted.quick.mockResolvedValueOnce("NOTE");
    await handleReviewCorrectionFlowStep("+1", "chat", "I stayed until she was settled", session() as never);
    expect(hoisted.sent.at(-1)).toBe([
      "Your counter — Basra Yousuf",
      "2:30:00 PM – 5:10:00 PM · 2:40:00",
      "$25/hr · Base pay $66.67",
      "Mileage +$10.00",
      "Your total $76.67",
      "Note: \"I stayed until she was settled\"",
      "",
      "Want me to send this counter to the family?",
    ].join("\n"));
    await handleReviewCorrectionFlowStep("+1", "chat", "SEND", session() as never);
    expect(hoisted.respond).toHaveBeenCalledWith("cg1", {
      appointmentId: "a1", action: "counter_propose",
      counterStartTime: "2026-09-18T21:30:00.000Z", counterEndTime: "2026-09-19T00:10:00.000Z",
      counterNote: "I stayed until she was settled",
      counterLineItems: [{ type: "custom", label: "Mileage", note: "", amount: 10 }],
    });
    expect(hoisted.sent.at(-1)).toBe("Sent. I'll let you know when the family answers.");
  });
  it("CANCEL leaves the correction waiting", async () => {
    correction();
    await startReviewCorrectionFlow("+1", "chat", session() as never, { caregiverId: "cg1", appointmentId: "a1" });
    await handleReviewCorrectionFlowStep("+1", "chat", "cancel", session() as never);
    expect(hoisted.sent.at(-1)).toBe("No problem, I didn't send anything. The correction is still waiting for your answer under Pending.");
    expect(hoisted.respond).not.toHaveBeenCalled();
  });
});

describe("keywords — TIMESHEETS · PENDING · HISTORY · REPORT · SUBMIT n · REVIEW n · DETAILS n · VIEW n", () => {
  it("TIMESHEETS / PENDING / HISTORY text the chips; a bare SUBMIT with one unsubmitted visit opens its modal; several ask which", async () => {
    shift("s1");
    expect(await handleTimesheetsKeyword("+1", "chat", "cg1", "timesheets", session())).toBe("handled");
    expect(hoisted.sent.at(-1)).toContain("Timesheets · Unsubmitted (1)");
    expect(await handleTimesheetsKeyword("+1", "chat", "cg1", "PENDING", session())).toBe("handled");
    expect(hoisted.sent.at(-1)).toBe(EMPTY_PENDING);
    expect(await handleTimesheetsKeyword("+1", "chat", "cg1", "history", session())).toBe("handled");
    expect(hoisted.sent.at(-1)).toBe(EMPTY_HISTORY);
    expect(await handleTimesheetsKeyword("+1", "chat", "cg1", "SUBMIT", session())).toBe("handled");
    expect(hoisted.sent.at(-1)).toContain("Submit hours worked — Basra Yousuf · Sep 18");
    shift("s2", { date: "2026-09-19", startedAt: "2026-09-19T21:00:00.000Z", completedAt: "2026-09-20T00:00:00.000Z" });
    await handleTimesheetsKeyword("+1", "chat", "cg1", "submit", session());
    expect(hoisted.sent.at(-1)).toBe("Which one? Say submit and the visit's number.");
    expect(await handleTimesheetsKeyword("+1", "chat", "cg1", "SUBMIT 2", session())).toBe("handled");
    expect(hoisted.sent.at(-1)).toContain("Submit hours worked");
    expect(await handleTimesheetsKeyword("+1", "chat", "cg1", "hello", session())).toBe("passthrough");
  });
  it("REVIEW n / DETAILS n / VIEW n resolve from the last list only while it is the latest; REPORT parses a range", async () => {
    hours("a1", { status: "correction_proposed", proposedStartTime: "2026-09-18T21:30:00.000Z", proposedEndTime: "2026-09-19T00:00:00.000Z", proposedTotalHours: 2.5, proposedGrossPay: 62.5, proposedLineItems: [] });
    await handleTimesheetsKeyword("+1", "chat", "cg1", "pending", session());
    expect(await handleTimesheetsKeyword("+1", "chat", "cg1", "DETAILS 1", session())).toBe("handled");
    expect(hoisted.sent.at(-1)).toContain("Basra Yousuf · Sep 18 · Correction Received");
    expect(await handleTimesheetsKeyword("+1", "chat", "cg1", "VIEW 1", session())).toBe("handled");
    expect(hoisted.sent.at(-1)).toBe("I couldn't find that visit."); // no shifts doc in this fixture — the "View shift" modal's own line
    expect(await handleTimesheetsKeyword("+1", "chat", "cg1", "REVIEW 1", session())).toBe("handled");
    expect(hoisted.sent.at(-1)).toContain("Review correction — Basra Yousuf");
    // A newer numbered list from another page owns DETAILS n.
    const s = { ...session(), lastCalendarList: { at: "2099-01-01T00:00:00.000Z", items: [] } };
    expect(await handleTimesheetsKeyword("+1", "chat", "cg1", "DETAILS 1", s)).toBe("passthrough");
    hoisted.quick.mockResolvedValueOnce('{"from": "2026-09-01", "to": "2026-09-30"}');
    expect(await handleTimesheetsKeyword("+1", "chat", "cg1", "REPORT Sep 1 to Sep 30", session())).toBe("handled");
    expect(hoisted.sent.at(-1)).toContain("Report · Sep 1 – Sep 30");
    expect(dur(1.5)).toBe("1:30:00");
  });
});

// Founder 2026-10-11: a mid-flow question is answered FROM the modal on the screen + how every figure is worked out.
describe("mid-flow questions are briefed with the modal and the money facts", () => {
  const correction = () => hours("a1", {
    status: "correction_proposed", proposedStartTime: "2026-09-18T21:30:00.000Z", proposedEndTime: "2026-09-19T00:00:00.000Z", proposedTotalHours: 2.5,
    proposedLineItems: [{ type: "custom", label: "Mileage", note: "", amount: 12.5 }], proposedGrossPay: 75, proposalReason: "She left early",
  });
  const lastFacts = () => String(vi.mocked(answerMidFlow).mock.calls.at(-1)![2]?.facts ?? "");
  it('a bare "no" to "Anything else to add? If not, just say no" moves to the confirm — it is never read as a back-out', async () => {
    shift("s1");
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" });
    hoisted.quick.mockResolvedValueOnce('{"start":null,"end":null,"bare":null,"which":null,"change":false}'); // the time-correction check runs first
    hoisted.quick.mockResolvedValueOnce('{"label":"Supplies","amount":12.5}');
    await handleSubmitHoursFlowStep("+1", "chat", "supplies 12.50", session() as never);
    const { isBackOutRequest } = await import("../stepHandler");
    vi.mocked(isBackOutRequest).mockResolvedValue(true); // a back-out classifier that misreads the "no"
    try {
      await handleSubmitHoursFlowStep("+1", "chat", "no", session() as never);
    } finally { vi.mocked(isBackOutRequest).mockResolvedValue(false); }
    expect(hoisted.docs.get("agent_sessions/+1").submitHoursFlowStep).toBe("sh_confirm");
    expect(hoisted.sent.at(-1)).not.toContain("I didn't submit anything");
  });
  it("Submit hours: a later charge turn and the SUBMIT confirm carry the summary so far, the payment note and the money rules", async () => {
    shift("s1");
    await startSubmitHoursFlow("+1", "chat", session() as never, { caregiverId: "cg1", shiftId: "s1" });
    hoisted.quick.mockResolvedValueOnce('{"start":null,"end":null,"bare":null,"which":null,"change":false}'); // the time-correction check runs first
    hoisted.quick.mockResolvedValueOnce('{"label":"Mileage","amount":12.5,"note":"20 miles"}');
    await handleSubmitHoursFlowStep("+1", "chat", "Mileage 12.50 - 20 miles", session() as never);
    expect(hoisted.sent.at(-1)).toBe("Added Mileage · $12.50. Anything else to add? If not, just say no.");
    // a question on the "Another charge?" turn: the parser fails, the question check says yes
    hoisted.quick.mockResolvedValueOnce('{"start":null,"end":null,"bare":null,"which":null,"change":false}'); // the time-correction check runs first
    hoisted.quick.mockResolvedValueOnce("not json");
    vi.mocked(isQuestionOrOther).mockResolvedValueOnce(true);
    await handleSubmitHoursFlowStep("+1", "chat", "is the mileage taxed?", session() as never);
    expect(hoisted.sent.at(-1)).toBe("Answer. Added Mileage · $12.50. Anything else to add? If not, just say no.");
    expect(lastFacts()).toContain("Submit hours worked — Basra Yousuf · Sep 18");
    expect(lastFacts()).toContain("Base pay (3:04:51 @ $25/hr) $77.02");
    expect(lastFacts()).toContain("Mileage · 20 miles $12.50");
    expect(lastFacts()).toContain("Total $89.52");
    expect(lastFacts()).toContain("Payment method: Card.");
    expect(lastFacts()).toContain("Nothing is submitted until the care provider says yes");
    expect(lastFacts()).toContain("Base pay = the time between the start and end shown × the hourly rate");
    expect(hoisted.docs.get("agent_sessions/+1").submitHoursFlowStep).toBe("sh_items");
    // the confirm step
    await handleSubmitHoursFlowStep("+1", "chat", "DONE", session() as never);
    hoisted.quick.mockResolvedValueOnce("OTHER");
    vi.mocked(isQuestionOrOther).mockResolvedValueOnce(true);
    await handleSubmitHoursFlowStep("+1", "chat", "why does it need manual approval?", session() as never);
    expect(hoisted.sent.at(-1)).toMatch(/^Answer\. Submit hours worked — Basra Yousuf/);
    expect(lastFacts()).toContain("no automatic approval for submissions with extra charges");
    expect(lastFacts()).toContain("The family's card is billed that total plus RosalyCares' service fee");
    expect(hoisted.submit).not.toHaveBeenCalled();
  });
  it("Review correction: the ACCEPT/COUNTER choice and the counter's start/end/charges turns carry the family's proposal and what each reply does", async () => {
    correction();
    await startReviewCorrectionFlow("+1", "chat", session() as never, { caregiverId: "cg1", appointmentId: "a1" });
    hoisted.quick.mockResolvedValueOnce("OTHER");
    vi.mocked(isQuestionOrOther).mockResolvedValueOnce(true);
    await handleReviewCorrectionFlowStep("+1", "chat", "Is the base correct", session() as never);
    expect(hoisted.sent.at(-1)).toMatch(/^Answer\. Review correction — Basra Yousuf/);
    expect(lastFacts()).toContain("Client proposed: 2:30:00 PM – 5:00:00 PM · 2:30:00");
    expect(lastFacts()).toContain("$25/hr · Base pay $62.50");
    expect(lastFacts()).toContain("\"She left early\"");
    expect(lastFacts()).toContain("ACCEPT accepts the family's corrected hours and total as proposed. COUNTER sends different hours");
    expect(lastFacts()).toContain("Base pay = the time between the start and end shown × the hourly rate");
    expect(hoisted.respond).not.toHaveBeenCalled();
    await handleReviewCorrectionFlowStep("+1", "chat", "counter", session() as never);
    vi.mocked(isQuestionOrOther).mockResolvedValueOnce(true);
    await handleReviewCorrectionFlowStep("+1", "chat", "what did she propose for the start?", session() as never);
    expect(hoisted.sent.at(-1)).toBe("Answer. What start time are you countering with? If 2:30 PM is right, just say keep.");
    expect(lastFacts()).toContain("Client proposed: 2:30:00 PM – 5:00:00 PM · 2:30:00");
    await handleReviewCorrectionFlowStep("+1", "chat", "KEEP", session() as never);
    vi.mocked(isQuestionOrOther).mockResolvedValueOnce(true);
    await handleReviewCorrectionFlowStep("+1", "chat", "and the end?", session() as never);
    expect(hoisted.sent.at(-1)).toBe("Answer. And the end time? If 5:00 PM is right, just say keep.");
    expect(lastFacts()).toContain("Counter start chosen so far: 2:30 PM.");
    await handleReviewCorrectionFlowStep("+1", "chat", "KEEP", session() as never);
    vi.mocked(isQuestionOrOther).mockResolvedValueOnce(true);
    await handleReviewCorrectionFlowStep("+1", "chat", "can I add supplies?", session() as never);
    expect(hoisted.sent.at(-1)).toMatch(/^Answer\. Additional charges: Mileage \$12\.50\./);
    expect(lastFacts()).toContain("Only the amounts of the existing additional charges can change on a counter");
  });
  it("the counter note step: a question is answered and the note re-asked — it never becomes the note the family reads", async () => {
    correction();
    await startReviewCorrectionFlow("+1", "chat", session() as never, { caregiverId: "cg1", appointmentId: "a1" });
    await handleReviewCorrectionFlowStep("+1", "chat", "counter", session() as never);
    await handleReviewCorrectionFlowStep("+1", "chat", "KEEP", session() as never);
    await handleReviewCorrectionFlowStep("+1", "chat", "KEEP", session() as never);
    await handleReviewCorrectionFlowStep("+1", "chat", "KEEP", session() as never);
    expect(hoisted.sent.at(-1)).toBe("Want to add a note for the family on why you disagree? If not, just say no.");
    hoisted.quick.mockResolvedValueOnce("QUESTION");
    await handleReviewCorrectionFlowStep("+1", "chat", "does the family see this note?", session() as never);
    expect(hoisted.sent.at(-1)).toBe("Answer. Want to add a note for the family on why you disagree? If not, just say no.");
    expect(lastFacts()).toContain("The note goes to the family with the counter, in the care provider's own words.");
    expect(hoisted.docs.get("agent_sessions/+1").reviewCorrectionFlowStep).toBe("rc_note");
    expect(hoisted.docs.get("agent_sessions/+1").reviewCorrectionFlowData.note).toBeUndefined();
    // the real note still lands — even when it pushes back on the family's correction (live 2026-11-22: it was echoed back
    // as "you can add: …" and the NEXT text became the note)
    hoisted.quick.mockResolvedValueOnce("NOTE");
    await handleReviewCorrectionFlowStep("+1", "chat", "I stayed until she was settled", session() as never);
    expect(hoisted.sent.at(-1)).toContain("Note: \"I stayed until she was settled\"");
  });
});

describe("pickSubmittableFromText — the visit named in their own words (live 2026-12-03: 'Submit dec 3 but …')", () => {
  it("picks the listed visit the model names; NONE, a bad number or a single visit picks nothing", async () => {
    const { pickSubmittableFromText } = await import("../caregiverTimesheets");
    const rows = [{ id: "a", date: "2026-12-03", startTime: "14:30", endTime: "15:30", clientName: "Hamse Client" }, { id: "b", date: "2026-12-01", startTime: "11:00", endTime: "13:00", clientName: "Hamse Client" }];
    hoisted.quick.mockResolvedValueOnce("1");
    expect(await pickSubmittableFromText(rows as any, "Submit dec 3 but you have the wrong clock out it should be 3:30pm")).toBe("a");
    expect(String((hoisted.quick as any).mock.calls.at(-1)[0])).toContain("1. 2026-12-03 14:30–15:30 with Hamse Client");
    hoisted.quick.mockResolvedValueOnce("NONE");
    expect(await pickSubmittableFromText(rows as any, "submit")).toBeNull();
    hoisted.quick.mockResolvedValueOnce("7");
    expect(await pickSubmittableFromText(rows as any, "submit the other one")).toBeNull();
    expect(await pickSubmittableFromText([rows[0]] as any, "submit dec 3")).toBeNull();
  });
});
