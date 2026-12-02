import React, { useEffect, useState } from 'react';
import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { hrRestoreCancelledLeave } from '@/services/leaveService';
import { listLeaveTypes } from '@/services/leaveLedgerService';
import { fmt, fullName } from '@/lib/helpers';
import { requestHalfDayLabel } from '@/lib/halfDayLeave';

const HALF_OPTIONS = [
  { value: '', label: 'Full day(s)' },
  { value: 'first_half', label: 'Half day · first half' },
  { value: 'second_half', label: 'Half day · second half' },
];

/**
 * HR panel on Leave Management > Cancelled (20261128_5): approve a cancelled
 * leave again, as it was or as another type / dates / half (e.g. an Earned
 * Leave cancelled by mistake that should have become Misfortune Leave), or
 * mark it rejected. Approving runs the usual approval: balance deduction (none
 * for Own Marriage / Misfortune / Unpaid Leave), attendance Leave marks,
 * sandwich rule. The employee gets a notice with the reason typed here.
 */
export default function EditCancelledLeaveModal({ req, tenantId, onClose, onDone }) {
  const [types, setTypes] = useState([]);
  const [decision, setDecision] = useState('Approved');
  const [leaveType, setLeaveType] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [halfDay, setHalfDay] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!req) return;
    setDecision('Approved');
    setLeaveType(req.leave_type || '');
    setStartDate(req.start_date);
    setEndDate(req.end_date);
    setHalfDay(req.half_day || '');
    // HR's cancel note often already says what it should have been.
    setNote(req.hr_change_note || '');
  }, [req]);

  useEffect(() => {
    if (!tenantId) return;
    listLeaveTypes(tenantId).then(({ data }) => setTypes((data || []).filter((t) => t.is_active !== false)));
  }, [tenantId]);

  const typeOptions = [...new Set([...types.map((t) => t.name), 'Comp Off', req?.leave_type].filter(Boolean))].sort();
  const typeRow = types.find((t) => t.name === leaveType);
  // Own Marriage / Misfortune Leave (20261128_2): paid, no balance, day limit.
  const special = typeRow && typeRow.is_paid && typeRow.is_unlimited;
  const unpaidType = typeRow && typeRow.is_paid === false;
  const maxDays = Number(typeRow?.max_continuous_days || 0) || null;
  const days = startDate && endDate && endDate >= startDate
    ? Math.round((new Date(endDate) - new Date(startDate)) / 86400000) + 1 : 0;

  const run = async () => {
    if (busy) return;
    if (!note.trim()) { showToast('Write the reason first — the employee sees it.', 'error'); return; }
    if (decision === 'Approved') {
      if (!leaveType) { showToast('Pick the leave type.', 'error'); return; }
      if (!startDate || (!halfDay && !endDate)) { showToast('Pick the dates.', 'error'); return; }
      if (!halfDay && endDate < startDate) { showToast('The end date is before the start date.', 'error'); return; }
      if (maxDays && !halfDay && days > maxDays) {
        showToast(`${leaveType} is for at most ${maxDays} day${maxDays === 1 ? '' : 's'}.`, 'error'); return;
      }
    }
    setBusy(true);
    const { data, error } = await hrRestoreCancelledLeave(req.id, decision, note.trim(), decision === 'Approved'
      ? { leaveType, startDate, endDate: halfDay ? startDate : endDate, halfDay }
      : {});
    setBusy(false);
    if (error) { showToast(error.message, 'error'); return; }
    const moved = data?.changes?.length ? ` ${data.changes.join('; ')}.` : '';
    showToast(`${decision === 'Approved' ? `Approved as ${data?.leave_type || leaveType}` : 'Marked rejected'} — ${fullName(req.profile)} has been notified.${moved}`, 'success');
    onDone();
  };

  const half = req ? requestHalfDayLabel(req) : null;

  return (
    <Modal
      show={!!req}
      onClose={() => !busy && onClose()}
      title="Edit Cancelled Leave"
      width="480px"
      footer={(
        <>
          <button className="btn btn-outline" onClick={onClose} disabled={busy}>Close</button>
          <button className={`btn ${decision === 'Approved' ? 'btn-primary' : 'btn-danger'}`} onClick={run} disabled={busy || !note.trim()}>
            {busy ? 'Saving…' : decision === 'Approved' ? 'Approve' : 'Mark rejected'}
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
              <span className="badge badge-secondary" style={{ marginLeft: 6 }}>Cancelled</span>
            </div>
            {req.hr_change_note && <div style={{ color: 'var(--text-muted)', marginTop: 2 }}>Cancelled by HR: “{req.hr_change_note}”</div>}
          </div>

          <div className="form-group">
            <label className="form-label">Change it to</label>
            <div className="flex gap-1">
              {[['Approved', 'fa-circle-check', 'Approved'], ['Rejected', 'fa-circle-xmark', 'Rejected']].map(([value, icon, label]) => (
                <button key={value} type="button"
                  className={`btn btn-sm ${decision === value ? (value === 'Approved' ? 'btn-primary' : 'btn-danger') : 'btn-outline'}`}
                  onClick={() => setDecision(value)} disabled={busy}>
                  <i className={`fas ${icon}`} style={{ marginRight: 6 }} />{label}
                </button>
              ))}
            </div>
          </div>

          {decision === 'Approved' && (
            <>
              <div className="form-group">
                <label className="form-label">Leave type</label>
                <select className="form-select" value={leaveType} onChange={(e) => setLeaveType(e.target.value)}>
                  {typeOptions.map((t) => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">Day</label>
                <select className="form-select" value={halfDay} onChange={(e) => setHalfDay(e.target.value)}>
                  {HALF_OPTIONS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: halfDay ? '1fr' : '1fr 1fr', gap: 10 }}>
                <div className="form-group">
                  <label className="form-label">{halfDay ? 'Date' : 'From'}</label>
                  <input type="date" className="form-input" value={startDate} onChange={(e) => setStartDate(e.target.value)} />
                </div>
                {!halfDay && (
                  <div className="form-group">
                    <label className="form-label">To</label>
                    <input type="date" className="form-input" value={endDate} min={startDate} onChange={(e) => setEndDate(e.target.value)} />
                  </div>
                )}
              </div>
              <div style={{ fontSize: 12, padding: '8px 10px', borderRadius: 8, marginBottom: 12,
                background: unpaidType ? 'var(--danger-light, #fdecea)' : 'var(--success-light, #e8f7ee)', color: 'var(--text-secondary)' }}>
                {special ? (
                  <>{leaveType} is fully paid and uses no balance{maxDays ? ` (up to ${maxDays} day${maxDays === 1 ? '' : 's'})` : ''}. The days show as {leaveType}, never Absent.</>
                ) : unpaidType ? (
                  <>{leaveType}: the days show as Unpaid Leave and are not paid.</>
                ) : leaveType === 'Comp Off' ? (
                  <>The days are taken from the Comp Off balance.</>
                ) : (
                  <>The days are taken from the {leaveType} balance again; any day it does not cover is unpaid.</>
                )}
              </div>
            </>
          )}
          {decision === 'Rejected' && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 12 }}>
              The request shows as Rejected. Nothing else changes: the cancel already gave the balance back and took the Leave mark off.
            </div>
          )}

          <div className="form-group">
            <label className="form-label">Note <span style={{ color: 'var(--danger)' }}>*</span></label>
            <textarea className="form-input" rows={2} value={note} onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. 1 applicable misfortune leave as per policy" />
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>The employee gets a notification with this note.</div>
          </div>
        </>
      )}
    </Modal>
  );
}
