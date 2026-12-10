import React, { useEffect, useState } from 'react';
import { Lock, Pencil, Trash2 } from 'lucide-react';
import { adminService, type AdminNote } from '../../services/api';
import { useCareConnex } from '../../context/CareConnexContext';

// Internal notes (2026-12-10): the Notes tab on the admin care provider and client pages.
// Stored in adminNotes, readable by admins only (firestore.rules); the person never sees them.

const MAX_NOTE_LENGTH = 5000;

interface Props {
  uid: string;
  role: 'caregiver' | 'client';
  onToast: (msg: string, type: 'success' | 'error') => void;
}

function fmtWhen(ts: AdminNote['createdAt']): string {
  const d = ts?.toDate?.();
  return d ? d.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'Saving…';
}

function wasEdited(n: AdminNote): boolean {
  const c = n.createdAt?.toMillis?.();
  const u = n.updatedAt?.toMillis?.();
  return c != null && u != null && u - c > 1000;
}

export const PersonNotes: React.FC<Props> = ({ uid, role, onToast }) => {
  const { currentUser: ctxUser, adminUser } = useCareConnex();
  const me = adminUser ?? ctxUser;
  const [notes, setNotes] = useState<AdminNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    setLoading(true); setLoadError(null);
    return adminService.subscribeAdminNotes(
      uid,
      (rows) => { setNotes(rows); setLoading(false); },
      () => { setLoadError('Could not load notes'); setLoading(false); },
    );
  }, [uid]);

  const add = async () => {
    if (!me || !draft.trim()) return;
    setSaving(true);
    try {
      await adminService.addAdminNote(uid, role, draft, { uid: me.uid, name: me.displayName || me.email || 'Admin' });
      setDraft('');
    } catch (e) {
      onToast(e instanceof Error ? e.message : 'Could not save the note', 'error');
    } finally {
      setSaving(false);
    }
  };

  const saveEdit = async (id: string) => {
    if (!editDraft.trim()) return;
    setSaving(true);
    try {
      await adminService.updateAdminNote(id, editDraft);
      setEditingId(null);
    } catch (e) {
      onToast(e instanceof Error ? e.message : 'Could not save the note', 'error');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string) => {
    try {
      await adminService.deleteAdminNote(id);
      setConfirmDeleteId(null);
    } catch (e) {
      onToast(e instanceof Error ? e.message : 'Could not delete the note', 'error');
    }
  };

  return (
    <div className="bg-white rounded-xl border border-slate-200">
      <div className="flex items-center justify-between px-5 py-3 border-b border-slate-100">
        <h3 className="font-semibold text-slate-900">Internal notes</h3>
        <span className="inline-flex items-center gap-1 text-xs text-slate-500"><Lock className="w-3 h-3" /> Only admins can see these</span>
      </div>

      <div className="px-5 py-4 border-b border-slate-100 space-y-2">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          maxLength={MAX_NOTE_LENGTH}
          rows={3}
          placeholder={`Add a note about this ${role === 'caregiver' ? 'care provider' : 'family'}…`}
          aria-label="New note"
          className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm resize-y focus:outline-none focus:ring-2 focus:ring-primary-200"
        />
        <div className="flex justify-end">
          <button
            onClick={add}
            disabled={saving || !draft.trim() || !me}
            className="text-sm text-white bg-primary-600 px-3 py-1.5 rounded-lg font-medium hover:bg-primary-700 disabled:opacity-50"
          >
            {saving && !editingId ? 'Saving…' : 'Add note'}
          </button>
        </div>
      </div>

      {loadError && <p className="px-5 py-3 text-sm text-red-700">{loadError}</p>}
      {!loadError && !loading && notes.length === 0 && <p className="px-5 py-6 text-sm text-slate-500">No notes yet.</p>}
      <ul className="divide-y divide-slate-100">
        {notes.map((n) => {
          const mine = me?.uid === n.authorUid;
          const isEditing = editingId === n.id;
          return (
            <li key={n.id} className="px-5 py-3">
              <div className="flex items-center justify-between gap-3 mb-1">
                <p className="text-xs text-slate-500">
                  <span className="font-medium text-slate-700">{n.authorName || 'Admin'}</span> · {fmtWhen(n.createdAt)}{wasEdited(n) ? ' · edited' : ''}
                </p>
                {mine && !isEditing && (
                  confirmDeleteId === n.id ? (
                    <div className="flex items-center gap-2 text-xs">
                      <span className="text-slate-600">Delete this note?</span>
                      <button onClick={() => remove(n.id)} className="font-medium text-red-600 hover:underline">Delete</button>
                      <button onClick={() => setConfirmDeleteId(null)} className="text-slate-500 hover:underline">Cancel</button>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1">
                      <button onClick={() => { setEditingId(n.id); setEditDraft(n.body); setConfirmDeleteId(null); }} className="p-1 rounded hover:bg-slate-100 text-slate-400 hover:text-slate-700" aria-label="Edit note"><Pencil className="w-3.5 h-3.5" /></button>
                      <button onClick={() => setConfirmDeleteId(n.id)} className="p-1 rounded hover:bg-red-50 text-slate-400 hover:text-red-600" aria-label="Delete note"><Trash2 className="w-3.5 h-3.5" /></button>
                    </div>
                  )
                )}
              </div>
              {isEditing ? (
                <div className="space-y-2">
                  <textarea
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    maxLength={MAX_NOTE_LENGTH}
                    rows={3}
                    aria-label="Edit note"
                    className="w-full px-3 py-2 border border-slate-200 rounded-lg text-sm resize-y focus:outline-none focus:ring-2 focus:ring-primary-200"
                  />
                  <div className="flex justify-end gap-2">
                    <button onClick={() => setEditingId(null)} className="text-sm text-slate-500 px-3 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50">Cancel</button>
                    <button onClick={() => saveEdit(n.id)} disabled={saving || !editDraft.trim()} className="text-sm text-white bg-primary-600 px-3 py-1.5 rounded-lg font-medium hover:bg-primary-700 disabled:opacity-50">{saving ? 'Saving…' : 'Save'}</button>
                  </div>
                </div>
              ) : (
                <p className="text-sm text-slate-900 whitespace-pre-wrap break-words">{n.body}</p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
};

export default PersonNotes;
