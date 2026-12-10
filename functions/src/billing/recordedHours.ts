// The hours the system recorded for a visit (2026-12-10): the clock-in / clock-out stamps on the
// shift, kept on the timesheet next to what the care provider submitted, so the family can see
// both. A care provider may change their hours before or after submitting; any change from the
// recorded times turns off the 24-hour auto-approve (the family approves by hand).
//
// A visit logged by hand (loggedManually: no clock-in happened) has no system record.

/** Times within a minute of the recorded stamps count as unchanged (the time inputs carry minutes, the stamps seconds). */
export const RECORDED_MATCH_TOLERANCE_MS = 60_000;

export interface RecordedHours {
  startIso: string;
  endIso: string;
  totalHours: number;
}

function tsMillis(v: unknown): number | null {
  if (v == null) return null;
  if (typeof v === "string") {
    const ms = Date.parse(v);
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const t = v as { toMillis?: () => number; seconds?: number; _seconds?: number };
  if (typeof t.toMillis === "function") return t.toMillis();
  const secs = typeof t.seconds === "number" ? t.seconds : typeof t._seconds === "number" ? t._seconds : null;
  return secs === null ? null : secs * 1000;
}

export function recordedClockTimes(visit: Record<string, unknown> | null | undefined): RecordedHours | null {
  if (!visit || visit.loggedManually === true) return null;
  const start = tsMillis(visit.startedAt);
  const end = tsMillis(visit.completedAt);
  if (start === null || end === null || end <= start) return null;
  return {
    startIso: new Date(start).toISOString(),
    endIso: new Date(end).toISOString(),
    totalHours: (end - start) / 3_600_000,
  };
}

export function hoursEditedFromRecorded(recorded: RecordedHours | null, startIso: string, endIso: string): boolean {
  if (!recorded) return false;
  const ds = Math.abs(Date.parse(startIso) - Date.parse(recorded.startIso));
  const de = Math.abs(Date.parse(endIso) - Date.parse(recorded.endIso));
  if (!Number.isFinite(ds) || !Number.isFinite(de)) return true;
  return ds >= RECORDED_MATCH_TOLERANCE_MS || de >= RECORDED_MATCH_TOLERANCE_MS;
}

/** The fields a timesheet carries about the system record (spread into the shiftHours doc). */
export function recordedHoursFields(recorded: RecordedHours | null, hoursEdited: boolean): Record<string, unknown> {
  return {
    recordedStartTime: recorded?.startIso ?? null,
    recordedEndTime: recorded?.endIso ?? null,
    recordedTotalHours: recorded?.totalHours ?? null,
    hoursEdited,
  };
}
