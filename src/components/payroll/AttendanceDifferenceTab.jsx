import { useCallback, useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import StatCard from '@/components/StatCard';
import { showToast } from '@/components/Toast';
import { useAuth } from '@/context/AuthContext';
import { useOutletView } from '@/context/OutletViewContext';
import { listPayrollEmployees } from '@/services/employeeService';
import { fetchTenantAttendanceInRange } from '@/services/attendanceService';
import { fetchHolidaysInRange } from '@/services/holidayService';
import { fetchApprovedLeavesForMonth, fetchLeaveSandwichDays } from '@/services/leaveService';
import { listLeaveTypes } from '@/services/leaveLedgerService';
import { fetchPayrollMonthInputs } from '@/services/payrollMonthInputsService';
import { fetchPayslipsByMonth, fetchPayslipProfileIds } from '@/services/payrollService';
import {
  fetchAttendanceArrearReviews, approveAttendanceArrear, dismissAttendanceArrear, reopenAttendanceArrear, fetchArrearStatuses,
} from '@/services/attendanceArrearService';
import { calendarPaidDays, RANIWALA_SHEET_SETTLED_MONTHS } from '@/lib/paidDays';
import { parseBreakdown, RANIWALA_SPLIT_MONTHS } from '@/lib/raniwalaPayroll';
import { dateStr, todayStr, fmt, fullName, monthLabel, scopedToOutlet, isHrSupport } from '@/lib/helpers';

const muted = { color: 'var(--text-muted)' };
const small = { fontSize: 11, ...muted };
const EDGE_DAYS = 3; // same as Run Payroll / Low Attendance
// Reviewed from October 2026 (user, 21 Nov 2026). September was paid in two
// runs from HR's own signed-off sheet, so its attendance was aligned to the slip.
const FIRST_MONTH = '2026-10';
const pad = (n) => String(n).padStart(2, '0');
const half = (n) => Math.round(n * 2) / 2;
const fmtDays = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, ''));
const signedDays = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${fmtDays(Math.abs(n))}`;
// The month before this one, the usual one to review.
const lastMonth = () => {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const key = `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  return key < FIRST_MONTH ? FIRST_MONTH : key;
};

/**
 * Difference › Attendance Difference (Raniwala, full HR only): a processed
 * month whose attendance now gives other paid days than the payslip — a
 * regularisation or leave approved after the run, a figure HR typed on Run
 * Payroll, … The employee, HR Support and the HR portal all show the
 * payslip's paid days (what was paid); only here does HR see the gap, and
 * nothing moves until HR decides, per employee:
 *   Approve → an "Arrear" due in the NEXT month's payroll: days owed are
 *             added (pay), days overpaid deducted, at the slip's per-day
 *             rate (gross, or the actual gross where one is set, ÷ days in
 *             the month — the rate the late deduction uses);
 *   Dismiss → the payslip stands.
 * Attendance is compared after HR's late deduction days, so a late cut HR
 * chose is not a difference.
 */
