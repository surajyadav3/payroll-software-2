import { useEffect, useState } from 'react';
import { dateStr, todayStr, isRaniwalaTenant } from '@/lib/helpers';
import { calendarPaidDays, namedLeaveByDate } from '@/lib/paidDays';
import { fetchEmployeeSandwichInputs } from '@/services/leaveService';
import { fetchMonthPaidDays, subscribePayrollMonthInputs } from '@/services/payrollMonthInputsService';

const EDGE_DAYS = 3; // same as Run Payroll's SANDWICH_EDGE_DAYS
const EMPTY = {
  absent: new Set(), leave: new Set(), halfPresent: new Set(), namedLeave: {}, paidDays: null, daysCounted: null, running: false, through: null,
  source: null, attendancePaidDays: null, lateDays: null, neverPresent: false, presentDays: null,
};

const fmtDays = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, ''));

const RULE = 'Weekly offs, holidays and paid leave are paid; absent days, unpaid leave and weekly offs / holidays '
  + 'between two absences (sandwich rule) are not. No present day in the month: only paid leave is paid.';

/**
 * The Paid Days box: `{ value, label, title, note }`, or null when there is none.
 * From attendance: "Paid Days till 31 Oct" while the month runs, "Paid Days (of 30)" after.
 * Once HR set the month's paid days on Run Payroll, or the payslip is out,
 * that figure, with a note saying where it comes from.
 * `showAttendance`: full HR only — the attendance figure next to HR's /
 * the payslip's. The employee and HR Support see only what is paid; a gap is
 * HR's to settle (Difference › Attendance Difference, 20261121_3).
 * `forOther`: someone else's figure (the L1's view of a member, 20261122_1),
 * so the note doesn't say "your".
 */
export function paidDaysBox(monthPay, { showAttendance = false, forOther = false } = {}) {
  if (monthPay?.paidDays == null) return null;
  const value = fmtDays(monthPay.paidDays);
  const fromAtt = showAttendance && monthPay.attendancePaidDays != null ? fmtDays(monthPay.attendancePaidDays) : null;
  if (monthPay.source === 'payslip') {
    return {
      value,
      label: `Paid Days (of ${monthPay.daysCounted})`,
      title: `The paid days on this month's payslip.${fromAtt != null ? ` Attendance alone gives ${fromAtt}.` : ''}`,
      note: forOther ? 'From the payslip' : 'From your payslip',
    };
  }
  if (monthPay.source === 'hr') {
    const late = monthPay.lateDays ? `, after ${fmtDays(monthPay.lateDays)} late deduction day${monthPay.lateDays === 1 ? '' : 's'}` : '';
    return {
      value,
      label: monthPay.running ? 'Paid Days' : `Paid Days (of ${monthPay.daysCounted})`,
      title: `Set by HR on Run Payroll${late}.${fromAtt != null ? ` Attendance alone gives ${fromAtt}.` : ''} ${RULE}`,
      note: `Set by HR${late}${fromAtt != null && fromAtt !== value ? ` · attendance ${fromAtt}` : ''}`,
    };
  }
  const till = monthPay.through
    ? new Date(`${monthPay.through}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })
    : '';
  return {
    value,
    label: monthPay.running ? `Paid Days${till ? ` till ${till}` : ''}` : `Paid Days (of ${monthPay.daysCounted})`,
    title: `Days paid for, as Run Payroll counts them. ${RULE} HR's late deduction, if any, comes off on the payslip.`,
    note: monthPay.neverPresent ? 'No present day this month' : null,
  };
}

/**
 * One employee's month (0-indexed) as Raniwala's Run Payroll pays it, for the
 * attendance screens — the same calendarPaidDays call, on the same data:
 * - paidDays: what the employee is paid for. The payslip's days once there
 *   is one (source 'payslip'; same for HR, HR Support and the employee,
 *   20261121_2); else the
 *   paid days HR typed on Run Payroll less HR's late deduction days (source
 *   'hr', month_paid_days 20261103_1); else worked out from attendance
 *   (source 'attendance'), till today while the month runs, before any late
 *   deduction. No present day in the month = only approved paid leave is
 *   paid (user, 3 Nov 2026), so a month with no attendance at all is 0, as
 *   Run Payroll now counts it.
 * - attendancePaidDays: the attendance figure, whatever the source.
 * - absent: weekly offs / holidays the sandwich rule made unpaid (between two
 *   absences, or between leaves with no balance left), or all of them when
 *   the employee never came in (`neverPresent`).
 * - leave: weekly offs / holidays between two leaves, charged to the balance.
 * - namedLeave: { [date]: label } — Own Marriage / Misfortune Leave (paid in
 *   full) and Unpaid Leave days, shown by name (paidDays NAMED_LEAVES). Raniwala.
 * Raniwala only (paidDays) / sandwich rule on (absent, leave); else empty.
 */
