import React from 'react';
import { RotateCcw } from 'lucide-react';

// Start / end time inputs for a care provider's hours (2026-12-10), with the clock-in / clock-out the
// system recorded shown alongside. Used by the Submit hours modal and the Edit hours modal.
// Times are ISO strings; the inputs work in the browser's local time to the minute (an untouched
// time keeps its recorded seconds).

const RECORDED_MATCH_TOLERANCE_MS = 60_000; // functions/src/billing/recordedHours.ts

export function toLocalInputValue(iso: string): string {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromLocalInputValue(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  return isNaN(d.getTime()) ? null : d.toISOString();
}

export function differsFromRecorded(startIso: string, endIso: string, recordedStartIso?: string | null, recordedEndIso?: string | null): boolean {
  if (!recordedStartIso || !recordedEndIso) return false;
  const ds = Math.abs(new Date(startIso).getTime() - new Date(recordedStartIso).getTime());
  const de = Math.abs(new Date(endIso).getTime() - new Date(recordedEndIso).getTime());
  if (!isFinite(ds) || !isFinite(de)) return true;
  return ds >= RECORDED_MATCH_TOLERANCE_MS || de >= RECORDED_MATCH_TOLERANCE_MS;
}

export function hoursBetween(startIso: string, endIso: string): number {
  const s = new Date(startIso).getTime();
  const e = new Date(endIso).getTime();
  if (!isFinite(s) || !isFinite(e) || e <= s) return 0;
  return (e - s) / 3_600_000;
}

export function fmtDuration(hours: number): string {
  const totalSecs = Math.round(hours * 3600);
  const h = Math.floor(totalSecs / 3600);
  const m = Math.floor((totalSecs % 3600) / 60);
  const s = totalSecs % 60;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export const fmtClock = (iso: string) =>
  new Date(iso).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });

export const fmtDay = (iso: string) =>
  new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });

// The input keeps its own text while the person types: a half-typed time is not a valid value yet, and
// forcing the last valid value back into the input mid-typing threw the keystrokes away.
const DateTimeField: React.FC<{ iso: string; onChange: (iso: string) => void; invalid?: boolean; label: string }> = ({ iso, onChange, invalid, label }) => {
  const [text, setText] = React.useState(() => toLocalInputValue(iso));
  React.useEffect(() => {
    // Follow changes from outside (e.g. "Use recorded"), not our own edits.
    const current = fromLocalInputValue(text);
    if (!current || Math.abs(new Date(current).getTime() - new Date(iso).getTime()) >= 60_000) setText(toLocalInputValue(iso));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [iso]);
  return (
    <label className="block">
      <span className="block text-xs text-slate-500 mb-1">{label}</span>
      <input
        type="datetime-local"
        value={text}
        onChange={e => { setText(e.target.value); const v = fromLocalInputValue(e.target.value); if (v) onChange(v); }}
        className={`w-full px-2 py-1.5 border rounded-lg text-sm bg-white ${invalid ? 'border-red-400' : 'border-slate-200'}`}
      />
    </label>
  );
};

interface Props {
  startIso: string;
  endIso: string;
  recordedStartIso?: string | null;
  recordedEndIso?: string | null;
  onChange: (next: { startIso: string; endIso: string }) => void;
}

export const ShiftTimesEditor: React.FC<Props> = ({ startIso, endIso, recordedStartIso, recordedEndIso, onChange }) => {
  const hasRecord = !!(recordedStartIso && recordedEndIso);
  const edited = differsFromRecorded(startIso, endIso, recordedStartIso, recordedEndIso);
  const totalHours = hoursBetween(startIso, endIso);
  const invalid = totalHours <= 0;
  const inFuture = new Date(endIso).getTime() > Date.now() + 60_000;

  return (
    <div className="bg-slate-50 rounded-xl px-4 py-3 space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <DateTimeField label="Start" iso={startIso} onChange={v => onChange({ startIso: v, endIso })} />
        <DateTimeField label="End" iso={endIso} onChange={v => onChange({ startIso, endIso: v })} invalid={invalid || inFuture} />
      </div>
      {invalid && <p className="text-xs text-red-600">End time must be after start time.</p>}
      {!invalid && inFuture && <p className="text-xs text-red-600">Hours can't end in the future.</p>}

      <div className="border-t border-slate-200 pt-2 flex items-center justify-between">
        <span className="text-sm text-slate-500">Duration</span>
        <span className="text-lg font-bold text-slate-900">{fmtDuration(totalHours)}</span>
      </div>

      {hasRecord && (
        <div className="border-t border-slate-200 pt-2 text-xs text-slate-500 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span>Recorded at the visit</span>
            <span className="font-medium text-slate-700 text-right">
              {fmtDay(recordedStartIso!)}, {fmtClock(recordedStartIso!)} – {fmtClock(recordedEndIso!)} · {fmtDuration(hoursBetween(recordedStartIso!, recordedEndIso!))}
            </span>
          </div>
          {edited && (
            <div className="flex items-center justify-between gap-2">
              <span className="text-amber-700">Changed from the recorded times. The family will see both.</span>
              <button
                type="button"
                onClick={() => onChange({ startIso: recordedStartIso!, endIso: recordedEndIso! })}
                className="inline-flex items-center gap-1 font-semibold text-primary-600 hover:text-primary-700 shrink-0"
              >
                <RotateCcw className="w-3 h-3" /> Use recorded
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

export default ShiftTimesEditor;
