import React from 'react';
import { fmtMins } from '@/lib/regularizeHours';
import { fmtTime12 } from '@/lib/helpers';

// Live total under the Clock-In / Clock-Out fields of a regularize form.
// `check` comes from checkRegularizeTimes(); `shift` from fetchEmployeeShift().
const TONE = {
  ok:     { bg: 'rgba(16,185,129,0.08)', border: 'var(--success)', icon: 'fa-check-circle',        color: 'var(--success)' },
  capped: { bg: 'rgba(245,158,11,0.10)', border: 'var(--warning)', icon: 'fa-exclamation-triangle', color: 'var(--warning)' },
  error:  { bg: 'rgba(239,68,68,0.08)',  border: 'var(--danger)',  icon: 'fa-times-circle',         color: 'var(--danger)' },
};

export default function RegularizeHoursSummary({ check, shift }) {
  if (!check || check.state === 'empty') return null;
  const t = TONE[check.state];
  return (
    <div style={{
      background: t.bg, borderLeft: `3px solid ${t.border}`, borderRadius: 6,
      padding: '10px 12px', marginBottom: 14, fontSize: 13,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, color: t.color }}>
        <i className={`fas ${t.icon}`} />
        {check.state === 'error'
          ? 'These times cannot be regularized'
          : <>Total requested: {fmtMins(check.requested)}</>}
      </div>
      {shift && (
        <div style={{ color: 'var(--text-muted)', marginTop: 4 }}>
          Shift{shift.name ? ` (${shift.name})` : ''}: {fmtTime12(shift.start)} → {fmtTime12(shift.end)} ({fmtMins(shift.minutes)})
        </div>
      )}
      {check.message && <div style={{ marginTop: 6, color: 'var(--text-secondary)' }}>{check.message}</div>}
      {check.state === 'capped' && (
        <div style={{ marginTop: 4, fontWeight: 600 }}>Will be regularized: {fmtMins(check.final)}</div>
      )}
    </div>
  );
}
