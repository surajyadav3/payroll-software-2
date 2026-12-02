import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import * as XLSX from 'xlsx';
import Header from '@/components/Header';
import { showToast } from '@/components/Toast';
import { useAuth } from '@/context/AuthContext';
import { useOutletView } from '@/context/OutletViewContext';
import { listPayrollEmployees } from '@/services/employeeService';
import { fetchTenantAttendanceInRange } from '@/services/attendanceService';
import { fetchHolidaysInRange } from '@/services/holidayService';
import { fetchApprovedLeavesForMonth, fetchLeaveSandwichDays } from '@/services/leaveService';
import { listLeaveTypes } from '@/services/leaveLedgerService';
import { fetchPayrollMonthInputs, fetchMonthPayslipDays, savePayrollMonthInputs, subscribePayrollMonthInputs } from '@/services/payrollMonthInputsService';
import { calendarPaidDays } from '@/lib/paidDays';
import { dateStr, todayStr, monthLabel, fullName, scopedToOutlet, isRaniwalaNonPayrollLogin, isRaniwalaTenant, isHrSupport } from '@/lib/helpers';

// Days either side of the month the sandwich rule looks at (same as Run Payroll).
const EDGE_DAYS = 3;
// A number that shows its dates on hover.
const HOVER_NUM = { cursor: 'help', borderBottom: '1px dotted var(--text-muted)' };
const PRESENT_LIMITS = [0, 1, 2, 3, 5, 7, 10, 15];
const DEFAULT_LIMIT = 5;

const WEEKDAY = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** 'YYYY-MM-DD' → 'Mon 5 Oct'. */
const shortDate = (ds) => {
  const d = new Date(`${ds}T00:00:00`);
  return `${WEEKDAY[d.getDay()]} ${d.getDate()} ${MONTH[d.getMonth()]}`;
};
/** Hover text for a list of `{ date, days, why }`: one line per day. */
const datesTitle = (heading, list) => (list.length
  ? [heading, ...list.map((x) => `${shortDate(x.date)} — ${x.why}${x.days !== 1 ? ` (${x.days} day)` : ''}`)].join('\n')
  : `${heading}\nNone`);
/** For the Excel sheet: '5 Oct Absent; 6 Oct Mispunch'. */
const datesText = (list) => list.map((x) => `${Number(x.date.slice(8, 10))} ${MONTH[Number(x.date.slice(5, 7)) - 1]} ${x.why}${x.days !== 1 ? ` (${x.days})` : ''}`).join('; ');
// Unpaid dates that are a weekly off / holiday (sandwich rule, or no present day).
const isOffDate = (x) => x.why.startsWith('Weekly off') || x.why.startsWith('Holiday');

const fmtDays = (n) => (n == null ? '—' : Number.isInteger(n) ? String(n) : Number(n).toFixed(1).replace(/\.0$/, ''));

/** The last 12 months, newest first, as { month (0-based), year }. */
function recentMonths() {
  const now = new Date();
  return Array.from({ length: 12 }, (_, i) => {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    return { month: d.getMonth(), year: d.getFullYear() };
  });
}

/**
 * Raniwala: employees who came in on few or no days of a month, with the
 * days they are paid for (user, 3 Nov 2026). Paid days are Run Payroll's own
 * calculation (calendarPaidDays): weekly offs and holidays between two
 * absences are not paid (sandwich rule), and with no present day at all no
 * weekly off or holiday is paid — only approved paid leave. Where HR set the
 * month's paid days on Run Payroll, or the payslip is processed, that is
 * what the employee gets, and what the employee sees on My Attendance / the app.
 */
