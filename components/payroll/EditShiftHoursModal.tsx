import React, { useState } from 'react';
import { Clock, X } from 'lucide-react';
import { shiftHoursService } from '../../services/api';
import { ShiftTimesEditor, differsFromRecorded, fmtDuration, hoursBetween } from './ShiftTimesEditor';

// Change hours already submitted (2026-12-10), while the family hasn't responded yet.
// The server (editSubmittedShiftHours) re-prices the visit, adds a history entry and sends the
// family a fresh review request.

export interface EditableTimesheet {
  appointmentId: string;
  clientName?: string;
  submittedStartTime: string;
  submittedEndTime: string;
  recordedStartTime?: string | null;
  recordedEndTime?: string | null;
  payRate?: number;
  lineItemsTotal?: number;
}

interface Props {
  row: EditableTimesheet;
  onClose: () => void;
  onSaved: () => void;
  onError: (msg: string) => void;
}

export const EditShiftHoursModal: React.FC<Props> = ({ row, onClose, onSaved, onError }) => {
  const [{ startIso, endIso }, setTimes] = useState({ startIso: row.submittedStartTime, endIso: row.submittedEndTime });
  const [saving, setSaving] = useState(false);

  const totalHours = hoursBetween(startIso, endIso);
  const unchanged = new Date(startIso).getTime() === new Date(row.submittedStartTime).getTime()
    && new Date(endIso).getTime() === new Date(row.submittedEndTime).getTime();
  const endsInFuture = new Date(endIso).getTime() > Date.now() + 60_000;
  const edited = differsFromRecorded(startIso, endIso, row.recordedStartTime, row.recordedEndTime);
  const basePay = row.payRate != null ? Math.round(totalHours * row.payRate * 100) / 100 : null;
  const extras = Number(row.lineItemsTotal ?? 0);

  const save = async () => {
    if (totalHours <= 0) { onError('End time must be after start time.'); return; }
    if (endsInFuture) { onError("Hours can't end in the future."); return; }
    setSaving(true);
    try {
      await shiftHoursService.editSubmitted(row.appointmentId, startIso, endIso);
      onSaved();
    } catch (e: any) {
      onError(e?.message || 'Could not change the hours');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4" onClick={onClose}>
      <div className="bg-white rounded-2xl max-w-lg w-full max-h-[90vh] overflow-y-auto" onClick={e => e.stopPropagation()}>
        <div className="flex items-start justify-between px-6 pt-6 pb-4 border-b border-slate-100">
          <div>
            <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
              <Clock className="w-5 h-5 text-primary-600" />
              Edit hours
            </h2>
            {row.clientName && <p className="text-sm text-slate-500 mt-0.5">{row.clientName}</p>}
          </div>
          <button onClick={onClose} className="p-1 text-slate-400 hover:text-slate-700 mt-0.5" aria-label="Close">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="px-6 py-5 space-y-4">
          <ShiftTimesEditor
            startIso={startIso}
            endIso={endIso}
            recordedStartIso={row.recordedStartTime}
            recordedEndIso={row.recordedEndTime}
            onChange={setTimes}
          />

          {basePay != null && (
            <div className="border border-slate-200 rounded-xl overflow-hidden text-sm">
              <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-100">
                <span className="text-slate-500">Base pay ({fmtDuration(totalHours)} @ ${row.payRate}/hr)</span>
                <span className="font-semibold text-slate-700">${basePay.toFixed(2)}</span>
              </div>
              {extras > 0 && (
                <div className="flex items-center justify-between px-4 py-2.5 border-b border-slate-100">
                  <span className="text-slate-500">Additional charges</span>
                  <span className="font-semibold text-slate-700">${extras.toFixed(2)}</span>
                </div>
              )}
              <div className="flex items-center justify-between px-4 py-3 bg-slate-50">
                <span className="font-semibold text-slate-700">Total</span>
                <span className="text-lg font-bold text-slate-900">${(basePay + extras).toFixed(2)}</span>
              </div>
            </div>
          )}

          <p className="text-xs text-slate-500">
            {edited
              ? 'The family gets the new hours to review, next to the times recorded at the visit. Changed hours need their approval: they won\'t auto-approve.'
              : 'The family gets the new hours to review.'}
          </p>
        </div>

        <div className="flex gap-2 px-6 pb-6">
          <button onClick={onClose} className="flex-1 py-2.5 rounded-xl border border-slate-200 text-slate-700 font-medium hover:bg-slate-50">
            Cancel
          </button>
          <button
            onClick={save}
            disabled={saving || unchanged || totalHours <= 0 || endsInFuture}
            className="flex-1 py-2.5 rounded-xl bg-primary-600 text-white font-medium hover:bg-primary-700 disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save hours'}
          </button>
        </div>
      </div>
    </div>
  );
};

export default EditShiftHoursModal;
