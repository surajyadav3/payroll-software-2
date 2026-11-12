import React, { useEffect, useState } from 'react';
import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { hrEditAttendanceDay } from '@/services/attendanceService';
import { comparePunches, earlyLateKindLabel, fullName } from '@/lib/helpers';

const STATUSES = [
  ['Present', 'var(--success)'],
  ['Late', 'var(--accent)'],
  ['Half Day', 'var(--warning)'],
  ['Absent', 'var(--danger)'],
  ['Grace', '#6b7280'],
];

const fmtDay = (ds) => new Date(ds + 'T00:00:00').toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

// First Clock In / last Clock Out of the day, as HH:MM for the time inputs.
function dayTimes(rec) {
  const ps = [...(rec?.punches || [])].filter((p) => p.approval_status !== 'rejected').sort(comparePunches);
  const firstIn = ps.find((p) => p.punch_type === 'in');
  const lastOut = [...ps].reverse().find((p) => p.punch_type === 'out');
  return { in: (firstIn?.punch_time || '').slice(0, 5), out: (lastOut?.punch_time || '').slice(0, 5) };
}

// Raniwala HR: set a day's status from the Employee Calendar (20261031_2).
// One save: the day becomes a hand edit (its status stands), the employee is
// notified and their web/app attendance reloads at once.
export default function EditAttendanceDayModal({ show, onClose, employee, date, rec, currentStatus, onSaved }) {
  const [status, setStatus] = useState('Present');
  const [clockIn, setClockIn] = useState('');
  const [clockOut, setClockOut] = useState('');
  const [kind, setKind] = useState('late_arrival');
  const [reason, setReason] = useState('');
  const [usedOn, setUsedOn] = useState(null); // date already holding the month's grace
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!show) return;
    const t = dayTimes(rec);
    const cur = rec?.early_late_graced ? 'Grace' : currentStatus;
    setStatus(STATUSES.some(([s]) => s === cur) ? cur : 'Present');
    setClockIn(t.in);
    setClockOut(t.out);
    setKind(rec?.early_late_kind || 'late_arrival');
    setReason('');
    setUsedOn(null);
  }, [show, rec, currentStatus]);

  const save = async (move = false) => {
    if (!reason.trim()) return showToast('Reason is required', 'error');
    if (status === 'Grace' && !clockIn) return showToast('A graced day needs its Clock In time', 'error');
    if (clockOut && !clockIn) return showToast('Give the Clock In time too', 'error');
    setSaving(true);
    try {
      const res = await hrEditAttendanceDay(employee.id, date, { status, clockIn, clockOut, reason: reason.trim(), kind, move });
      showToast(
        status === 'Grace'
          ? (res?.moved_from ? `Grace moved here from ${fmtDay(res.moved_from)}. Employee notified.` : 'Day marked as graced (Present). Employee notified.')
          : `${fmtDay(date)} marked ${res?.status || status}. Employee notified.`,
        'success',
      );
      onSaved?.();
      onClose();
    } catch (err) {
      const used = /GRACE_USED:(\d{4}-\d{2}-\d{2})/.exec(err.message || '');
      if (used) setUsedOn(used[1]);
      else showToast('Failed: ' + err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  if (!show || !employee || !date) return null;
  const dayLabel = new Date(date + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
  const name = fullName(employee);

  return (
    <Modal show={show} onClose={onClose} title="Edit Attendance" width="480px"
      footer={<>
        <button className="btn btn-outline" onClick={onClose} disabled={saving}>Cancel</button>
        {usedOn ? (
          <button className="btn btn-primary" onClick={() => save(true)} disabled={saving}>
            <i className="fas fa-right-left" /> Move grace here from {fmtDay(usedOn)}
          </button>
        ) : (
          <button className="btn btn-primary" onClick={() => save(false)} disabled={saving}>
            <i className="fas fa-check" /> {saving ? 'Saving…' : 'Save'}
          </button>
        )}
      </>}
    >
      <div style={{ fontSize: 13, marginBottom: 12 }}>
        <strong>{name}</strong>{employee.employee_id ? ` (${employee.employee_id})` : ''} · {dayLabel}
        <div className="form-hint" style={{ marginTop: 4 }}>
          Now: <strong>{rec?.early_late_graced ? `Present (graced${rec.early_late_kind ? `, ${earlyLateKindLabel(rec.early_late_kind)}` : ''})` : currentStatus}</strong>
          {rec?.total_hours ? ` · ${Number(rec.total_hours).toFixed(2)} h` : ''}
        </div>
      </div>

      <div className="form-group">
        <label className="form-label">Status *</label>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {STATUSES.map(([s, color]) => {
            const on = status === s;
            return (
              <button key={s} type="button" className="btn btn-sm"
                onClick={() => { setStatus(s); setUsedOn(null); }}
                style={{
                  border: `1px solid ${color}`, fontWeight: 600,
                  background: on ? color : 'transparent', color: on ? '#fff' : color,
                }}>
                {s}
              </button>
            );
          })}
        </div>
        {status === 'Grace' && (
          <div className="form-hint" style={{ marginTop: 6 }}>
            The day is Present and uses this month&apos;s one late arrival / early left grace.
          </div>
        )}
      </div>

      {status === 'Grace' && (
        <div className="form-group">
          <label className="form-label">Grace for</label>
          <select className="form-select" value={kind} onChange={(e) => { setKind(e.target.value); setUsedOn(null); }}>
            <option value="late_arrival">Late Arrival</option>
            <option value="early_left">Early Left</option>
            <option value="both">Late Arrival + Early Left</option>
          </select>
        </div>
      )}

      <div className="form-row">
        <div className="form-group"><label className="form-label">Clock In</label><input className="form-input" type="time" value={clockIn} onChange={(e) => setClockIn(e.target.value)} /></div>
        <div className="form-group"><label className="form-label">Clock Out</label><input className="form-input" type="time" value={clockOut} onChange={(e) => setClockOut(e.target.value)} /></div>
      </div>
      <div className="form-hint" style={{ marginTop: -6, marginBottom: 10 }}>
        Filled from the day&apos;s punches. Saving keeps these times as the day&apos;s punches and HR&apos;s status stands (the device feed won&apos;t change it).
      </div>

      <div className="form-group">
        <label className="form-label">Reason *</label>
        <textarea className="form-input" rows={2} style={{ resize: 'vertical' }}
          placeholder="e.g. Forgot to punch, approved by HOD, traffic delay…"
          value={reason} onChange={(e) => setReason(e.target.value)} />
        <div className="form-hint">The employee sees this in their notification.</div>
      </div>

      {usedOn && (
        <div className="form-hint" style={{ color: 'var(--warning)' }}>
          <i className="fas fa-triangle-exclamation" /> This month&apos;s grace is already used on {fmtDay(usedOn)}. Moving it here makes {fmtDay(usedOn)} go by its hours.
        </div>
      )}
    </Modal>
  );
}
