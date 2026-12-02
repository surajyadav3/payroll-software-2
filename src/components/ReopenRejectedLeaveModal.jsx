import React, { useEffect, useState } from 'react';
import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { hrReopenRejectedLeave } from '@/services/leaveService';
import { fmt, fullName } from '@/lib/helpers';
import { requestHalfDayLabel } from '@/lib/halfDayLeave';

/**
 * HR panel on Leave Management > Rejected (20261121_7): send a rejected leave
 * back to Pending so it can be approved. Nothing was deducted on rejection, so
 * the balance only moves once it is approved again.
 */
export default function ReopenRejectedLeaveModal({ req, onClose, onDone }) {
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => { setNote(''); }, [req]);

  const run = async () => {
    if (busy) return;
    if (!note.trim()) { showToast('Write the reason first — the employee sees it.', 'error'); return; }
    setBusy(true);
    const { error } = await hrReopenRejectedLeave(req.id, note.trim());
    setBusy(false);
    if (error) { showToast(error.message, 'error'); return; }
    showToast(`Leave is pending again — ${fullName(req.profile)} has been notified.`, 'success');
    onDone();
  };

  const half = req ? requestHalfDayLabel(req) : null;

  return (
    <Modal
      show={!!req}
      onClose={() => !busy && onClose()}
      title="Send Back to Pending"
      width="460px"
      footer={(
        <>
          <button className="btn btn-outline" onClick={onClose} disabled={busy}>Close</button>
          <button className="btn btn-primary" onClick={run} disabled={busy || !note.trim()}>
            {busy ? 'Sending…' : 'Send back to pending'}
          </button>
        </>
      )}
    >
      {req && (
        <>
          <div style={{ fontSize: 13, marginBottom: 14, padding: '10px 12px', background: 'var(--bg-secondary, #f6f7f9)', borderRadius: 8 }}>
            <div style={{ fontWeight: 600 }}>
              {fullName(req.profile)}
              {req.profile?.employee_id && <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}> · EMP {req.profile.employee_id}</span>}
            </div>
            <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>
              {req.leave_type} · {fmt.date(req.start_date)}
              {req.start_date !== req.end_date && <> – {fmt.date(req.end_date)}</>}
              {half && <> · {half}</>}
            </div>
            {req.reason && <div style={{ color: 'var(--text-muted)', marginTop: 2 }}>“{req.reason}”</div>}
          </div>

          <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 12 }}>
            The request opens again with whoever rejected it (HR can still approve it straight away from
            the Pending tab). The balance is only deducted once it is approved.
          </div>

          <div className="form-group">
            <label className="form-label">Reason <span style={{ color: 'var(--danger)' }}>*</span></label>
            <textarea
              className="form-input"
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. Rejected by mistake"
            />
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>The employee gets a notification with this reason.</div>
          </div>
        </>
      )}
    </Modal>
  );
}
