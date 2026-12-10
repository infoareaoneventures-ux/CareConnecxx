// The hours the system recorded at the visit, kept on the timesheet next to what was submitted (2026-12-10).
import { describe, it, expect } from "vitest";
import { hoursEditedFromRecorded, recordedClockTimes, recordedHoursFields } from "./recordedHours";
import { buildApprovalNoticeText } from "./approvalNoticeText";

const start = "2026-11-29T17:02:53.000Z";
const end = "2026-11-29T17:26:21.000Z";

describe("recordedClockTimes", () => {
  it("reads the clock-in / clock-out stamps (Timestamp-like or ISO)", () => {
    const r = recordedClockTimes({ startedAt: { toMillis: () => Date.parse(start) }, completedAt: end });
    expect(r).toEqual({ startIso: start, endIso: end, totalHours: (Date.parse(end) - Date.parse(start)) / 3_600_000 });
  });

  it("has no record for a visit logged by hand, or with missing / backwards stamps", () => {
    expect(recordedClockTimes({ startedAt: start, completedAt: end, loggedManually: true })).toBeNull();
    expect(recordedClockTimes({ startedAt: start })).toBeNull();
    expect(recordedClockTimes({ startedAt: end, completedAt: start })).toBeNull();
    expect(recordedClockTimes(null)).toBeNull();
  });
});

describe("hoursEditedFromRecorded", () => {
  const rec = recordedClockTimes({ startedAt: start, completedAt: end });

  it("untouched times (or within a minute) are not an edit", () => {
    expect(hoursEditedFromRecorded(rec, start, end)).toBe(false);
    expect(hoursEditedFromRecorded(rec, "2026-11-29T17:02:00.000Z", "2026-11-29T17:26:00.000Z")).toBe(false);
  });

  it("a minute or more off either end is an edit", () => {
    expect(hoursEditedFromRecorded(rec, "2026-11-29T17:01:00.000Z", end)).toBe(true);
    expect(hoursEditedFromRecorded(rec, start, "2026-11-29T18:00:00.000Z")).toBe(true);
  });

  it("no record → never an edit", () => {
    expect(hoursEditedFromRecorded(null, start, "2026-11-29T20:00:00.000Z")).toBe(false);
    expect(recordedHoursFields(null, false)).toEqual({ recordedStartTime: null, recordedEndTime: null, recordedTotalHours: null, hoursEdited: false });
  });
});

describe("family approval text when hours were changed", () => {
  const payload = {
    caregiverName: "Hamse",
    date: "2026-11-29",
    totalHours: 0.5,
    bookedRate: 22,
    lineItems: [],
    grossPayCents: 1100,
    basePayCents: 1100,
    lineItemsTotalCents: 0,
    submittedStartTime: "2026-11-29T17:00:00.000Z",
    submittedEndTime: "2026-11-29T17:30:00.000Z",
    requiresExplicitApproval: true,
    autoApproveAt: null,
    hoursEdited: true,
    recordedStartTime: start,
    recordedEndTime: end,
  };

  it("shows the recorded times and says why it won't auto-approve", () => {
    const t = buildApprovalNoticeText(payload);
    expect(t).toContain("Hamse submitted hours for");
    expect(t).toContain("• Recorded at the visit: clock in 9:02 AM → clock out 9:26 AM");
    expect(t).toContain("because the hours were changed from what was recorded at the visit");
  });

  it("an edit after submitting says the hours changed", () => {
    expect(buildApprovalNoticeText({ ...payload, resubmitted: true })).toContain("Hamse changed the hours they submitted for");
  });

  it("unchanged hours carry no recorded line", () => {
    expect(buildApprovalNoticeText({ ...payload, hoursEdited: false })).not.toContain("Recorded at the visit");
  });
});
