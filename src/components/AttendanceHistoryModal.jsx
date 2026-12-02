import React, { useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import Modal from '@/components/Modal';
import { fetchAttendanceChangeHistory } from '@/services/attendanceService';
import { dateStr, monthLabel, fullName } from '@/lib/helpers';
import {
  mergeHistoryRows, diffSnapshots, snapshotLine, roleLabel, fmtChangedAt,
} from '@/lib/attendanceHistory';

const fmtDayLong = (ds) => new Date(ds + 'T00:00:00').toLocaleDateString('en-IN', {
  weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
});

const actorText = (r) => {
  const role = roleLabel(r);
  const name = r.changed_by_name || (r.changed_by ? 'Unknown login' : 'System');
  return `${name}${role ? ` (${role}${r.changed_by_code ? ` · ${r.changed_by_code}` : ''})` : ''}`;
};

// Raniwala HR / HR Support: every change people made to attendance days in a
// month (20261130_2): who, when, what action, the reason, and the day before
// and after. Not shown to employees. With `employee` it is that employee's
// month; without, every employee's (with a search box).
// `scopeIds` (all-employees mode): only these employees, e.g. the outlet the
// page is scoped to.
export default function AttendanceHistoryModal({ show, onClose, tenant, year, month, employee = null, focusDate = null, scopeIds = null, reloadKey = 0 }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [onlyDate, setOnlyDate] = useState(null);

  useEffect(() => { if (show) { setOnlyDate(focusDate); setSearch(''); } }, [show, focusDate]);

  useEffect(() => {
    if (!show || !tenant?.id) return undefined;
    let cancelled = false;
    setLoading(true);
    setError('');
    const from = dateStr(new Date(year, month, 1));
    const to = dateStr(new Date(year, month + 1, 0));
    fetchAttendanceChangeHistory(tenant.id, from, to, employee?.id || null)
      .then((data) => { if (!cancelled) setRows(data); })
      .catch((err) => { if (!cancelled) { setRows([]); setError(err.message || 'Could not load the history'); } })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [show, tenant?.id, year, month, employee?.id, reloadKey]);

  // One group per employee + day, days in order; changes oldest first.
  const groups = useMemo(() => {
    const q = search.trim().toLowerCase();
    const scope = scopeIds ? new Set(scopeIds) : null;
    const merged = mergeHistoryRows(rows).filter((r) => (!onlyDate || r.date === onlyDate)
      && (!scope || scope.has(r.profile_id))
      && (!q || `${r.employee_name} ${r.employee_code || ''} ${r.changed_by_name || ''}`.toLowerCase().includes(q)));
    const byKey = new Map();
    merged.forEach((r) => {
      const key = `${r.date}|${r.profile_id}`;
      if (!byKey.has(key)) byKey.set(key, { key, date: r.date, profile_id: r.profile_id, employee_name: r.employee_name, employee_code: r.employee_code, items: [] });
      byKey.get(key).items.push(r);
    });
    return [...byKey.values()].sort((a, b) => a.date.localeCompare(b.date) || a.employee_name.localeCompare(b.employee_name));
  }, [rows, search, onlyDate, scopeIds]);

  const changeCount = groups.reduce((n, g) => n + g.items.length, 0);
  const label = monthLabel(month, year);
  const empName = employee ? fullName(employee) : '';

  const download = () => {
    const wsData = [
      [`Attendance change history${empName ? `: ${empName}` : ''}`],
      [`Month: ${label}${onlyDate ? ` (${fmtDayLong(onlyDate)} only)` : ''}`],
      [`Generated: ${fmtChangedAt(new Date().toISOString())}`],
      [],
      ['Date', 'Employee', 'Code', 'Changed At', 'Changed By', 'Role', 'Action', 'What changed', 'Before (day)', 'After (day)', 'Reason'],
    ];
    groups.forEach((g) => g.items.forEach((r) => {
      wsData.push([
        g.date, g.employee_name, g.employee_code || '', fmtChangedAt(r.changed_at),
        r.changed_by_name || '', roleLabel(r), r.labels.join(' + '),
        diffSnapshots(r.before, r.after).map((d) => `${d.label}: ${d.from} → ${d.to}`).join('\n'),
        snapshotLine(r.before), snapshotLine(r.after), r.reason || '',
      ]);
    }));
    const ws = XLSX.utils.aoa_to_sheet(wsData);
    ws['!cols'] = [{ wch: 12 }, { wch: 24 }, { wch: 10 }, { wch: 22 }, { wch: 22 }, { wch: 12 }, { wch: 28 }, { wch: 50 }, { wch: 40 }, { wch: 40 }, { wch: 40 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Change History');
    const who = empName ? empName.replace(/\s+/g, '_') : 'All_Employees';
    XLSX.writeFile(wb, `Attendance_Change_History_${who}_${year}_${String(month + 1).padStart(2, '0')}.xlsx`);
  };

  if (!show) return null;

  return (
    <Modal show={show} onClose={onClose} width="780px"
      title={`Attendance Change History · ${label}`}
      footer={<>
        <button className="btn btn-outline" onClick={download} disabled={loading || changeCount === 0}>
          <i className="fas fa-file-excel" /> Download
        </button>
        <button className="btn btn-primary" onClick={onClose}>Close</button>
      </>}
    >
      <div style={{ fontSize: 13, marginBottom: 10 }}>
        {empName ? <><strong>{empName}</strong>{employee?.employee_id ? ` (${employee.employee_id})` : ''}</> : <strong>All employees</strong>}
        <div className="form-hint" style={{ marginTop: 4 }}>
          Every change made to attendance by a person (HR edit, regularisation, punch approval, grace, leave and so on): who made it, when, why, and the day before and after.
          For HR and HR Support only. Employees do not see this.
        </div>
      </div>

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
        {!employee && (
          <input className="form-input" style={{ flex: '1 1 220px', maxWidth: 320 }} placeholder="Search employee or changed by…"
            value={search} onChange={(e) => setSearch(e.target.value)} />
        )}
        {onlyDate && (
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
            <span className="badge badge-secondary">{fmtDayLong(onlyDate)} only</span>
            <button type="button" className="btn btn-outline btn-sm" onClick={() => setOnlyDate(null)}>Show whole month</button>
          </span>
        )}
        {!loading && !error && (
          <span style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-muted)' }}>
            {changeCount} change{changeCount !== 1 ? 's' : ''} on {groups.length} day{groups.length !== 1 ? 's' : ''}
          </span>
        )}
      </div>

      {loading && <div style={{ textAlign: 'center', padding: 40 }}><div className="spinner" /></div>}
      {!loading && error && <div className="form-hint" style={{ color: 'var(--danger)' }}>{error}</div>}
      {!loading && !error && groups.length === 0 && (
        <div style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>
          <i className="fas fa-clock-rotate-left" style={{ fontSize: 32, display: 'block', marginBottom: 10 }} />
          No attendance changes {onlyDate ? 'on this day' : 'in this month'}.
        </div>
      )}

      {!loading && !error && groups.map((g) => {
        const first = g.items[0];
        const last = g.items[g.items.length - 1];
        return (
          <div key={g.key} style={{ border: '1px solid var(--border)', borderRadius: 10, marginBottom: 12, overflow: 'hidden' }}>
            <div style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap', padding: '8px 12px', background: 'var(--bg-secondary, rgba(0,0,0,0.03))', borderBottom: '1px solid var(--border)' }}>
              <strong style={{ fontSize: 13 }}>{fmtDayLong(g.date)}</strong>
              {!employee && <span style={{ fontSize: 13 }}>· {g.employee_name}{g.employee_code ? ` (${g.employee_code})` : ''}</span>}
              <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--text-muted)' }}>{g.items.length} change{g.items.length !== 1 ? 's' : ''}</span>
            </div>
            {(!first.legacy || !last.legacy) && (
              <div style={{ padding: '8px 12px', fontSize: 12, display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '2px 10px', borderBottom: '1px dashed var(--border)' }}>
                {!first.legacy && <><span style={{ color: 'var(--text-muted)' }}>Original</span><span>{snapshotLine(first.before)}</span></>}
                {!last.legacy && <><span style={{ color: 'var(--text-muted)' }}>After last change</span><span style={{ fontWeight: 600 }}>{snapshotLine(last.after)}</span></>}
              </div>
            )}
            {g.items.map((r) => {
              const diffs = diffSnapshots(r.before, r.after);
              return (
                <div key={r.id} style={{ padding: '8px 12px', borderTop: r === first ? 'none' : '1px solid var(--border)', fontSize: 12 }}>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                    <span style={{ color: 'var(--text-muted)', fontFamily: 'monospace' }}>{fmtChangedAt(r.changed_at)}</span>
                    {r.labels.map((l) => <span key={l} className="badge badge-secondary">{l}</span>)}
                  </div>
                  <div style={{ marginTop: 3 }}>
                    <i className="fas fa-user-pen" style={{ color: 'var(--primary)', marginRight: 6 }} />
                    By <strong>{actorText(r)}</strong>
                  </div>
                  {diffs.length > 0 && (
                    <table style={{ marginTop: 6, borderCollapse: 'collapse', width: '100%' }}>
                      <tbody>
                        {diffs.map((d) => (
                          <tr key={d.label}>
                            <td style={{ padding: '2px 8px 2px 0', color: 'var(--text-muted)', whiteSpace: 'nowrap', verticalAlign: 'top', width: 1 }}>{d.label}</td>
                            <td style={{ padding: '2px 0', verticalAlign: 'top' }}>
                              <span style={{ color: 'var(--danger)', textDecoration: 'line-through', textDecorationColor: 'rgba(0,0,0,0.25)' }}>{d.from}</span>
                              <i className="fas fa-arrow-right" style={{ margin: '0 8px', fontSize: 10, color: 'var(--text-muted)' }} />
                              <span style={{ color: 'var(--success)', fontWeight: 600 }}>{d.to}</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  {r.reason && (
                    <div style={{ marginTop: 4 }}>
                      <span style={{ color: 'var(--text-muted)' }}>Reason: </span>{r.reason}
                    </div>
                  )}
                  {r.legacy && (
                    <div className="form-hint" style={{ marginTop: 4 }}>Recorded before 30 Nov 2026: only the parts shown were kept.</div>
                  )}
                </div>
              );
            })}
          </div>
        );
      })}
    </Modal>
  );
}