export default function LowAttendancePage() {
  const { tenant, profile } = useAuth();
  // HR (not HR Support, which has no payroll) sets paid days right here — the
  // same saved figure as Run Payroll's Paid Days / Late Deduction boxes.
  const canEdit = profile?.role === 'admin' && !isHrSupport(profile);
  // Attendance paid days next to the final figure: full HR only. HR Support
  // sees what is paid; a gap is HR's to settle (Difference › Attendance Difference).
  const showAttendance = !isHrSupport(profile);
  const { outlets, outletProfileIds, ready: outletsReady } = useOutletView();
  const months = useMemo(recentMonths, []);
  const [monthKey, setMonthKey] = useState(`${months[0].year}-${months[0].month}`);
  const [year, month] = monthKey.split('-').map(Number);
  const [limit, setLimit] = useState(DEFAULT_LIMIT); // null = everyone
  const [outletIds, setOutletIds] = useState(() => new Set()); // empty = all outlets
  const [search, setSearch] = useState('');
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  // Row being edited: { id, paid, late } (strings as typed). paid = after the late days.
  const [editing, setEditing] = useState(null);
  const [saving, setSaving] = useState(false);
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const load = useCallback(async () => {
    if (!tenant || outletsReady === false || !isRaniwalaTenant(tenant)) { setLoading(false); return; }
    setLoading(true);
    setEditing(null);
    try {
      const monthStart = dateStr(new Date(year, month, 1));
      const monthEnd = dateStr(new Date(year, month + 1, 0));
      const today = todayStr();
      const from = dateStr(new Date(year, month, 1 - EDGE_DAYS));
      const to = dateStr(new Date(year, month + 1, EDGE_DAYS));
      const [empsRes, attRes, holsRes, leavesRes, typesRes, sandRes, inputsRes, slipsRes] = await Promise.all([
        listPayrollEmployees(tenant.id, monthStart),
        // Days after today have no rows yet: stop there.
        fetchTenantAttendanceInRange(tenant.id, from, to < today ? to : today),
        fetchHolidaysInRange(tenant.id, from, to),
        fetchApprovedLeavesForMonth(tenant.id, month, year, EDGE_DAYS),
        listLeaveTypes(tenant.id),
        fetchLeaveSandwichDays(tenant.id, month, year),
        fetchPayrollMonthInputs(tenant.id, month, year),
        fetchMonthPayslipDays(tenant.id, month, year),
      ]);
      const failed = [empsRes, attRes, holsRes, leavesRes, sandRes].find((r) => r.error);
      if (failed) showToast('Could not load everything — reload the page: ' + failed.error.message, 'error');

      const outletById = Object.fromEntries((outlets || []).map((o) => [o.id, o]));
      const unpaidLeaveTypes = (typesRes.data || []).filter((t) => t.is_paid === false).map((t) => t.name);
      const attBy = {};
      (attRes.data || []).forEach((a) => { (attBy[a.profile_id] ||= {})[a.date] = a; });
      const leavesBy = {};
      (leavesRes.data || []).forEach((l) => { (leavesBy[l.profile_id] ||= []).push(l); });
      const sandBy = {};
      (sandRes.data || []).forEach((s) => { (sandBy[s.profile_id] ||= []).push(s); });
      const hr = inputsRes.data || { paidDays: {}, lateDays: {} };
      const slips = slipsRes.data || {};

      const emps = scopedToOutlet(empsRes.data || [], outletProfileIds, 'id')
        // The HR and Management logins are not paid; nobody who joins after the month.
        .filter((e) => !isRaniwalaNonPayrollLogin(e) && !(e.join_date && e.join_date > monthEnd));
      const built = emps.map((emp) => {
        const r = calendarPaidDays({
          year, month, emp, tenant, outlet: outletById[emp.outlet_id],
          attByDate: attBy[emp.id] || {},
          holidays: holsRes.data || [],
          leaves: leavesBy[emp.id] || [],
          unpaidLeaveTypes, today,
          sandwichDays: sandBy[emp.id] || [],
          edgeDays: EDGE_DAYS,
        });
        const hrPaid = hr.paidDays[emp.id] ?? null;
        const hrLate = hr.lateDays[emp.id] ?? null;
        const slip = slips[emp.id] || null;
        // What they get: the payslip once processed, else HR's figure, else attendance.
        let finalPaid = r.paidBeforeLate;
        let source = 'Attendance';
        if (slip) { finalPaid = slip.paidDays; source = 'Payslip'; } else if (hrPaid != null || hrLate != null) {
          finalPaid = Math.max(0, (hrPaid ?? r.paidBeforeLate) - (hrLate || 0));
          source = 'Set by HR';
        }
        return {
          emp,
          outletName: outletById[emp.outlet_id]?.name || '—',
          presentDays: r.presentDays,
          unpaidDays: r.unpaidDays,
          unpaidOffDays: r.sandwichDates.length,
          presentDates: r.presentDates,
          unpaidDates: r.unpaidDates,
          unpaidOffDates: r.unpaidDates.filter(isOffDate),
          neverPresent: r.neverPresent,
          daysCounted: r.daysCounted,
          attendancePaid: r.paidBeforeLate,
          hrPaid, hrLate, finalPaid, source,
        };
      });
      setRows(built);
      setRunning(today >= monthStart && today <= monthEnd);
    } catch (err) {
      console.error(err);
      showToast('Could not load the month: ' + (err.message || err), 'error');
    } finally {
      setLoading(false);
    }
  }, [tenant, outlets, outletProfileIds, outletsReady, year, month]);

  useEffect(() => { load(); }, [load]);

  const toggleOutlet = (id) => {
    setOutletIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  // Live: a figure HR saves on Run Payroll (or this page in another tab)
  // shows here at once (20261103_2). The row being edited is left alone.
  const editingIdRef = useRef(null);
  editingIdRef.current = editing?.id || null;
  useEffect(() => {
    if (!tenant?.id || !isRaniwalaTenant(tenant)) return undefined;
    return subscribePayrollMonthInputs({ tenantId: tenant.id }, (row) => {
      if (Number(row.year) !== year || Number(row.month) !== month + 1) return;
      if (row.profile_id === editingIdRef.current) return;
      const num = (v) => (v === null || v === undefined ? null : Number(v));
      applyHr(row.profile_id, num(row.paid_days), num(row.late_days));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenant?.id, year, month]);

  const startEdit = (r) => {
    setEditing({ id: r.emp.id, paid: fmtDays(r.finalPaid), late: r.hrLate ? fmtDays(r.hrLate) : '' });
  };

  // Lay a saved HR figure over one row (null paid + null late = back to attendance).
  const applyHr = (id, hrPaid, hrLate) => {
    setRows((prev) => prev.map((r) => {
      // A processed payslip is final; nothing laid over it.
      if (r.emp.id !== id || r.source === 'Payslip') return r;
      const set = hrPaid != null || hrLate != null;
      return {
        ...r, hrPaid, hrLate,
        finalPaid: set ? Math.max(0, (hrPaid ?? r.attendancePaid) - (hrLate || 0)) : r.attendancePaid,
        source: set ? 'Set by HR' : 'Attendance',
      };
    }));
  };

  const saveEdit = async () => {
    const paid = Number(editing.paid);
    const late = editing.late.trim() === '' ? 0 : Number(editing.late);
    const half = (n) => Number.isFinite(n) && Math.round(n * 2) === n * 2;
    if (editing.paid.trim() === '' || !half(paid) || paid < 0 || paid > daysInMonth) {
      showToast(`Paid days must be between 0 and ${daysInMonth}, in steps of 0.5`, 'error');
      return;
    }
    if (!half(late) || late < 0 || paid + late > daysInMonth) {
      showToast('Late days must be 0 or more in steps of 0.5, and paid + late days no more than the month', 'error');
      return;
    }
    // Stored as Run Payroll stores it: paid days before the late cut, and the late days.
    const hrPaid = paid + late;
    const hrLate = late > 0 ? late : null;
    setSaving(true);
    const { error } = await savePayrollMonthInputs(tenant.id, month, year, [{ profile_id: editing.id, paid_days: hrPaid, late_days: hrLate }]);
    setSaving(false);
    if (error) { showToast('Could not save: ' + error.message, 'error'); return; }
    applyHr(editing.id, hrPaid, hrLate);
    setEditing(null);
    showToast('Paid days saved — the employee sees them on My Attendance and in the app', 'success');
  };

  // Back to the attendance figure (clears HR's paid days and late days).
  const resetEdit = async (r) => {
    setSaving(true);
    const { error } = await savePayrollMonthInputs(tenant.id, month, year, [{ profile_id: r.emp.id, paid_days: null, late_days: null }]);
    setSaving(false);
    if (error) { showToast('Could not reset: ' + error.message, 'error'); return; }
    applyHr(r.emp.id, null, null);
    setEditing(null);
    showToast('Back to the attendance figure', 'success');
  };

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows
      .filter((r) => outletIds.size === 0 || outletIds.has(r.emp.outlet_id))
      .filter((r) => limit == null || r.presentDays <= limit)
      .filter((r) => !q || fullName(r.emp).toLowerCase().includes(q) || String(r.emp.employee_id || '').toLowerCase().includes(q))
      .sort((a, b) => a.presentDays - b.presentDays || fullName(a.emp).localeCompare(fullName(b.emp)));
  }, [rows, outletIds, limit, search]);

  const zeroCount = shown.filter((r) => r.presentDays === 0).length;
  const hrSetCount = shown.filter((r) => r.source !== 'Attendance').length;
  const outletLabel = outletIds.size === 0
    ? 'All Outlets'
    : (outlets || []).filter((o) => outletIds.has(o.id)).map((o) => o.name).join(' + ');

  const exportExcel = () => {
    const data = shown.map((r) => ({
      'EMP Code': r.emp.employee_id || '',
      Name: fullName(r.emp),
      Outlet: r.outletName,
      Department: r.emp.department || '',
      'Present Days': r.presentDays,
      'Present Dates': datesText(r.presentDates),
      'Unpaid Days': r.unpaidDays,
      'Unpaid Dates': datesText(r.unpaidDates),
      'Unpaid Weekly Offs / Holidays': r.unpaidOffDays,
      ...(showAttendance ? {
        'Paid Days (attendance)': r.attendancePaid,
        'HR Paid Days': r.hrPaid ?? '',
        'HR Late Days': r.hrLate ?? '',
      } : {}),
      'Paid Days (final)': r.finalPaid,
      'Paid Days From': r.source,
      Note: r.neverPresent ? 'No present day — only paid leave is paid' : '',
    }));
    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Low Attendance');
    const tag = outletIds.size === 0 ? 'All_Outlets' : outletLabel.replace(/[^A-Za-z0-9]+/g, '_');
    XLSX.writeFile(wb, `Low_Attendance_${year}_${String(month + 1).padStart(2, '0')}_${tag}.xlsx`);
  };

  const monthParam = `${year}-${String(month + 1).padStart(2, '0')}`;

  // Raniwala's paid-days rules (calendar month, sandwich rule) only.
  if (tenant && !isRaniwalaTenant(tenant)) {
    return (
      <div className="page-container">
        <Header title="Low Attendance" breadcrumb="Dashboard / Attendance / Low Attendance" />
        <div className="card" style={{ marginTop: 20, padding: 32, color: 'var(--text-muted)' }}>This page is not set up for your company.</div>
      </div>
    );
  }

  return (
    <div className="page-container">
      <Header
        title="Low Attendance"
        breadcrumb="Dashboard / Attendance / Low Attendance"
        actions={(
          <button className="btn btn-outline" onClick={exportExcel} disabled={loading || shown.length === 0}>
            <i className="fas fa-file-excel" style={{ marginRight: 6 }} />
            Export to Excel
          </button>
        )}
      />

      <div className="card" style={{ marginTop: 20 }}>
        <div className="card-header" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <select className="form-select" style={{ maxWidth: 190 }} value={monthKey} onChange={(e) => setMonthKey(e.target.value)} aria-label="Month">
            {months.map((m) => (
              <option key={`${m.year}-${m.month}`} value={`${m.year}-${m.month}`}>{monthLabel(m.month, m.year)}</option>
            ))}
          </select>
          <select
            className="form-select" style={{ maxWidth: 200 }} aria-label="Present days"
            value={limit == null ? 'all' : String(limit)}
            onChange={(e) => setLimit(e.target.value === 'all' ? null : Number(e.target.value))}
          >
            {PRESENT_LIMITS.map((n) => (
              <option key={n} value={n}>{n === 0 ? 'Present 0 days' : `Present ${n} days or less`}</option>
            ))}
            <option value="all">Everyone</option>
          </select>
          <input
            className="form-input" style={{ maxWidth: 220 }} placeholder="Search name or EMP code"
            value={search} onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        {/* Outlet filter: All, or any mix of outlets. */}
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', padding: '12px 20px', borderBottom: '1px solid var(--border)' }}>
          <button
            type="button"
            className={`btn btn-sm ${outletIds.size === 0 ? 'btn-primary' : 'btn-outline'}`}
            onClick={() => setOutletIds(new Set())}
          >
            All Outlets
          </button>
          {(outlets || []).map((o) => (
            <button
              key={o.id}
              type="button"
              className={`btn btn-sm ${outletIds.has(o.id) ? 'btn-primary' : 'btn-outline'}`}
              onClick={() => toggleOutlet(o.id)}
              aria-pressed={outletIds.has(o.id)}
            >
              {o.name}
            </button>
          ))}
        </div>

        <div style={{ display: 'flex', gap: 28, padding: '14px 20px', borderBottom: '1px solid var(--border)', flexWrap: 'wrap', alignItems: 'center' }}>
          {[
            ['Employees listed', shown.length, 'var(--primary)'],
            ['Present 0 days', zeroCount, 'var(--danger)'],
            ['Paid days set by HR / payslip', hrSetCount, 'var(--purple)'],
          ].map(([label, val, color]) => (
            <div key={label} style={{ textAlign: 'center', minWidth: 52 }}>
              <div style={{ fontSize: 22, fontWeight: 700, color }}>{val}</div>
              <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{label}</div>
            </div>
          ))}
          <div style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-muted)', maxWidth: 520, textAlign: 'right' }}>
            {monthLabel(month, year)} · {outletLabel}
            {running && ' · month in progress, counted till today'}
            <br />
            Weekly offs and holidays between two absences are not paid (sandwich rule). With no present day in
            the month, no weekly off or holiday is paid — only approved paid leave.
          </div>
        </div>

        {loading ? (
          <div style={{ textAlign: 'center', padding: 60 }}><div className="spinner" /></div>
        ) : shown.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 48, color: 'var(--text-muted)' }}>
            No employee {limit == null ? '' : limit === 0 ? 'with 0 present days ' : `present ${limit} days or less `}in {monthLabel(month, year)}.
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>EMP Code</th>
                  <th>Employee</th>
                  <th>Outlet</th>
                  <th style={{ textAlign: 'right' }} title="Days the employee came in: Present / Late = 1, Half Day = ½ (worked weekly offs count; leave does not). Hover a number for the dates.">Present Days</th>
                  <th style={{ textAlign: 'right' }} title="Every day NOT paid this month: no punch / Absent, Mispunch, Pending Approval, unpaid leave, half of a Half Day, days before joining / after exit — plus the Unpaid Offs. Paid days = days in month − Unpaid Days. Hover a number for the dates.">Unpaid Days</th>
                  <th style={{ textAlign: 'right' }} title="The weekly offs (Sundays) and holidays inside Unpaid Days: not paid because of the sandwich rule (no punch on both sides) or because the employee has no present day in the month. Hover a number for the dates.">Unpaid Offs</th>
                  {showAttendance && <th style={{ textAlign: 'right' }} title="Paid days worked out from attendance, before any late deduction">Paid Days (attendance)</th>}
                  <th style={{ textAlign: 'right' }} title="What the employee is paid for — the payslip, else HR's figure on Run Payroll less late days, else attendance. The employee sees this figure on My Attendance and in the app.">Paid Days (final)</th>
                  <th>From</th>
                  {canEdit && <th style={{ width: 1 }} />}
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={r.emp.id}>
                    <td style={{ fontFamily: 'monospace', fontSize: 13 }}>{r.emp.employee_id || '—'}</td>
                    <td>
                      <Link to={`/employee-calendar?emp=${r.emp.id}&month=${monthParam}`} title="Open this month on Employee Calendar">
                        {fullName(r.emp)}
                      </Link>
                      {r.emp.exit_date && <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>Exit {r.emp.exit_date}</div>}
                      {r.neverPresent && <div style={{ fontSize: 11, color: 'var(--danger)' }}>No present day — only paid leave is paid</div>}
                    </td>
                    <td>{r.outletName}</td>
                    <td style={{ textAlign: 'right', fontWeight: 700, color: r.presentDays === 0 ? 'var(--danger)' : undefined }}>
                      <span style={HOVER_NUM} title={datesTitle(`Present days of ${fullName(r.emp)}`, r.presentDates)}>{fmtDays(r.presentDays)}</span>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <span style={HOVER_NUM} title={datesTitle(`Unpaid days of ${fullName(r.emp)}`, r.unpaidDates)}>{fmtDays(r.unpaidDays)}</span>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <span style={HOVER_NUM} title={datesTitle(`Unpaid weekly offs / holidays of ${fullName(r.emp)}`, r.unpaidOffDates)}>{fmtDays(r.unpaidOffDays)}</span>
                    </td>
                    {showAttendance && <td style={{ textAlign: 'right' }}>{fmtDays(r.attendancePaid)}<span style={{ color: 'var(--text-muted)', fontSize: 11 }}> / {r.daysCounted}</span></td>}
                    {editing?.id === r.emp.id ? (
                      <td style={{ textAlign: 'right' }}>
                        <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end', alignItems: 'center', flexWrap: 'wrap' }}>
                          <label style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            Paid
                            <input
                              type="number" className="form-input" min={0} max={daysInMonth} step={0.5} autoFocus
                              style={{ width: 72, marginLeft: 4, padding: '4px 6px' }}
                              value={editing.paid}
                              onChange={(e) => setEditing((ed) => ({ ...ed, paid: e.target.value }))}
                              onKeyDown={(e) => { if (e.key === 'Enter') saveEdit(); if (e.key === 'Escape') setEditing(null); }}
                            />
                          </label>
                          <label style={{ fontSize: 11, color: 'var(--text-muted)' }} title="Late deduction days — already taken off the paid days you type">
                            Late
                            <input
                              type="number" className="form-input" min={0} step={0.5}
                              style={{ width: 60, marginLeft: 4, padding: '4px 6px' }}
                              value={editing.late} placeholder="0"
                              onChange={(e) => setEditing((ed) => ({ ...ed, late: e.target.value }))}
                              onKeyDown={(e) => { if (e.key === 'Enter') saveEdit(); if (e.key === 'Escape') setEditing(null); }}
                            />
                          </label>
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>of {daysInMonth} · after late days</div>
                      </td>
                    ) : (
                      <td style={{ textAlign: 'right', fontWeight: 700, color: 'var(--success)' }}>
                        {fmtDays(r.finalPaid)}
                        {showAttendance && r.source === 'Set by HR' && r.hrLate ? (
                          <div style={{ fontSize: 11, fontWeight: 400, color: 'var(--text-muted)' }}>
                            {fmtDays(r.hrPaid ?? r.attendancePaid)} − {fmtDays(r.hrLate)} late
                          </div>
                        ) : null}
                      </td>
                    )}
                    <td style={{ fontSize: 12, color: r.source === 'Attendance' ? 'var(--text-muted)' : 'var(--purple)' }}>{r.source}</td>
                    {canEdit && (
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {r.source === 'Payslip' ? (
                          <span style={{ fontSize: 11, color: 'var(--text-muted)' }} title="Payroll for this month is processed — change it on Run Payroll">Processed</span>
                        ) : editing?.id === r.emp.id ? (
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button className="btn btn-sm btn-primary" onClick={saveEdit} disabled={saving}>{saving ? 'Saving…' : 'Save'}</button>
                            <button className="btn btn-sm btn-outline" onClick={() => setEditing(null)} disabled={saving}>Cancel</button>
                            {r.source === 'Set by HR' && (
                              <button className="btn btn-sm btn-outline" onClick={() => resetEdit(r)} disabled={saving} title="Clear HR's figure and go back to the attendance paid days">
                                Reset
                              </button>
                            )}
                          </div>
                        ) : (
                          <button className="btn btn-sm btn-outline" onClick={() => startEdit(r)} disabled={saving || !!editing} title="Set this employee's paid days for the month">
                            <i className="fas fa-pen" style={{ marginRight: 4 }} />Edit
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
