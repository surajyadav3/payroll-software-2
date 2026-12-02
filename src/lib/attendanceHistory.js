import { fmtTime12, fmtDuration, earlyLateKindLabel } from '@/lib/helpers';

// Attendance change history (20261130_2): turns the rows of
// get_attendance_change_history into what HR reads on the History panel.
// A snapshot ("before" / "after") is the day as the Employee Calendar shows
// it: { status, hours, graced, counted, kind, half_leave_work, punches: [{ t,
// type, ok, src, nd }] }, or null when the day had no attendance row.
// Rows from before 30 Nov (legacy) hold only some of those keys.

const SOURCE_LABELS = {
  'rpc:hr_edit_attendance_day': 'HR edit (Employee Calendar)',
  'rpc:hr_set_early_late_grace': 'Late / early grace changed',
  'table:regularize_requests': 'Regularisation approved',
  'rpc:l1_request_regularize': 'Regularisation (team lead)',
  'rpc:review_punches': 'Punch request decided',
  'table:leave_requests': 'Leave request',
  'rpc:hr_change_approved_leave': 'HR changed approved leave',
  'rpc:hr_apply_leave_for_employee': 'HR filed leave',
  'rpc:hr_restore_cancelled_leave': 'HR restored cancelled leave',
  'rpc:hr_reopen_rejected_leave': 'HR reopened rejected leave',
  'rpc:l1_request_leave': 'Leave (team lead)',
  'rpc:hr_decide_leave_worked_day': 'Worked-on-leave day decided',
  'rpc:register_leave_worked_day': 'Worked-on-leave day',
  'table:leave_worked_days': 'Worked-on-leave day',
  'table:profiles': 'Employee details changed (shift / outlet / weekly off)',
  'table:attendance': 'Attendance edited',
  'table:punches': 'Punches edited',
  'rpc:recompute_attendance_late_status': 'Late status recalculated',
  'legacy:hr_edit': 'HR edit',
  'legacy:regularize': 'Regularisation approved',
  'legacy:punch_review': 'Punch request decided',
  'legacy:grace': 'Late / early grace changed',
  'legacy:edit': 'Attendance edited',
};

const humanize = (s) => {
  const t = String(s || '').replace(/_/g, ' ').trim();
  return t ? t[0].toUpperCase() + t.slice(1) : 'Attendance changed';
};

// HR Support (role admin + hr_support) made it: the action reads "HR Support
// edit", "HR Support filed leave" and so on; full HR keeps "HR edit".
export function sourceLabel(row) {
  const label = baseSourceLabel(row);
  if (row.changed_by_role === 'admin' && row.changed_by_hr_support && /^HR\b/.test(label)) {
    return label.replace(/^HR\b/, 'HR Support');
  }
  return label;
}

function baseSourceLabel(row) {
  const src = row.source || '';
  if (/regulari/.test(src) && row.changed_by && row.changed_by === row.profile_id) {
    return 'Regularisation (own request, auto-approved)';
  }
  if (/punch_review|review_punches/.test(src)) {
    const oks = (row.after?.punches || []).map((p) => p.ok);
    if (oks.length && oks.every((o) => o === 'rejected')) return 'Punch request rejected';
    if (oks.length && oks.every((o) => o === 'approved')) return 'Punch request approved';
  }
  if (SOURCE_LABELS[src]) return SOURCE_LABELS[src];
  const [, name] = src.split(':');
  return humanize(name || src);
}

export function roleLabel(row) {
  if (row.changed_by && row.changed_by === row.profile_id) return 'Self';
  switch (row.changed_by_role) {
    case 'superadmin': return 'Platform Admin';
    case 'admin': return row.changed_by_hr_support ? 'HR Support' : 'HR';
    case 'manager': return 'Manager';
    case 'hod': return 'HOD';
    case 'management': return 'Management';
    case 'employee': return 'Employee';
    default: return row.changed_by_role ? humanize(row.changed_by_role) : '';
  }
}

const has = (s, k) => s != null && Object.prototype.hasOwnProperty.call(s, k);

export function statusText(s) {
  if (s === null) return 'No record';
  if (!has(s, 'status')) return null;
  return s.status || '—';
}

export function hoursText(s) {
  if (s === null) return '—';
  if (!has(s, 'hours')) return null;
  const h = Number(s.hours);
  return h > 0 ? fmtDuration(h) : '0 hr';
}

const PUNCH_MARK = { pending: ' (pending)', rejected: ' (rejected)' };

export function punchesText(s) {
  if (s === null) return 'No punches';
  if (!has(s, 'punches')) return null;
  const ps = s.punches || [];
  if (!ps.length) return 'No punches';
  return ps.map((p) => `${p.type === 'in' ? 'In' : 'Out'} ${fmtTime12(p.t)}${p.nd ? ' (next day)' : ''}${PUNCH_MARK[p.ok] || ''}`).join(' · ');
}

export function graceText(s) {
  if (s === null) return '—';
  if (!has(s, 'graced') && !has(s, 'counted')) return null;
  const kind = s.kind ? ` (${earlyLateKindLabel(s.kind)})` : '';
  if (s.graced) return `Graced${kind}`;
  if (s.counted) return `Counted${kind}`;
  return 'None';
}

const FIELDS = [
  ['Status', statusText],
  ['Hours', hoursText],
  ['Punches', punchesText],
  ['Late / early', graceText],
];

/** The fields that differ between two snapshots: [{ label, from, to }]. */
export function diffSnapshots(before, after) {
  const out = [];
  FIELDS.forEach(([label, fn]) => {
    const a = fn(before);
    const b = fn(after);
    if (a === null && b === null) return;
    if (a === b) return;
    out.push({ label, from: a ?? '—', to: b ?? '—' });
  });
  return out;
}

/** One line for a whole day: "Present · 8 hr 37 min · In 9:30 AM · Out 6:07 PM". */
export function snapshotLine(s) {
  if (s === null) return 'No record';
  if (!s) return '—';
  const parts = [statusText(s), has(s, 'hours') && Number(s.hours) > 0 ? fmtDuration(Number(s.hours)) : null, punchesText(s)];
  const g = graceText(s);
  if (g && g !== 'None') parts.push(g);
  return parts.filter(Boolean).join(' · ') || '—';
}

// A few screens write a day in several requests (e.g. the Attendance page's
// manual entry: the day, then its punches). Each request is its own row;
// join the ones by the same person on the same day within two minutes.
const MERGE_GAP_MS = 2 * 60 * 1000;

export function mergeHistoryRows(rows) {
  const out = [];
  rows.forEach((r) => {
    const prev = out[out.length - 1];
    if (prev && !prev.legacy && !r.legacy
        && prev.profile_id === r.profile_id && prev.date === r.date && prev.changed_by === r.changed_by
        && new Date(r.changed_at) - new Date(prev.last_at) <= MERGE_GAP_MS) {
      prev.after = r.after;
      prev.last_at = r.changed_at;
      if (!prev.reason && r.reason) prev.reason = r.reason;
      const lbl = sourceLabel(r);
      if (!prev.labels.includes(lbl)) prev.labels.push(lbl);
      return;
    }
    out.push({ ...r, last_at: r.changed_at, labels: [sourceLabel(r)] });
  });
  return out;
}

export const fmtChangedAt = (ts) => new Date(ts).toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true,
});
