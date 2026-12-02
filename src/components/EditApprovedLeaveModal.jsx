import React, { useEffect, useState } from 'react';
import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { hrChangeApprovedLeave } from '@/services/leaveService';
import { listLeaveTypes } from '@/services/leaveLedgerService';
import { fmt, fullName } from '@/lib/helpers';
import { requestHalfDayLabel } from '@/lib/halfDayLeave';

const HALF_OPTIONS = [
  { value: '', label: 'Full day(s)' },
  { value: 'first_half', label: 'Half day · first half' },
  { value: 'second_half', label: 'Half day · second half' },
];

/**
 * HR panel on Leave Management > Approved (20261113_1): cancel an approved
 * leave and give the balance back, or change its type / dates / half day.
 * The DB undoes the old deduction + attendance marks, applies the new
 * version, and sends the employee a notice with the reason typed here.
 */
export default function EditApprovedLeaveModal({ req, tenantId, onClose, onDone }) {
  const [types, setTypes] = useState([]);
  const [leaveType, setLeaveType] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [halfDay, setHalfDay] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(null); // 'cancel' | 'edit'
  const [confirmCancel, setConfirmCancel] = useState(false);

  useEffect(() => {
    if (!req) return;
    setLeaveType(req.leave_type || '');
    setStartDate(req.start_date);
    setEndDate(req.end_date);
    setHalfDay(req.half_day || '');
    setNote('');
    setConfirmCancel(false);
  }, [req]);

  useEffect(() => {
    if (!tenantId) return;
    listLeaveTypes(tenantId).then(({ data }) => setTypes(data.filter((t) => t.is_active !== false)));
  }, [tenantId]);

  const typeOptions = [...new Set([...types.map((t) => t.name), 'Comp Off', req?.leave_type].filter(Boolean))].sort();
  // Own Marriage / Misfortune Leave (20261128_2): paid, no balance, day limit.
  const special = types.find((t) => t.name === leaveType && t.is_paid && t.is_unlimited);
  const specialMax = Number(special?.max_continuous_days || 0) || null;
  const editDays = startDate && endDate && endDate >= startDate
    ? Math.round((new Date(endDate) - new Date(startDate)) / 86400000) + 1 : 0;
  const changed = req && (leaveType !== req.leave_type || startDate !== req.start_date
    || (halfDay ? startDate : endDate) !== req.end_date || (halfDay || null) !== (req.half_day || null));

  const run = async (action) => {
    if (busy) return;
    if (!note.trim()) { showToast('Write the reason first — the employee sees it.', 'error'); return; }
    if (action === 'edit') {
      if (!startDate || (!halfDay && !endDate)) { showToast('Pick the dates.', 'error'); return; }
      if (!halfDay && endDate < startDate) { showToast('The end date is before the start date.', 'error'); return; }
      if (special && specialMax && !halfDay && editDays > specialMax) {
        showToast(`${leaveType} is for at most ${specialMax} day${specialMax === 1 ? '' : 's'}.`, 'error'); return;
      }
    }
    setBusy(action);
    const { data, error } = await hrChangeApprovedLeave(req.id, action, note.trim(), action === 'edit'
      ? { leaveType, startDate, endDate: halfDay ? startDate : endDate, halfDay }
      : {});
    setBusy(null);
    if (error) { showToast(error.message, 'error'); return; }
    const given = data?.changes?.length ? ` ${data.changes.join('; ')}.` : '';
    showToast(`${action === 'cancel' ? 'Leave cancelled' : 'Leave updated'} — ${fullName(req.profile)} has been notified.${given}`, 'success');
    onDone();
  };

  const half = req ? requestHalfDayLabel(req) : null;

  return (
    <Modal
      show={!!req}
      onClose={() => !busy && onClose()}
      title="Edit Approved Leave"
      width="480px"
      footer={(
        <>
          <button className="btn btn-outline" onClick={onClose} disabled={!!busy}>Close</button>
          <button className="btn btn-primary" onClick={() => run('edit')} disabled={!!busy || !changed}>
            {busy === 'edit' ? 'Saving…' : 'Save changes'}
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

          <div className="form-group">
            <label className="form-label">Reason for the change <span style={{ color: 'var(--danger)' }}>*</span></label>
            <textarea
              className="form-input"
              rows={2}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. 11 Nov is a company holiday (Bhai Dooj)"
            />
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>The employee gets a notification with this reason.</div>
          </div>

          <div style={{ border: '1px solid var(--danger-light, #f5c2c7)', borderRadius: 8, padding: 12, marginBottom: 18 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>Cancel this leave</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', margin: '4px 0 10px' }}>
              The deducted {req.leave_type} {req.leave_type === 'Comp Off' ? '' : 'balance '}is given back, the Leave mark comes off the
              attendance days, and the request shows as Cancelled.
            </div>
            <div style={{ fontSize: 12, color: 'var(--danger)', margin: '-4px 0 10px' }}>
              <i className="fas fa-circle-info" style={{ marginRight: 5 }} />
              To make it Misfortune / Own Marriage Leave, pick the type under “Or change it” instead. Cancelling leaves the day Absent.
            </div>
            {confirmCancel ? (
              <div className="flex gap-1" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                <span style={{ fontSize: 12, fontWeight: 600 }}>Sure?</span>
                <button className="btn btn-sm btn-danger" onClick={() => run('cancel')} disabled={!!busy}>
                  {busy === 'cancel' ? 'Cancelling…' : 'Yes, cancel and give balance back'}
                </button>
                <button className="btn btn-sm btn-outline" onClick={() => setConfirmCancel(false)} disabled={!!busy}>No</button>
              </div>
            ) : (
              <button className="btn btn-sm btn-danger" onClick={() => setConfirmCancel(true)} disabled={!!busy}>
                <i className="fas fa-ban" style={{ marginRight: 6 }} />Cancel leave &amp; give balance back
              </button>
            )}
          </div>

          <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 8 }}>Or change it</div>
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
          {special ? (
            <div style={{ fontSize: 12, padding: '8px 10px', borderRadius: 8, background: 'var(--success-light, #e8f7ee)', color: 'var(--text-secondary)' }}>
              <i className="fas fa-circle-check" style={{ color: 'var(--success)', marginRight: 6 }} />
              {leaveType} is fully paid and uses no balance
              {specialMax ? ` (up to ${specialMax} day${specialMax === 1 ? '' : 's'})` : ''}.
              {req.leave_type !== 'Comp Off' && req.leave_type !== leaveType && <> The {req.leave_type} already deducted for this leave is given back.</>}
              {req.leave_type === 'Comp Off' && <> The Comp Off already used for this leave is given back.</>}
            </div>
          ) : (
            <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Saving takes back the old deduction and deducts again for the new dates.
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
