import React, { useEffect, useState, useCallback, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import * as XLSX from 'xlsx';
import Header from '@/components/Header';
import { showToast } from '@/components/Toast';
import { useAuth } from '@/context/AuthContext';
import { useOutletView } from '@/context/OutletViewContext';
import { listActiveEmployees } from '@/services/employeeService';
import { fetchMyMonthAttendance, fetchEmployeeProfileInfo, fetchTeamAttendance, fetchAllTenantAttendance, fetchAttendanceChangeHistory } from '@/services/attendanceService';
import { fetchHolidaysInRange } from '@/services/holidayService';
import { fetchTenantLeaveBalances } from '@/services/leaveLedgerService';
import {
  fmt, fmtTime12, fmtDuration, dateStr, monthLabel, fullName, scopedToOutlet, isTenantWeeklyOff,
  holidayForEmployee, isBeforeJoining, isShortDay, MONTHLY_LATE_HIGHLIGHT_LIMIT, toTitleCase, probationInfo, isRaniwalaTenant, raniwalaPayableOtHours,
  earlyLateKindLabel, earlyLateDayNote, comparePunches, isHrSupport, isManagementLogin,
} from '@/lib/helpers';
import ExtraHoursCell from '@/components/ExtraHoursCell';
import { AttendanceContent } from '@/pages/employee/MyAttendancePage';
import EditAttendanceDayModal from '@/components/EditAttendanceDayModal';
import AttendanceHistoryModal from '@/components/AttendanceHistoryModal';
import { useMonthPaidDays, paidDaysBox } from '@/hooks/useMonthPaidDays';
import { showsNamedLeave, showsSandwichAbsent, UNPAID_LEAVE_LABEL } from '@/lib/paidDays';

function getFirstIn(punches) {
  return (punches || [])
    .filter(p => p.punch_type === 'in')
    .sort(comparePunches)[0]?.punch_time || null;
}

function getLastOut(punches) {
  const outs = (punches || []).filter(p => p.punch_type === 'out').sort(comparePunches);
  return outs[outs.length - 1]?.punch_time || null;
}

// `source` ('app'/'device'/'manual') of the punch getFirstIn/getLastOut
// picked — used only to show HR the small "via App" indicator, so this stays
// separate from the two functions above rather than changing their (widely
// reused, export-facing) string-returning shape.
function getFirstInSource(punches) {
  return (punches || [])
    .filter(p => p.punch_type === 'in')
    .sort(comparePunches)[0]?.source || null;
}

function getLastOutSource(punches) {
  const outs = (punches || []).filter(p => p.punch_type === 'out').sort(comparePunches);
  return outs[outs.length - 1]?.source || null;
}

const STATUS_COLOR = {
  Present: 'var(--success)',
  Late: 'var(--accent)',
  'Half Day': 'var(--warning)',
  Mispunch: 'var(--danger)',
  Absent: 'var(--danger)',
  Leave: 'var(--purple)',
  Holiday: 'var(--info, #0ea5e9)',
  'Pending Approval': 'var(--warning)',
  'Weekly Off': 'var(--info, #0ea5e9)',
};

const now = new Date();

export default function EmployeeCalendarPage() {
  const { tenant, profile } = useAuth();
  const { outlets, outletProfileIds } = useOutletView();
  // Outlet lookup for weekly-off resolution — an outlet's own weekly_off_days
  // (e.g. Raniwala's Delhi outlet off Monday) overrides the tenant-wide
  // default (Sunday), so "Weekend" must be resolved per employee, not off
  // the tenant alone.
  const outletById = Object.fromEntries(outlets.map((o) => [o.id, o]));
  const [viewMode, setViewMode] = useState('employee'); // 'employee' | 'date'
  // By-employee layout: 'table' (HR day list) or 'calendar' (the employee's
  // own My Attendance screen, exactly as they see it).
  const [empLayout, setEmpLayout] = useState('table');
  const [employees, setEmployees] = useState([]);
  // ?emp=<profile id>&month=YYYY-MM opens one employee's month (Low Attendance links here).
  const [searchParams] = useSearchParams();
  const linkMonth = /^\d{4}-\d{2}$/.test(searchParams.get('month') || '') ? searchParams.get('month') : null;
  const [selectedId, setSelectedId] = useState(searchParams.get('emp') || '');
  const [records, setRecords] = useState([]);
  const [monthHolidays, setMonthHolidays] = useState([]);
  const [empProfile, setEmpProfile] = useState(null);
  const [earnedLeave, setEarnedLeave] = useState(null);
  const [loadingEmps, setLoadingEmps] = useState(true);
  const [loading, setLoading] = useState(false);
  // Raniwala HR edits a day right here (20261031_2): { date, rec, status }.
  const [editDay, setEditDay] = useState(null);
  const [reloadKey, setReloadKey] = useState(0);
  // Raniwala HR / HR Support: attendance change history (20261130_2).
  // { employee (null = all), year, month, focusDate } while the panel is open.
  const [historyFor, setHistoryFor] = useState(null);
  const [changedDates, setChangedDates] = useState(() => new Set());

  // By-date mode: only absent/late employees for one selected date
  const [dateForList, setDateForList] = useState(dateStr(now));
  const [dateRecords, setDateRecords] = useState([]);
  const [dateHolidays, setDateHolidays] = useState([]);
  const [loadingDateList, setLoadingDateList] = useState(false);
  const [dateMonthAtt, setDateMonthAtt] = useState([]); // whole calendar month of dateForList, all employees — for the >3-late highlight
  const [viewMonth, setViewMonth] = useState(linkMonth ? Number(linkMonth.slice(5, 7)) - 1 : now.getMonth()); // 0-based
  const [viewYear, setViewYear] = useState(linkMonth ? Number(linkMonth.slice(0, 4)) : now.getFullYear());
  const [searchTerm, setSearchTerm] = useState('');
  const [showDropdown, setShowDropdown] = useState(false);
  const searchRef = useRef(null);

  // Keep the search box text in sync with the selected employee
  useEffect(() => {
    if (!selectedId) { setSearchTerm(''); return; }
    const emp = employees.find(e => e.id === selectedId);
    if (emp) setSearchTerm(fullName(emp));
  }, [selectedId, employees]);

  // Close the search dropdown when clicking outside it
  useEffect(() => {
    function handleClickOutside(e) {
      if (searchRef.current && !searchRef.current.contains(e.target)) setShowDropdown(false);
    }
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const filteredEmployees = employees.filter((emp) => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return true;
    const name = fullName(emp).toLowerCase();
    const dept = (emp.department || '').toLowerCase();
    const code = `${emp.employee_id || ''} ${emp.essl_employee_code || ''}`.toLowerCase();
    return name.includes(q) || dept.includes(q) || code.includes(q);
  });

  useEffect(() => {
    if (!tenant) return;
    setLoadingEmps(true);
    listActiveEmployees(tenant.id).then(({ data }) => {
      // Management (owners') logins have no attendance: never listed here.
      const scoped = scopedToOutlet(data || [], outletProfileIds, 'id').filter((e) => !isManagementLogin(e));
      setEmployees(scoped);
      setSelectedId((prev) => (prev && scoped.some((e) => e.id === prev) ? prev : ''));
      setLoadingEmps(false);
    });
  }, [tenant, outletProfileIds]);

  // When employee changes: fetch profile, reset to current month
  useEffect(() => {
    if (!selectedId) { setEmpProfile(null); setRecords([]); return; }
    setViewMonth(now.getMonth());
    setViewYear(now.getFullYear());
    fetchEmployeeProfileInfo(selectedId).then(({ profile }) => setEmpProfile(profile));
  }, [selectedId]);

  // Raniwala: the employee's Earned Leave balance today (same ledger as Leave
  // Balances and the app); Comp Off comes with the profile above.
  useEffect(() => {
    setEarnedLeave(null);
    if (!selectedId || !tenant || !isRaniwalaTenant(tenant)) return;
    let cancelled = false;
    fetchTenantLeaveBalances(tenant.id, [selectedId]).then(({ data, error }) => {
      if (cancelled) return;
      if (error) return showToast('Could not load leave balance: ' + error.message, 'error');
      const rows = data.filter((b) => b.leave_type && !b.leave_type.is_unlimited && /earned/i.test(b.leave_type.name));
      setEarnedLeave(rows.reduce((s, b) => s + Number(b.balance || 0), 0));
    });
    return () => { cancelled = true; };
  }, [selectedId, tenant]);

  // When employee or month/year changes: fetch that month's records
  useEffect(() => {
    if (!selectedId) return;
    setLoading(true);
    fetchMyMonthAttendance(selectedId, viewYear, viewMonth).then(({ data, error }) => {
      if (error) showToast(error.message, 'error');
      else setRecords(data || []);
    }).finally(() => setLoading(false));
  }, [selectedId, viewMonth, viewYear, reloadKey]);

  // The month's holidays — a holiday of the employee's outlet is not an absence.
  useEffect(() => {
    if (!tenant) return;
    fetchHolidaysInRange(tenant.id, dateStr(new Date(viewYear, viewMonth, 1)), dateStr(new Date(viewYear, viewMonth + 1, 0)))
      .then(({ data }) => setMonthHolidays(data || []));
  }, [tenant, viewMonth, viewYear]);

  // By-date mode: fetch every employee's attendance for the selected date and
  // keep only Absent/Late — the reverse of the by-employee view above (one
  // date, many employees, instead of one employee, many dates).
  useEffect(() => {
    if (!tenant || viewMode !== 'date' || !dateForList) return;
    setLoadingDateList(true);
    Promise.all([
      fetchTeamAttendance(tenant.id, dateForList),
      fetchHolidaysInRange(tenant.id, dateForList, dateForList),
    ]).then(([{ records: recs, error }, holRes]) => {
      if (error) showToast(error.message, 'error');
      else setDateRecords(scopedToOutlet(recs || [], outletProfileIds, 'profile_id'));
      setDateHolidays(holRes.data || []);
    }).finally(() => setLoadingDateList(false));
  }, [tenant, viewMode, dateForList, outletProfileIds]);

  // Whole calendar month containing dateForList, all employees — used only to
  // count each employee's Late days this month for the repeat-offender highlight.
  useEffect(() => {
    if (!tenant || viewMode !== 'date' || !dateForList) return;
    const d = new Date(dateForList);
    fetchAllTenantAttendance(tenant.id, d.getFullYear(), d.getMonth()).then(({ data }) => setDateMonthAtt(data || []));
  }, [tenant, viewMode, dateForList]);

  const dateMonthLateCountByProfile = (() => {
    const counts = {};
    dateMonthAtt.forEach((r) => {
      if (r.status !== 'Late') return;
      counts[r.profile_id] = (counts[r.profile_id] || 0) + 1;
    });
    return counts;
  })();

  const dateModeRows = (() => {
    const byProfile = Object.fromEntries(dateRecords.map((r) => [r.profile_id, r]));
    const listDay = new Date(dateForList);
    return employees
      .filter((emp) => !isBeforeJoining(emp, dateForList))
      .map((emp) => {
        const rec = byProfile[emp.id];
        // No punch on the employee's own effective weekly-off day (outlet
        // override, e.g. Raniwala's Delhi off Monday, falling back to the
        // tenant default) or on their outlet's holiday is not an absence.
        const isWeekend = !rec && isTenantWeeklyOff(listDay, tenant, outletById[emp.outlet_id], emp);
        const holiday = !rec && holidayForEmployee(dateHolidays, dateForList, emp, outletById[emp.outlet_id]);
        const status = rec?.status || (holiday ? 'Holiday' : isWeekend ? 'Weekend' : 'Absent');
        const lateThisMonth = dateMonthLateCountByProfile[emp.id] || 0;
        return {
          emp, status,
          clockIn: rec ? getFirstIn(rec.punches) : null,
          rawHours: rec?.total_hours || null,
          isRepeatLate: lateThisMonth > MONTHLY_LATE_HIGHLIGHT_LIMIT,
          lateThisMonth,
        };
      })
      .filter((r) => r.status === 'Absent' || r.status === 'Late')
      .sort((a, b) => fullName(a.emp).localeCompare(fullName(b.emp)));
  })();

  const downloadDateModeList = () => {
    if (!dateModeRows.length) return showToast('No absent/late employees for this date', 'warning');
    const headers = ['#', 'Employee Name', 'Department', 'Designation', 'Status', 'Clock In', 'Hours', 'Late This Month'];
    const rows = dateModeRows.map((r, i) => [
      i + 1, fullName(r.emp), r.emp.department || '', r.emp.designation || '',
      r.status, r.clockIn ? fmtTime12(r.clockIn) : '', r.rawHours ?? '', r.lateThisMonth,
    ]);
    const ws = XLSX.utils.aoa_to_sheet([headers, ...rows]);
    ws['!cols'] = [{ wch: 5 }, { wch: 24 }, { wch: 18 }, { wch: 20 }, { wch: 10 }, { wch: 12 }, { wch: 8 }, { wch: 14 }];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Absent & Late');
    XLSX.writeFile(wb, `absent_late_${dateForList}.xlsx`);
  };

  // Build month options from join date (or 12 months back) to current month, newest first
  const monthOptions = () => {
    const opts = [];
    let startY = now.getFullYear(), startM = now.getMonth() - 11; // default: 12 months back
    if (startM < 0) { startY--; startM += 12; }

    if (empProfile?.join_date) {
      const [jy, jm] = empProfile.join_date.split('-').map(Number);
      // Use whichever is earlier: join date or 12-months-back default
      const joinIsEarlier = jy < startY || (jy === startY && jm - 1 < startM);
      if (joinIsEarlier) { startY = jy; startM = jm - 1; }
    }

    let y = now.getFullYear(), m = now.getMonth();
    while (y > startY || (y === startY && m >= startM)) {
      opts.push({ year: y, month: m, label: monthLabel(m, y) });
      if (--m < 0) { m = 11; y--; }
    }
    return opts;
  };

  // Selected employee's own outlet — its weekly_off_days override (e.g.
  // Raniwala's Delhi outlet off Monday) takes precedence over the tenant
  // default (Sunday) for every weekend computation below.
  const selectedEmp = employees.find((e) => e.id === selectedId);
  const selectedOutlet = outletById[selectedEmp?.outlet_id];
  const raniwala = isRaniwalaTenant(tenant);
  const canEdit = raniwala && ['admin', 'superadmin'].includes(profile?.role);
  // Change history: HR and HR Support (both role admin) — not managers,
  // Management or employees (20261130_2).
  const canSeeHistory = canEdit;

  // Days of the shown month someone changed, for the row history icon.
  useEffect(() => {
    setChangedDates(new Set());
    if (!canSeeHistory || !selectedId || !tenant?.id) return undefined;
    let cancelled = false;
    const from = dateStr(new Date(viewYear, viewMonth, 1));
    const to = dateStr(new Date(viewYear, viewMonth + 1, 0));
    fetchAttendanceChangeHistory(tenant.id, from, to, selectedId)
      .then((rows) => { if (!cancelled) setChangedDates(new Set(rows.map((r) => r.date))); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [canSeeHistory, selectedId, tenant?.id, viewYear, viewMonth, reloadKey]);

  const openHistory = (employee, year, month, focusDate = null) => setHistoryFor({ employee, year, month, focusDate });

  // Build days for the selected month, latest first, skipping future dates
  // and the days before the employee joined.
  const buildDays = () => {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const days = [];
    for (let d = daysInMonth; d >= 1; d--) {
      const cur = new Date(viewYear, viewMonth, d);
      if (cur > today) continue;
      const ds = dateStr(cur);
      if (isBeforeJoining(selectedEmp, ds)) continue;
      days.push({ date: ds, rec: records.find(r => r.date === ds) || null, dayObj: cur });
    }
    return days;
  };

  const days = buildDays();

  // As Run Payroll pays the month: weekly offs the sandwich rule turned into
  // an absence / leave, and (Raniwala) the paid days so far.
  const monthPay = useMonthPaidDays({
    tenant, employee: selectedEmp, outlet: selectedOutlet, year: viewYear, month: viewMonth, reloadKey,
  });
  // Attendance vs paid: full HR only — not HR Support, not a manager.
  const paidBox = paidDaysBox(monthPay, { showAttendance: ['admin', 'superadmin'].includes(profile?.role) && !isHrSupport(profile) });

  // A day with no attendance row: the employee's outlet holiday, their weekly
  // off, else an absence. A weekly off / holiday the sandwich rule took (or,
  // with no present day in the month, every one of them) is Absent / Leave.
  // A half-day leave date with no punch / Absent: Half Day, the other half
  // marked present (paidDays' HALF_LEAVE_PRESENT_FROM).
  // A weekly off / holiday the sandwich rule left unpaid is Absent, even with
  // the 'Leave' row the DB writes between two unpaid leaves.
  const sandwichAbsent = (rec, date) => showsSandwichAbsent(monthPay.absent, date, rec);
  // Own Marriage / Misfortune Leave (also when HR switched an Earned Leave to
  // one): 'Leave', never Absent, paid in full. Unpaid Leave (or Earned Leave
  // past its balance): 'Leave', not paid. dayLabel names them.
  const leaveLabel = (rec, date) => (!sandwichAbsent(rec, date) && showsNamedLeave(monthPay.namedLeave[date], rec)
    ? monthPay.namedLeave[date] : null);
  const dayStatus = (rec, dayObj, date) => (sandwichAbsent(rec, date) ? 'Absent' : leaveLabel(rec, date) ? 'Leave' : null)
    || (monthPay.halfPresent.has(date) ? 'Half Day' : rec?.status)
    || (monthPay.absent.has(date) ? 'Absent' : monthPay.leave.has(date) ? 'Leave'
      : holidayForEmployee(monthHolidays, date, selectedEmp, selectedOutlet) ? 'Holiday'
      : isTenantWeeklyOff(dayObj, tenant, selectedOutlet, selectedEmp) ? 'Weekend'
        : 'Absent');
  // The status as shown / exported: a special leave day reads its type.
  const dayLabel = (rec, dayObj, date) => leaveLabel(rec, date) || dayStatus(rec, dayObj, date);

  // Month summary stats. An untouched weekly off is skipped, but one the
  // employee actually punched on counts like any other worked day.
  // holiday: a paid holiday the employee did not work (outlet holiday or one HR
  // set), not taken by the sandwich rule — paid like a present day (Raniwala).
  const stats = { present: 0, holiday: 0, absent: 0, halfDay: 0, late: 0, leave: 0, unpaidLeave: 0, earlyLate: 0, mispunch: 0, otHours: 0, compOff: 0 };
  days.forEach(({ rec, dayObj, date }) => {
    if (rec) {
      if (selectedEmp?.overtime_applicable) {
        stats.otHours += raniwalaPayableOtHours(rec.total_hours, isTenantWeeklyOff(dayObj, tenant, selectedOutlet, selectedEmp), rec.half_leave_work, rec.after_shift_hours);
      }
      stats.compOff += Number(rec.comp_off_credit) || 0;
    }
    const s = dayStatus(rec, dayObj, date);
    if (s === 'Holiday') { stats.holiday++; return; } // outlet holiday, or HR set it as one (20261128_4)
    if (!rec && s !== 'Absent' && s !== 'Leave' && s !== 'Half Day') return;
    if (s === 'Weekly Off') return; // HR set it as a weekly off (20261126_6)
    if (s === 'Present') stats.present++;
    else if (s === 'Late') { stats.present++; stats.late++; }
    else if (s === 'Half Day') stats.halfDay++;
    else if (s === 'Mispunch') stats.mispunch++;
    else if (s === 'Leave' && leaveLabel(rec, date) === UNPAID_LEAVE_LABEL) stats.unpaidLeave++;
    else if (s === 'Leave') stats.leave++;
    else stats.absent++;
    if (rec?.early_late_flag) stats.earlyLate++;
  });

  const exportToExcel = () => {
    if (!empProfile) return;
    const empName = tenant?.uppercase_user_data ? fullName(empProfile) : toTitleCase(fullName(empProfile));
    const wsData = [
      [`Employee: ${empName}`],
      [`Month: ${monthLabel(viewMonth, viewYear)}`],
      [`Generated: ${new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`],
      [],
      ['Date', 'Day', 'Status', 'Clock In', 'Clock Out', 'Hours', 'Early/Late'],
    ];
    days.forEach(({ date, rec, dayObj }) => {
      wsData.push([
        date,
        dayObj.toLocaleDateString('en-IN', { weekday: 'short' }),
        dayLabel(rec, dayObj, date),
        rec ? (getFirstIn(rec.punches) || '') : '',
        rec ? (getLastOut(rec.punches) || '') : '',
        rec?.total_hours ? fmtDuration(rec.total_hours) : '',
        rec?.early_late_flag || rec?.early_late_graced
          ? (tenant?.early_late_grace_minutes ? earlyLateDayNote(rec).badge : (rec.early_late_flag ? 'Counted' : 'Graced'))
          : '',
      ]);
    });
    const ws = XLSX.utils.aoa_to_sheet(wsData);
    ws['!cols'] = [{ wch: 14 }, { wch: 6 }, { wch: 18 },{ wch: 12 }, { wch: 12 }, { wch: 14 }, { wch: 32 }];
    ws['!merges'] = [
      { s: { r: 0, c: 0 }, e: { r: 0, c: 6 } },
      { s: { r: 1, c: 0 }, e: { r: 1, c: 6 } },
      { s: { r: 2, c: 0 }, e: { r: 2, c: 6 } },
    ];
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Attendance');
    XLSX.writeFile(wb, `${empName.replace(/\s+/g, '_')}_${viewYear}_${String(viewMonth + 1).padStart(2, '0')}.xlsx`);
  };

  const options = monthOptions();

  return (
    <div className="page-container">
      <Header
        title="Employee Calendar"
        breadcrumb="Dashboard / Employee Calendar"
        actions={
          viewMode === 'employee' && selectedId ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {canSeeHistory && selectedEmp && (
                <button className="btn btn-outline" onClick={() => openHistory(selectedEmp, viewYear, viewMonth)}
                  title="Who changed this employee's attendance this month, when, why, and what it was before (HR only)">
                  <i className="fas fa-clock-rotate-left" style={{ marginRight: 6 }} />
                  History
                </button>
              )}
              {days.length > 0 && (
                <button className="btn btn-outline" onClick={exportToExcel}>
                  <i className="fas fa-file-excel" style={{ marginRight: 6 }} />
                  Export to Excel
                </button>
              )}
            </div>
          ) : viewMode === 'date' ? (
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {canSeeHistory && dateForList && (
                <button className="btn btn-outline"
                  onClick={() => openHistory(null, Number(dateForList.slice(0, 4)), Number(dateForList.slice(5, 7)) - 1, dateForList)}
                  title="Every employee's attendance changes on this date (and the whole month): who, when, why (HR only)">
                  <i className="fas fa-clock-rotate-left" style={{ marginRight: 6 }} />
                  Change History
                </button>
              )}
              <button className="btn btn-outline" onClick={downloadDateModeList} disabled={loadingDateList || dateModeRows.length === 0}>
                <i className="fas fa-download" style={{ marginRight: 6 }} />
                Download List
              </button>
            </div>
          ) : null
        }
      />

      <div style={{ display: 'flex', gap: 8, marginTop: 20 }}>
        <button className={`btn ${viewMode === 'employee' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setViewMode('employee')}>
          By Employee
        </button>
        <button className={`btn ${viewMode === 'date' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setViewMode('date')}>
          By Date (Absent &amp; Late)
        </button>
        {raniwala && (
          <Link className="btn btn-outline" to="/low-attendance" title="Employees present few or no days in a month, with their paid days">
            Low Attendance
          </Link>
        )}
      </div>

      {viewMode === 'date' && (
        <div className="card" style={{ marginTop: 16 }}>
          <div className="card-header" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Date:</span>
            <input
              type="date"
              className="form-select"
              style={{ maxWidth: 180 }}
              value={dateForList}
              max={dateStr(new Date())}
              onChange={(e) => setDateForList(e.target.value)}
            />
          </div>
          {loadingEmps || loadingDateList ? (
            <div style={{ textAlign: 'center', padding: 60 }}><div className="spinner" /></div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Employee</th>
                    <th>Department</th>
                    <th>Designation</th>
                    <th>Status</th>
                    <th>Clock In</th>
                    <th>Hours</th>
                  </tr>
                </thead>
                <tbody>
                  {dateModeRows.length === 0 ? (
                    <tr><td colSpan="6" style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>
                      No absent or late employees on {dateForList}.
                    </td></tr>
                  ) : dateModeRows.map((r) => {
                    const isShort = isShortDay(r.rawHours);
                    return (
                    <tr key={r.emp.id} style={r.isRepeatLate ? { background: 'var(--danger-light, #fee2e2)' } : undefined}>
                      <td>{fullName(r.emp)}</td>
                      <td>{r.emp.department || ''}</td>
                      <td>{r.emp.designation || ''}</td>
                      <td>
                        <span style={{
                          display: 'inline-block', padding: '2px 8px', borderRadius: 12, fontSize: 11, fontWeight: 600,
                          background: r.status === 'Absent' ? 'var(--danger-light, #fee2e2)' : 'var(--accent-light, #fef3c7)',
                          color: r.status === 'Absent' ? 'var(--danger)' : 'var(--accent)',
                        }}>
                          {r.status}
                        </span>
                        {r.isRepeatLate && (
                          <i className="fas fa-exclamation-triangle" style={{ marginLeft: 6, color: 'var(--danger)' }} title={`Late ${r.lateThisMonth}x this month`} />
                        )}
                      </td>
                      <td style={{ fontFamily: 'monospace' }}>{r.clockIn ? fmtTime12(r.clockIn) : '—'}</td>
                      <td style={isShort ? { color: 'var(--danger)', fontWeight: 700 } : undefined} title={isShort ? 'Worked less than 8 hr 30 min' : undefined}>
                        {r.rawHours ? `${r.rawHours}h` : '—'}{isShort && <i className="fas fa-triangle-exclamation" style={{ marginLeft: 6 }} />}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {viewMode === 'employee' && (
      <div className="card" style={{ marginTop: 16 }}>
        {/* Controls row */}
        <div className="card-header" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <h3 style={{ margin: 0, whiteSpace: 'nowrap' }}>Select Employee</h3>

          <div ref={searchRef} style={{ flex: 1, minWidth: 200, maxWidth: 340, position: 'relative' }}>
            <div style={{ position: 'relative' }}>
              <i className="fas fa-search" style={{
                position: 'absolute', left: 10, top: '50%', transform: 'translateY(-50%)',
                fontSize: 12, color: 'var(--text-muted)', pointerEvents: 'none',
              }} />
              <input
                type="text"
                className="form-select"
                style={{ paddingLeft: 28, width: '100%' }}
                placeholder={loadingEmps ? 'Loading employees…' : 'Search employee by name, EMP code or department…'}
                value={searchTerm}
                disabled={loadingEmps}
                onChange={e => {
                  setSearchTerm(e.target.value);
                  setShowDropdown(true);
                  if (!e.target.value) setSelectedId('');
                }}
                onFocus={() => setShowDropdown(true)}
              />
            </div>

            {showDropdown && !loadingEmps && (
              <div style={{
                position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 20,
                background: 'var(--bg-card)', border: '1px solid var(--border)', borderRadius: 8,
                marginTop: 4, maxHeight: 260, overflowY: 'auto',
                boxShadow: '0 4px 12px rgba(0,0,0,0.12)',
              }}>
                {filteredEmployees.length === 0 ? (
                  <div style={{ padding: '10px 14px', fontSize: 13, color: 'var(--text-muted)' }}>
                    No employees found.
                  </div>
                ) : filteredEmployees.map(emp => (
                  <div
                    key={emp.id}
                    onClick={() => {
                      setSelectedId(emp.id);
                      setSearchTerm(fullName(emp));
                      setShowDropdown(false);
                    }}
                    style={{
                      padding: '8px 14px', fontSize: 13, cursor: 'pointer',
                      background: emp.id === selectedId ? 'var(--primary-light, #ede9fe)' : 'transparent',
                    }}
                  >
                    {fullName(emp)}{emp.employee_id ? ` (${emp.employee_id})` : ''}{emp.department ? ` · ${emp.department}` : ''}
                  </div>
                ))}
              </div>
            )}
          </div>

          {selectedId && (
            <div style={{ display: 'flex', gap: 6 }}>
              <button className={`btn btn-sm ${empLayout === 'table' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setEmpLayout('table')}>
                <i className="fas fa-table-list" style={{ marginRight: 6 }} />Table
              </button>
              <button className={`btn btn-sm ${empLayout === 'calendar' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setEmpLayout('calendar')} title="The employee's own My Attendance calendar, exactly as they see it">
                <i className="fas fa-calendar-days" style={{ marginRight: 6 }} />As Employee Sees
              </button>
            </div>
          )}

          {selectedId && empLayout === 'table' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 12, color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>Month:</span>
              <select
                className="form-select"
                value={`${viewYear}-${viewMonth}`}
                onChange={e => {
                  const [y, m] = e.target.value.split('-').map(Number);
                  setViewYear(y);
                  setViewMonth(m);
                }}
                style={{ minWidth: 150 }}
              >
                {options.map(o => (
                  <option key={`${o.year}-${o.month}`} value={`${o.year}-${o.month}`}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
          )}

          {empProfile?.join_date && (
            <span style={{
              display: 'inline-flex', alignItems: 'center', gap: 6,
              background: 'var(--primary-light, #ede9fe)', color: 'var(--primary)',
              border: '1px solid var(--primary)', borderRadius: 20,
              padding: '3px 12px', fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap',
            }}>
              <i className="fas fa-calendar-check" />
              Date of Joining: {fmt.date(empProfile.join_date)}
            </span>
          )}
          {(() => {
            const prob = probationInfo(empProfile?.join_date, empProfile?.probation_months);
            if (!prob) return null;
            const done = prob.completed;
            return (
              <span style={{
                display: 'inline-flex', alignItems: 'center', gap: 6,
                background: done ? 'var(--success-light)' : 'var(--warning-light)', color: done ? 'var(--success)' : 'var(--warning)',
                border: `1px solid ${done ? 'var(--success)' : 'var(--warning)'}`, borderRadius: 20,
                padding: '3px 12px', fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap',
              }}>
                <i className={`fas ${done ? 'fa-check-circle' : 'fa-hourglass-half'}`} />
                Probation: {done ? 'Completed' : `completes ${fmt.date(prob.endsOn)}`}
              </span>
            );
          })()}
          {raniwala && selectedId && earnedLeave !== null && [
            ['fa-umbrella-beach', 'Earned Leave', earnedLeave],
            ['fa-business-time', 'Comp Off', Number(empProfile?.comp_off_balance || 0)],
          ].map(([icon, label, bal]) => {
            const tone = bal < 0 ? 'var(--danger)' : bal === 0 ? 'var(--text-muted)' : 'var(--purple)';
            return (
              <span key={label} title={`${label} balance today`} style={{
                display: 'inline-flex', alignItems: 'center', gap: 6,
                color: tone, border: `1px solid ${tone}`, borderRadius: 20,
                padding: '3px 12px', fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap',
              }}>
                <i className={`fas ${icon}`} />
                {label} balance: {Number.isInteger(bal) ? bal : bal.toFixed(1).replace(/\.0$/, '')}
              </span>
            );
          })}
        </div>

        {!selectedId && (
          <div style={{ textAlign: 'center', padding: 60, color: 'var(--text-muted)' }}>
            <i className="fas fa-user-clock" style={{ fontSize: 40, marginBottom: 12, display: 'block' }} />
            Select an employee to view their attendance.
          </div>
        )}

        {selectedId && empLayout === 'table' && loading && (
          <div style={{ textAlign: 'center', padding: 60 }}><div className="spinner" /></div>
        )}

        {selectedId && empLayout === 'calendar' && selectedEmp && (
          <div style={{ padding: '16px 4px 4px' }}>
            <AttendanceContent
              key={selectedId}
              employee={selectedEmp}
              readOnly
              reloadKey={reloadKey}
              onEditDay={canEdit ? (date, rec, status) => setEditDay({ date, rec, status }) : undefined}
              initialMonth={viewMonth}
              initialYear={viewYear}
              onMonthChange={(m, y) => { setViewMonth(m); setViewYear(y); }}
            />
          </div>
        )}

        {selectedId && empLayout === 'table' && !loading && (
          <>
            {/* Stats bar */}
            <div style={{ display: 'flex', gap: 28, padding: '14px 20px', borderBottom: '1px solid var(--border)', flexWrap: 'wrap' }}>
              {[
                ['Present', stats.present, 'var(--success)', false,
                  raniwala && stats.holiday ? `${stats.present} present + ${stats.holiday} paid holiday${stats.holiday === 1 ? '' : 's'}` : undefined,
                  raniwala && stats.holiday ? `with holidays: ${stats.present + stats.holiday}` : undefined],
                ...(raniwala ? [['Holiday', stats.holiday, 'var(--info, #0ea5e9)', false, 'Paid holidays this month the employee did not work (a worked holiday counts as Present)']] : []),
                ['Absent', stats.absent, 'var(--danger)', false],
                ['Half Day', stats.halfDay, 'var(--warning)', false],
                ['Late', stats.late, 'var(--accent)', stats.late > MONTHLY_LATE_HIGHLIGHT_LIMIT],
                ['Mispunch', stats.mispunch, 'var(--danger)', false],
                ['Leave', stats.leave, 'var(--purple)', false],
                ...(raniwala ? [['Unpaid Leave', stats.unpaidLeave, 'var(--danger)', false]] : []),
                ['Early Left / Late Arrival', stats.earlyLate, 'var(--danger)', false],
                ...(raniwala ? [
                  ...(selectedEmp?.overtime_applicable ? [['OT Hours (payable)', stats.otHours, 'var(--success)', false]] : []),
                  ['Comp Off Earned', stats.compOff, 'var(--purple)', false],
                ] : []),
                ...(paidBox ? [[paidBox.label, paidBox.value, 'var(--success)', false, paidBox.title, paidBox.note]] : []),
              ].map(([label, val, color, flagged, title, note]) => (
                <div key={label} title={title} style={{
                  textAlign: 'center', minWidth: 52,
                  ...(flagged ? { background: 'var(--danger-light, #fee2e2)', borderRadius: 8, padding: '4px 8px' } : {}),
                }}>
                  <div style={{ fontSize: 22, fontWeight: 700, color: flagged ? 'var(--danger)' : color }}>
                    {val}{flagged && <i className="fas fa-exclamation-triangle" style={{ marginLeft: 6, fontSize: 14 }} title={`More than ${MONTHLY_LATE_HIGHLIGHT_LIMIT} late days this month`} />}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{label}</div>
                  {note && <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>{note}</div>}
                </div>
              ))}
              <div style={{ marginLeft: 'auto', textAlign: 'right', alignSelf: 'center' }}>
                <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  {monthLabel(viewMonth, viewYear)} · {days.length} working day{days.length !== 1 ? 's' : ''} shown
                </div>
              </div>
            </div>

            {/* Table */}
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Date</th>
                    <th>Day</th>
                    <th>Status</th>
                    <th>Clock In</th>
                    <th>Clock Out</th>
                    <th>Hours</th>
                    {raniwala && <th>Extra Hours</th>}
                    <th>Early/Late</th>
                    {canEdit && <th />}
                  </tr>
                </thead>
                <tbody>
                  {days.length === 0 ? (
                    <tr>
                      <td colSpan={(raniwala ? 8 : 7) + (canEdit ? 1 : 0)} style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>
                        No data for {monthLabel(viewMonth, viewYear)}.
                      </td>
                    </tr>
                  ) : days.map(({ date, rec, dayObj }) => {
                    const isWeekend = isTenantWeeklyOff(dayObj, tenant, selectedOutlet, selectedEmp);
                    const dayName = dayObj.toLocaleDateString('en-IN', { weekday: 'short' });
                    const clockIn = rec ? getFirstIn(rec.punches) : null;
                    const clockOut = rec ? getLastOut(rec.punches) : null;
                    const clockInSource = rec ? getFirstInSource(rec.punches) : null;
                    const clockOutSource = rec ? getLastOutSource(rec.punches) : null;
                    const status = dayStatus(rec, dayObj, date);
                    // Raniwala: leave = light blue pill, dark blue "On Leave" text, same as the calendar tile.
                    const rwLeave = raniwala && status === 'Leave';
                    // A weekly off / holiday the paid-days rules took (no row of its own).
                    const offTaken = sandwichAbsent(rec, date) || (!rec && monthPay.leave.has(date));
                    const label = leaveLabel(rec, date);
                    const unpaidLeave = rwLeave && label === UNPAID_LEAVE_LABEL;
                    const color = unpaidLeave ? STATUS_COLOR.Absent : rwLeave ? '#1E3A8A' : STATUS_COLOR[status];

                    return (
                      <tr key={date} style={(!rec && status === 'Weekend') || status === 'Holiday' || status === 'Weekly Off' ? { opacity: 0.55 } : undefined}>
                        <td style={{ fontFamily: 'monospace', fontSize: 13 }}>{date}</td>
                        <td style={{ fontSize: 12, color: isWeekend ? 'var(--text-muted)' : undefined }}>{dayName}</td>
                        <td>
                          <span title={offTaken
                            ? (monthPay.neverPresent && status === 'Absent'
                              ? 'Not paid: no present day this month'
                              : `Off day counted as ${status === 'Absent' ? 'absent (unpaid)' : 'leave'} by the sandwich rule`)
                            : undefined}
                            style={{
                            display: 'inline-block', padding: '2px 8px', borderRadius: 12,
                            fontSize: 11, fontWeight: 600,
                            background: rwLeave && !unpaidLeave ? '#DBEAFE' : color ? `${color}22` : 'var(--bg-card)',
                            color: color || 'var(--text-muted)',
                            border: `1px solid ${rwLeave && !unpaidLeave ? '#93C5FD' : color || 'var(--border)'}`,
                          }}>
                            {rwLeave ? (label || 'On Leave') : status}
                          </span>
                          {rwLeave && label && (
                            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>{unpaidLeave ? 'Not paid' : 'Paid, full day'}</div>
                          )}
                          {offTaken && (
                            <div style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 2 }}>
                              {monthPay.neverPresent && status === 'Absent' ? 'No present day' : 'Sandwich'}
                            </div>
                          )}
                        </td>
                        <td style={{ fontFamily: 'monospace', fontSize: 13, color: 'var(--success)' }}>
                          {clockIn ? fmtTime12(clockIn) : '—'}
                          {clockInSource === 'app' && (
                            <i className="fas fa-mobile-screen-button" style={{ marginLeft: 6, color: 'var(--primary)' }} title="Clocked in via App" />
                          )}
                        </td>
                        <td style={{ fontFamily: 'monospace', fontSize: 13, color: 'var(--danger)' }}>
                          {clockOut ? fmtTime12(clockOut) : '—'}
                          {clockOutSource === 'app' && (
                            <i className="fas fa-mobile-screen-button" style={{ marginLeft: 6, color: 'var(--primary)' }} title="Clocked out via App" />
                          )}
                        </td>
                        <td
                          style={(!isWeekend && isShortDay(rec?.total_hours)) ? { fontSize: 12, color: 'var(--danger)', fontWeight: 700 } : { fontSize: 12, color: 'var(--text-muted)' }}
                          title={(!isWeekend && isShortDay(rec?.total_hours)) ? 'Worked less than 8 hr 30 min' : undefined}
                        >
                          {rec?.total_hours ? fmtDuration(rec.total_hours) : '—'}
                          {(!isWeekend && isShortDay(rec?.total_hours)) && <i className="fas fa-triangle-exclamation" style={{ marginLeft: 6 }} />}
                        </td>
                        {raniwala && (
                          <td style={{ fontSize: 12 }}>
                            <ExtraHoursCell totalHours={rec?.total_hours} overtime={selectedEmp?.overtime_applicable} compOffCredit={Number(rec?.comp_off_credit) || 0} offDay={isWeekend} halfLeave={!!rec?.half_leave_work} afterShift={rec?.after_shift_hours} />
                          </td>
                        )}
                        <td style={{ textAlign: 'center' }}>
                          {rec?.early_late_flag ? (
                            <span className="badge badge-danger" title={tenant?.early_late_grace_minutes ? earlyLateDayNote(rec).text : 'Counted — not this month\'s free breach'}>
                              {rec.early_late_kind ? earlyLateKindLabel(rec.early_late_kind) : 'Counted'}
                            </span>
                          ) : rec?.early_late_graced ? (
                            <span className="badge badge-secondary" title={tenant?.early_late_grace_minutes ? earlyLateDayNote(rec).text : 'Graced — first breach this month, not counted'}>
                              {tenant?.early_late_grace_minutes ? earlyLateDayNote(rec).badge : 'Graced'}
                            </span>
                          ) : (
                            <span style={{ color: 'var(--text-muted)' }}>—</span>
                          )}
                        </td>
                        {canEdit && (
                          <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                            {canSeeHistory && changedDates.has(date) && (
                              <button className="btn btn-outline btn-sm" style={{ marginRight: 6 }}
                                title="This day was changed — see who changed it, when and why"
                                onClick={() => openHistory(selectedEmp, viewYear, viewMonth, date)}>
                                <i className="fas fa-clock-rotate-left" />
                              </button>
                            )}
                            <button className="btn btn-outline btn-sm" title="Change this day's status (Present / Late / Half Day / Absent / Grace / Weekly Off / Holiday)"
                              onClick={() => setEditDay({ date, rec, status })}>
                              <i className="fas fa-pen" /> Edit
                            </button>
                          </td>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
      )}

      <EditAttendanceDayModal
        show={!!editDay}
        onClose={() => setEditDay(null)}
        employee={selectedEmp}
        date={editDay?.date}
        rec={editDay?.rec}
        currentStatus={editDay?.status}
        onSaved={() => setReloadKey((k) => k + 1)}
      />

      {canSeeHistory && (
        <AttendanceHistoryModal
          show={!!historyFor}
          onClose={() => setHistoryFor(null)}
          tenant={tenant}
          year={historyFor?.year ?? viewYear}
          month={historyFor?.month ?? viewMonth}
          employee={historyFor?.employee || null}
          focusDate={historyFor?.focusDate || null}
          scopeIds={historyFor && !historyFor.employee ? employees.map((e) => e.id) : null}
          reloadKey={reloadKey}
        />
      )}
    </div>
  );
}