export function useMonthPaidDays({ tenant, employee, outlet, year, month, reloadKey = 0 }) {
  const [state, setState] = useState(EMPTY);
  // Bumped when HR saves this employee's figure for this month anywhere
  // (Run Payroll, Low Attendance) — the box follows at once (20261103_2).
  const [liveKey, setLiveKey] = useState(0);
  const raniwala = isRaniwalaTenant(tenant);
  const on = raniwala || !!tenant?.sandwich_rule_enabled;
  const empId = employee?.id;
  const outletOffDays = String(outlet?.weekly_off_days ?? '');

  useEffect(() => {
    if (!raniwala || !empId) return undefined;
    return subscribePayrollMonthInputs({ profileId: empId }, (row) => {
      if (Number(row.year) === year && Number(row.month) === month + 1) setLiveKey((k) => k + 1);
    });
  }, [raniwala, empId, year, month]);

  useEffect(() => {
    if (!on || !empId || year == null || month == null) { setState(EMPTY); return; }
    let cancelled = false;
    const from = dateStr(new Date(year, month, 1 - EDGE_DAYS));
    const to = dateStr(new Date(year, month + 1, EDGE_DAYS));
    Promise.all([
      fetchEmployeeSandwichInputs(tenant.id, empId, from, to),
      raniwala ? fetchMonthPaidDays(empId, month, year) : Promise.resolve(null),
    ]).then(([inp, set]) => {
      if (cancelled || inp.error) return;
      const today = todayStr();
      const r = calendarPaidDays({
        year, month, emp: employee, tenant, outlet,
        attByDate: Object.fromEntries(inp.attendance.map((a) => [a.date, a])),
        holidays: inp.holidays, leaves: inp.leaves, unpaidLeaveTypes: inp.unpaidLeaveTypes,
        today, sandwichDays: inp.sandwichDays, edgeDays: EDGE_DAYS,
      });
      const absent = new Set(r.sandwichDates);
      const leave = new Set(inp.sandwichDays.filter((s) => s.paid && !absent.has(s.date)).map((s) => s.date));

      const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;
      const daysInMonth = new Date(year, month + 1, 0).getDate();
      const monthEnd = `${monthKey}-${String(daysInMonth).padStart(2, '0')}`;
      const running = today >= `${monthKey}-01` && today <= monthEnd;
      const attendancePaidDays = r.paidBeforeLate;
      let paidDays = attendancePaidDays;
      let daysCounted = r.daysCounted;
      let source = 'attendance';
      let lateDays = null;
      if (set?.slipPaidDays != null) {
        paidDays = set.slipPaidDays;
        daysCounted = set.slipMonthDays || daysInMonth;
        source = 'payslip';
      } else if (set && (set.hrPaidDays != null || set.hrLateDays != null)) {
        // HR's paid days are before the late cut, as on Run Payroll.
        lateDays = set.hrLateDays || 0;
        paidDays = Math.max(0, (set.hrPaidDays ?? attendancePaidDays) - lateDays);
        source = 'hr';
      }
      // The last day counted: today once it is punched / an off day, else yesterday.
      const through = r.daysCounted > 0 ? `${monthKey}-${String(r.daysCounted).padStart(2, '0')}` : null;
      setState({
        absent, leave, halfPresent: new Set(raniwala ? r.halfPresentDates || [] : []),
        namedLeave: raniwala ? namedLeaveByDate(inp.leaves, `${monthKey}-01`, monthEnd, inp.unpaidLeaveTypes, inp.sandwichDays) : {},
        paidDays: raniwala ? paidDays : null, daysCounted, running, through,
        source: raniwala ? source : null, attendancePaidDays: raniwala ? attendancePaidDays : null,
        lateDays, neverPresent: !!r.neverPresent, presentDays: r.presentDays,
      });
    });
    return () => { cancelled = true; };
    // employee / outlet objects change identity on every reload; the fields that matter are listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, raniwala, tenant?.id, empId, employee?.join_date, employee?.exit_date, employee?.outlet_id, employee?.weekly_holiday,
    outlet?.id, outletOffDays, year, month, reloadKey, liveKey]);

  return state;
}