export default function AttendanceDifferenceTab() {
  const { tenant, profile } = useAuth();
  const { outlets, outletProfileIds, ready: outletsReady } = useOutletView();
  const [ym, setYm] = useState(lastMonth());
  const [year, month] = [Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1];
  const next = new Date(year, month + 1, 1);
  const [nextMonth, nextYear] = [next.getMonth(), next.getFullYear()];
  const [rows, setRows] = useState([]);
  const [slipCount, setSlipCount] = useState(0);
  const [nextProcessed, setNextProcessed] = useState(new Set());
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(null);
  const [showAll, setShowAll] = useState(false);
  const monthText = monthLabel(month, year);
  const nextText = monthLabel(nextMonth, nextYear);
  const fullHr = !isHrSupport(profile);
  const tooEarly = ym < FIRST_MONTH || RANIWALA_SHEET_SETTLED_MONTHS.includes(ym) || !!RANIWALA_SPLIT_MONTHS[ym];

  const load = useCallback(async () => {
    if (!tenant || !fullHr || outletsReady === false || tooEarly) { setRows([]); setLoading(false); return; }
    setLoading(true);
    try {
      const monthStart = dateStr(new Date(year, month, 1));
      const today = todayStr();
      const from = dateStr(new Date(year, month, 1 - EDGE_DAYS));
      const to = dateStr(new Date(year, month + 1, EDGE_DAYS));
      const [slipsRes, empsRes, attRes, holsRes, leavesRes, typesRes, sandRes, inputsRes, reviewsRes, nextRes] = await Promise.all([
        fetchPayslipsByMonth(tenant.id, month, year),
        listPayrollEmployees(tenant.id, monthStart),
        fetchTenantAttendanceInRange(tenant.id, from, to < today ? to : today),
        fetchHolidaysInRange(tenant.id, from, to),
        fetchApprovedLeavesForMonth(tenant.id, month, year, EDGE_DAYS),
        listLeaveTypes(tenant.id),
        fetchLeaveSandwichDays(tenant.id, month, year),
        fetchPayrollMonthInputs(tenant.id, month, year),
        fetchAttendanceArrearReviews(tenant.id, month, year),
        fetchPayslipProfileIds(tenant.id, nextMonth, nextYear),
      ]);
      const failed = [slipsRes, empsRes, attRes, holsRes, leavesRes, sandRes, reviewsRes].find((r) => r.error);
      if (failed) showToast('Could not load everything — reload the page: ' + failed.error.message, 'error');

      // The latest slip per employee (a month can have two runs).
      const slipBy = {};
      [...(slipsRes.data || [])].sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
        .forEach((s) => { slipBy[s.profile_id] = s; });
      const reviews = reviewsRes.data || {};
      const statusRes = await fetchArrearStatuses(Object.values(reviews).map((r) => r.salary_addition_id).filter(Boolean));
      const arrearStatus = statusRes.data || {};

      const outletById = Object.fromEntries((outlets || []).map((o) => [o.id, o]));
      const unpaidLeaveTypes = (typesRes.data || []).filter((t) => t.is_paid === false).map((t) => t.name);
      const attBy = {};
      (attRes.data || []).forEach((a) => { (attBy[a.profile_id] ||= {})[a.date] = a; });
      const leavesBy = {};
      (leavesRes.data || []).forEach((l) => { (leavesBy[l.profile_id] ||= []).push(l); });
      const sandBy = {};
      (sandRes.data || []).forEach((s) => { (sandBy[s.profile_id] ||= []).push(s); });
      const hrLate = inputsRes.data?.lateDays || {};

      const emps = scopedToOutlet(empsRes.data || [], outletProfileIds, 'id').filter((e) => slipBy[e.id]);
      setSlipCount(emps.length);
      setNextProcessed(nextRes.data || new Set());
      setRows(emps.map((emp) => {
        const slip = slipBy[emp.id];
        const rani = parseBreakdown(slip).raniwala || {};
        const r = calendarPaidDays({
          year, month, emp, tenant, outlet: outletById[emp.outlet_id],
          attByDate: attBy[emp.id] || {}, holidays: holsRes.data || [], leaves: leavesBy[emp.id] || [],
          unpaidLeaveTypes, today, sandwichDays: sandBy[emp.id] || [], edgeDays: EDGE_DAYS,
        });
        const late = Number(hrLate[emp.id] || 0);
        const attendanceDays = Math.max(0, r.paidBeforeLate - late);
        const paidDays = Number(slip.work_days || 0);
        const diff = half(attendanceDays - paidDays);
        const monthDays = Number(rani.monthDays || slip.total_work_days || new Date(year, month + 1, 0).getDate());
        const gross = Number(rani.actualGross) > 0 ? Number(rani.actualGross) : Number(rani.grossSalary || slip.ctc || 0);
        const perDay = monthDays ? gross / monthDays : 0;
        const review = reviews[emp.id] || null;
        // An approved review whose arrear was removed on the Arrears tab is open again.
        const live = review && (review.decision === 'dismissed' || (review.salary_addition_id && arrearStatus[review.salary_addition_id]));
        return {
          emp, late, attendanceDays, paidDays, diff, perDay,
          amount: Math.round(Math.abs(diff) * perDay),
          review: live ? review : null,
          arrearPaid: live && arrearStatus[review.salary_addition_id] === 'Paid',
        };
      }));
    } catch (err) {
      console.error(err);
      showToast('Could not load the month: ' + (err.message || err), 'error');
    } finally {
      setLoading(false);
    }
  }, [tenant, fullHr, outlets, outletProfileIds, outletsReady, tooEarly, year, month, nextMonth, nextYear]);

  useEffect(() => { load(); }, [load]);

  const open = rows.filter((r) => r.diff !== 0 && !r.review);
  // Default: what still needs HR (open) or is on its way (approved, not yet in a slip).
  // "Show all" adds the closed ones: kept as paid, or already paid / deducted.
  const shown = useMemo(() => rows
    .filter((r) => (showAll
      ? r.diff !== 0 || r.review
      : (r.diff !== 0 && !r.review) || (r.review?.decision === 'approved' && !r.arrearPaid)))
    .sort((a, b) => String(a.emp.employee_id || '').localeCompare(String(b.emp.employee_id || ''), undefined, { numeric: true })),
  [rows, showAll]);
  const owed = open.filter((r) => r.diff > 0).reduce((t, r) => t + r.amount, 0);
  const over = open.filter((r) => r.diff < 0).reduce((t, r) => t + r.amount, 0);

  const base = (r) => ({ profileId: r.emp.id, month, year, attendanceDays: r.attendanceDays, paidDays: r.paidDays, diffDays: r.diff });

  const approve = async (r) => {
    const pay = r.diff > 0;
    if (!confirm(`${pay ? 'Pay' : 'Deduct'} ${fmt(r.amount)} (${fmtDays(Math.abs(r.diff))} day${Math.abs(r.diff) === 1 ? '' : 's'}) `
      + `as Arrear in ${nextText} payroll for ${fullName(r.emp)}?`)) return;
    setBusy(r.emp.id);
    const reason = `Attendance difference ${monthText}: attendance ${fmtDays(r.attendanceDays)} vs paid ${fmtDays(r.paidDays)} days (${signedDays(r.diff)})`;
    const { error } = await approveAttendanceArrear(tenant.id, profile.id, {
      ...base(r), amount: r.amount, arrearMonth: nextMonth, arrearYear: nextYear, reason,
    });
    setBusy(null);
    if (error) return showToast('Could not approve: ' + error.message, 'error');
    showToast(nextProcessed.has(r.emp.id)
      ? `Approved — ${nextText} is already processed for this employee: revert and process it again to include the arrear`
      : `Approved — ${nextText} payroll ${pay ? 'pays' : 'deducts'} it as Arrear`, 'success');
    load();
  };

  const dismiss = async (r) => {
    if (!confirm(`Keep ${fullName(r.emp)}'s ${monthText} payslip as it is (${fmtDays(r.paidDays)} paid days) — no arrear?`)) return;
    setBusy(r.emp.id);
    const { error } = await dismissAttendanceArrear(tenant.id, profile.id, base(r));
    setBusy(null);
    if (error) return showToast('Could not save: ' + error.message, 'error');
    showToast('Kept as paid', 'success');
    load();
  };

  const reopen = async (r) => {
    const msg = r.review.decision === 'approved'
      ? `Remove the ${fmt(r.review.amount)} arrear due in ${monthLabel(r.review.arrear_month - 1, r.review.arrear_year)} and review ${fullName(r.emp)} again?`
      : `Review ${fullName(r.emp)}'s ${monthText} difference again?`;
    if (!confirm(msg)) return;
    setBusy(r.emp.id);
    const { error } = await reopenAttendanceArrear(r.review);
    setBusy(null);
    if (error) return showToast('Could not undo: ' + error.message, 'error');
    load();
  };

  const exportExcel = () => {
    const ws = XLSX.utils.json_to_sheet(shown.map((r) => ({
      'EMP CODE': r.emp.employee_id || '',
      NAME: fullName(r.emp),
      DEPARTMENT: r.emp.department || '',
      'PAID DAYS (PAYSLIP)': r.paidDays,
      'PAID DAYS (ATTENDANCE)': r.attendanceDays,
      'LATE DAYS': r.late || '',
      DIFFERENCE: r.diff,
      'ARREAR (₹)': (r.diff < 0 ? -1 : 1) * (r.review?.decision === 'approved' ? Number(r.review.amount) : r.amount),
      STATUS: !r.review ? 'Waiting for HR' : r.review.decision === 'dismissed' ? 'Kept as paid'
        : r.arrearPaid ? `Paid in ${monthLabel(r.review.arrear_month - 1, r.review.arrear_year)}`
          : `Approved — due in ${monthLabel(r.review.arrear_month - 1, r.review.arrear_year)}`,
    })));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Attendance Difference');
    XLSX.writeFile(wb, `attendance_difference_${ym}.xlsx`);
  };

  if (!fullHr) return <div className="card"><div className="card-body" style={muted}>For HR only.</div></div>;

  return (
    <>
      <div className="stats-row" style={{ gridTemplateColumns: 'repeat(3, 1fr)' }}>
        <StatCard icon="fa-user-clock" iconColor="blue" value={open.length} label={`Waiting for your decision (${monthText})`} />
        <StatCard icon="fa-arrow-up" iconColor="green" value={fmt(owed)} label="Owed to employees (open)" />
        <StatCard icon="fa-arrow-down" iconColor="red" value={fmt(over)} label="Paid over attendance (open)" />
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div style={{ padding: '12px 20px', fontSize: 13 }}>
          Employees, HR Support and the HR portal all show the paid days on the payslip — what was paid. Here, and only
          here, HR sees where today&apos;s attendance (after HR&apos;s late days) gives a different figure for a processed month.
          Nothing is paid or deducted until you <b>Approve</b> it: it then goes into <b>{nextText}</b> payroll as an Arrear
          (owed days added, extra days deducted, at the slip&apos;s per-day rate). <b>Keep as paid</b> closes it with no arrear.
        </div>
      </div>

      <div className="filter-bar" style={{ alignItems: 'flex-end', gap: 12 }}>
        <div className="form-group" style={{ margin: 0 }}>
          <label className="form-label">Processed month</label>
          <input className="form-input" type="month" min={FIRST_MONTH} value={ym}
            onChange={(e) => e.target.value && setYm(e.target.value < FIRST_MONTH ? FIRST_MONTH : e.target.value)} />
        </div>
        <label style={{ fontSize: 13, display: 'flex', gap: 6, alignItems: 'center' }}>
          <input type="checkbox" checked={showAll} onChange={(e) => setShowAll(e.target.checked)} /> Also show closed (kept as paid, already paid)
        </label>
        <div style={{ marginLeft: 'auto' }}>
          <button className="btn btn-outline" onClick={exportExcel} disabled={!shown.length}><i className="fas fa-file-excel" /> Export</button>
        </div>
      </div>

      {loading ? (
        <div style={{ padding: 40, textAlign: 'center', ...muted }}><div className="spinner" style={{ margin: '0 auto 16px' }} />Loading…</div>
      ) : tooEarly ? (
        <div className="card"><div className="card-body" style={muted}>Differences are reviewed from October 2026 onwards.</div></div>
      ) : (
        <div className="card">
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Employee</th>
                  <th style={{ textAlign: 'right' }} title="Paid days on the payslip — what the employee was paid for and sees">Paid (payslip)</th>
                  <th style={{ textAlign: 'right' }} title="Paid days worked out from attendance today, less HR's late deduction days">Attendance</th>
                  <th style={{ textAlign: 'right' }}>Difference</th>
                  <th style={{ textAlign: 'right' }}>Arrear</th>
                  <th>Status</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {shown.length === 0 ? (
                  <tr><td colSpan={7} style={{ textAlign: 'center', padding: 40, ...muted }}>
                    {slipCount ? `Attendance matches the payslips for ${monthText}` : `${monthText} payroll is not processed yet`}
                  </td></tr>
                ) : shown.map((r) => {
                  const pay = r.diff > 0;
                  const amount = r.review?.decision === 'approved' ? Number(r.review.amount) : r.amount;
                  const target = r.review?.arrear_month ? monthLabel(r.review.arrear_month - 1, r.review.arrear_year) : nextText;
                  return (
                    <tr key={r.emp.id}>
                      <td>
                        <div className="emp-name">{fullName(r.emp)}</div>
                        <div style={small}>{[r.emp.employee_id, r.emp.department].filter(Boolean).join(' · ')}</div>
                      </td>
                      <td style={{ textAlign: 'right', fontWeight: 700 }}>{fmtDays(r.paidDays)}</td>
                      <td style={{ textAlign: 'right' }}>
                        {fmtDays(r.attendanceDays)}
                        {r.late ? <div style={small}>after {fmtDays(r.late)} late</div> : null}
                      </td>
                      <td style={{ textAlign: 'right', fontWeight: 700, color: r.diff > 0 ? 'var(--success)' : r.diff < 0 ? 'var(--danger)' : undefined }}>
                        {signedDays(r.diff)}
                      </td>
                      <td style={{ textAlign: 'right', fontWeight: 700, color: pay ? 'var(--success)' : 'var(--danger)' }}>
                        {r.diff === 0 && !r.review ? '—' : `${pay ? '+' : '−'}${fmt(amount)}`}
                        <div style={{ ...small, fontWeight: 400 }}>{fmt(r.perDay)}/day</div>
                      </td>
                      <td>
                        {!r.review ? <span className="badge badge-warning">Waiting for HR</span>
                          : r.review.decision === 'dismissed' ? <span className="badge badge-info">Kept as paid</span>
                            : r.arrearPaid ? <span className="badge badge-success">{pay ? 'Paid' : 'Deducted'} in {target}</span>
                              : (
                                <>
                                  <span className="badge badge-success">Approved · due in {target}</span>
                                  {nextProcessed.has(r.emp.id) && <div style={{ ...small, color: 'var(--warning)' }}>{target} already processed — revert + process again</div>}
                                </>
                              )}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {!r.review ? (
                          r.diff !== 0 && (
                            <div style={{ display: 'flex', gap: 6 }}>
                              <button className="btn btn-sm btn-primary" disabled={busy === r.emp.id} onClick={() => approve(r)}
                                title={`${pay ? 'Pay' : 'Deduct'} it as Arrear in ${nextText} payroll`}>
                                <i className="fas fa-check" /> Approve
                              </button>
                              <button className="btn btn-sm btn-outline" disabled={busy === r.emp.id} onClick={() => dismiss(r)}>Keep as paid</button>
                            </div>
                          )
                        ) : !r.arrearPaid && (
                          <button className="btn btn-sm btn-outline" disabled={busy === r.emp.id} onClick={() => reopen(r)}
                            title={r.review.decision === 'approved' ? 'Remove the arrear and decide again' : 'Decide again'}>
                            <i className="fas fa-undo" /> Undo
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </>
  );
}
