import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import Header from '@/components/Header';
import { showToast } from '@/components/Toast';
import { useAuth } from '@/context/AuthContext';
import { useOutletView } from '@/context/OutletViewContext';
import { useFeatures } from '@/context/FeatureContext';
import { listActiveEmployees, fetchEmployeeMasterExtras, listEmployeesByIds } from '@/services/employeeService';
import { withSalaries, fetchIncrementData, fetchSalaryMap } from '@/services/employeeSalaryService';
import { buildIncrementReport, addIncrementReportSheets, INCREMENT_HISTORY_COLUMNS } from '@/lib/incrementReport';
import { workAnniversaries } from '@/lib/salaryIncrements';
import { fetchAllAttendanceWithPunches, fetchAttendanceRangeWithPunches } from '@/services/attendanceService';
import { fetchAllPayslipsForReport, fetchRetentionTaken } from '@/services/payrollService';
import { fetchPayrollSettings, fetchRetentionSettings } from '@/services/payrollSettingsService';
import { retentionStatusToday, retentionLastMonth, monthsThrough, RANIWALA_RULES, raniwalaPfStatus, hasUan, PF_STATUS_TEXT, raniwalaStructure, raniwalaEsicStatus, raniwalaEsic, ESIC_STATUS_TEXT, statutoryReasonText, fmtYmd } from '@/lib/raniwalaPayroll';
import { listAllLeaveRequests, fetchLeaveSandwichDaysInRange } from '@/services/leaveService';
import { fetchTenantLeaveBalances, fetchTenantLeaveLedger, listLeaveTypes } from '@/services/leaveLedgerService';
import { fetchTenantCompOffSummary } from '@/services/compOffService';
import { listShifts } from '@/services/tenantService';
import { fetchTurnoverTrend, fetchLeaversReport } from '@/services/offboardingService';
import { fetchHolidaysInRange } from '@/services/holidayService';
import { fmtTime12, fmtDuration, dateStr, todayStr, fullName, isRaniwalaTenant, isHrSupport, toTitleCase, isFullPaidDayStatus, isRaniwalaHrLogin, isManagementLogin, monthLabel, raniwalaExtraHours, raniwalaPayableOtHours, compOffShiftHours, RANIWALA_DAY_HOURS, weeklyOffLabel, comparePunches } from '@/lib/helpers';
import { buildDayRows, buildAbsenteeGrid, isAbsenteeDay, buildRegister, dayTypeFor, LEAVE_CODES } from '@/lib/attendanceRegister';
import { rangePaidSummary, rangePaidDaysSpan, leaveTypeOn } from '@/lib/paidDays';
import ColumnPicker from '@/components/ColumnPicker';
import MasterReportImport from '@/components/MasterReportImport';

function getFirstIn(punches) {
  return (punches || [])
    .filter(p => p.punch_type === 'in')
    .sort(comparePunches)[0]?.punch_time || null;
}

function getLastOut(punches) {
  const outs = (punches || [])
    .filter(p => p.punch_type === 'out')
    .sort(comparePunches);
  return outs[outs.length - 1]?.punch_time || null;
}

// Every distinct "YYYY-MM" touched by [fromDate, toDate] — scales the
// repeat-offender highlight threshold: 3 per calendar month spanned by the
// range, so a 1-month view flags at >3 and a 3-month view flags at >9.
function monthsInRange(fromDate, toDate) {
  const months = new Set();
  const [fy, fm] = fromDate.split('-').map(Number);
  const [ty, tm] = toDate.split('-').map(Number);
  let y = fy, m = fm;
  while (y < ty || (y === ty && m <= tm)) {
    months.add(`${y}-${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return months.size;
}

// Fill/font used to flag a Late day's row — same red used by AttendancePage's
// daily download for a single Late day, so the color means the same thing
// everywhere in the app.
const FLAG_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFC7CE' } };
// Retention & Probation: a row HR still has to fill.
const ASK_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFEB9C' } };
// Raniwala Employee Details: a leaver's row (light) and their Status / Exit
// Date / Last Working Day cells (strong) — red once left, amber while
// serving notice.
const solidFill = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const LEAVER_DETAIL_MARK = {
  left:   { row: solidFill('FFFDE9E7'), cell: solidFill('FFF8B4AE'), font: { bold: true, color: { argb: 'FF9C0006' } } },
  notice: { row: solidFill('FFFFF7D6'), cell: solidFill('FFFFD966'), font: { bold: true, color: { argb: 'FF7F6000' } } },
};
const LEAVER_DETAIL_KEYS = ['empStatus', 'exitDate', 'lastWorkingDay'];
// …and their Join Date, in blue so joining and leaving read apart.
const LEAVER_JOIN_MARK = { fill: solidFill('FFBDD7EE'), font: { bold: true, color: { argb: 'FF1F3864' } } };
const FLAG_FONT = { color: { argb: 'FF9C0006' }, bold: true };

// Attendance Register colours per cell code [fill, font] — Late keeps the
// FLAG red above; the rest follow HR's own register sheet (yellow weekly off,
// pink leave …).
const REGISTER_STYLE = {
  Late: ['FFFFC7CE', 'FF9C0006'],
  HF:   ['FFFFEB9C', 'FF9C5700'],
  SF:   ['FFFFEB9C', 'FF9C5700'],
  MP:   ['FFE4DFEC', 'FF5B3F86'],
  L:    ['FFF8CBAD', 'FF843C0C'],
  // Own Marriage / Misfortune Leave: paid, so the leave colours; Unpaid Leave
  // red-brown, not paid.
  ML:   ['FFF8CBAD', 'FF843C0C'],
  MFL:  ['FFF8CBAD', 'FF843C0C'],
  UL:   ['FFFF7C80', 'FF7F0000'],
  A:    ['FFFF9999', 'FF7F0000'],
  CO:   ['FFE2EFDA', 'FF375623'],
  WO:   ['FFFFF2CC', 'FFB7950B'],
  HOL:  ['FFDDEBF7', 'FF1F4E79'],
};
const REGISTER_LEGEND = 'P = Present · Late · HF = Half Day · SF = Short Fall · MP = Mispunch · L = Leave · ML = Own Marriage Leave (paid) · MFL = Misfortune Leave (paid) · UL = Unpaid Leave (not paid) · A = Absent (sandwiched weekly off / holiday too) · CO = Comp Off · WO = Weekly Off · HOL = Holiday';
const REGISTER_HEAD_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F6E4A' } };
const REGISTER_BORDER = { style: 'thin', color: { argb: 'FFBFBFBF' } };
const REGISTER_BOX = { top: REGISTER_BORDER, left: REGISTER_BORDER, bottom: REGISTER_BORDER, right: REGISTER_BORDER };
// The sub-columns repeated under every date (column-picker keys).
const REGISTER_DAY_PARTS = [
  { key: 'dayStatus', sub: 'STATUS', width: 6 },
  { key: 'dayIn', sub: 'IN', width: 9 },
  { key: 'dayOut', sub: 'OUT', width: 9 },
];
// Days either side of the months the register covers, read for Raniwala's
// PAID DAYS (the sandwich rule's neighbours) — Run Payroll's SANDWICH_EDGE_DAYS.
const REGISTER_EDGE_DAYS = 3;
// 2026-09-01 -> 01-Sep-26 (the register's date headers).
const shortDate = (d) => new Date(d + 'T00:00:00').toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }).replace(/ /g, '-');
// 2026-09-01 -> 01/09/2026 (DOJ).
const dmy = (d) => (d ? d.split('-').reverse().join('/') : '');
// Absentees grid: a leave day (lighter than an absence) and a weekly off / holiday.
const LEAVE_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFCE4D6' } };
const OFF_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFEB9C' } };

// '2026-09-01' -> '01-Sep-26', the date header style of Raniwala's own sheet.
function gridDateHeader(date) {
  const [y, , d] = date.split('-');
  const mon = new Date(`${date}T00:00:00`).toLocaleDateString('en-GB', { month: 'short' });
  return `${d}-${mon}-${y.slice(-2)}`;
}

function applySheetChrome(ws, colCount) {
  ws.getRow(1).font = { bold: true };
  ws.views = [{ state: 'frozen', ySplit: 1 }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: colCount } };
}

const REPORT_CONFIGS = [
  {
    id: 'employee_details',
    label: 'Employee Details',
    icon: 'fa-id-card',
    desc: 'Full employee profiles — personal details (father\'s name, gender, date of birth, blood group, addresses, emergency contact), phone and email, department, designation, manager / HOD, join date, PAN / Aadhaar, bank details, gross / CTC, PF/ESIC numbers and compliance, and leave allocation. Raniwala: PF / ESIC Enabled is what payroll deducts this month (PF / ESIC Basis says why — compulsory, UAN on file, HR\'s switch, or HR\'s Yes / No from an import; change Yes / No in the sheet and import it to change payroll from this month on), and retention as set on the employee (probation end, None / 5% / 10% or NOT FILLED, a month on the current gross, status). Raniwala: inactive employees are listed too — every inactive employee (or only those who left in the months picked below; at the end, rows in red) and anyone serving notice (amber) — with Join Date (blue), Employee Status, Exit Date and Last Working Day highlighted.',
    hrSupportDesc: 'Full employee profiles — personal details (father\'s name, gender, date of birth, blood group, addresses, emergency contact), phone and email, department, designation, manager / HOD, join date, PAN / Aadhaar, IFSC and leave allocation. Raniwala: plus probation end and retention (None / 5% / 10% or NOT FILLED), and every inactive employee (or the leavers of the months picked below; red) and anyone serving notice (amber), with Join Date, Exit Date and Last Working Day highlighted.',
    sheetName: 'Employee Details',
    filename: 'employee_details',
    iconBg: 'var(--primary-light)',
    iconFg: 'var(--primary)',
  },
  {
    id: 'attendance_log',
    label: 'Attendance Log',
    icon: 'fa-calendar-check',
    desc: 'Daily attendance for the selected date range. Only the specific dates an employee was Late are highlighted — the rest of their rows are unmarked.',
    raniwalaDesc: 'Daily attendance for the selected date range, including Absent and Leave days. Status shows Late, Half Day, Short Fall (clocked in and out but under the half-day hours) and Mispunch (single punch). Late days are highlighted.',
    sheetName: 'Attendance Log',
    filename: 'attendance_log',
    iconBg: 'var(--success-light)',
    iconFg: 'var(--success)',
  },
  {
    id: 'attendance_register',
    label: 'Attendance Register',
    icon: 'fa-table-cells',
    desc: 'One row per employee for the selected date range — Emp Code, Name, Division, Department, DOJ (Raniwala: outlet and the weekly off of each employee) and working days in the period, then every date with its status and clock in / clock out time, colour-coded (Late, Half Day, Leave, Weekly Off, Holiday), with totals at the end — Total Present counts every day the employee came in (Present, Late, Half Day, Short Fall, Mispunch), not Absent / Leave. Raniwala: instead of Total Present, Working Days, each employee\'s Earned Leave, Comp Off and Total Leave Balance today, and last Paid Days — the days paid for in the range as Run Payroll counts them from attendance (weekly offs, holidays and paid leave paid; absent days, unpaid leave, half of a Half Day and sandwiched weekly offs not; before the late deduction). A weekly off or holiday Run Payroll does not pay shows as A — the sandwich rule, or not present at all in the month (then every day is A and Paid Days 0). Read live at download, so every change made in the Employee Calendar or Attendance Log is in it. Raniwala: covers the outlets ticked at the top (e.g. Office + Delhi), with an Outlet column.',
    sheetName: 'Attendance Register',
    filename: 'attendance_register',
    iconBg: 'var(--primary-light)',
    iconFg: 'var(--primary)',
  },
  {
    id: 'monthly_payroll',
    label: 'Monthly Payroll',
    payroll: true,
    icon: 'fa-file-invoice',
    desc: 'Month-wise net pay breakdown per employee, sorted newest month first.',
    sheetName: 'Monthly Payroll',
    filename: 'monthly_payroll',
    iconBg: '#ede9fe',
    iconFg: '#7c3aed',
  },
  {
    id: 'leave_summary',
    label: 'Leave Summary',
    icon: 'fa-umbrella-beach',
    desc: 'One row per employee, read live from the leave ledger when downloaded: opening balance, monthly credits, every HR + / − edit, leave taken and the Earned Leave balance today (the same number Leave Balances and the app show), then comp off (HR + / −, used, balance today), the approved / pending / rejected leave days of the year and an HR Edits column listing each edit with its date and reason. Movements are for the year picked at the top.',
    sheetName: 'Leave Summary',
    filename: 'leave_summary',
    iconBg: 'var(--warning-light)',
    iconFg: 'var(--warning)',
  },
  {
    id: 'late_comers',
    label: 'Late Comers Report',
    icon: 'fa-clock',
    desc: 'Every Late instance in the selected date range (Clock In/Out included), plus a Repeat Offenders summary sheet.',
    sheetName: 'Late Instances',
    filename: 'late_comers',
    iconBg: 'var(--danger-light)',
    iconFg: 'var(--danger)',
    featureKey: 'late_comers_report',
  },
  {
    id: 'absentees',
    label: 'Absentees',
    icon: 'fa-user-slash',
    desc: 'One row per absent employee: code, name, department, the number of days absent in the selected date range, then a column per date — A (absent, no clock in or out), L (on leave; ML / MFL = Own Marriage / Misfortune Leave, paid; UL = Unpaid Leave, not paid), WO / HOL (weekly off / holiday, not counted) and the day\'s status otherwise. A second sheet lists each absent day with its leave type and dates.',
    sheetName: 'Absentees',
    filename: 'absentees',
    iconBg: 'var(--danger-light)',
    iconFg: 'var(--danger)',
    raniwalaOnly: true,
  },
  {
    id: 'overtime',
    label: 'Overtime Report',
    icon: 'fa-business-time',
    desc: 'OT employees only: every day in the selected date range that pays overtime — the weekly off of each person and the day type (weekly off = that of the employee outlet, so Delhi is off Monday and a Delhi Sunday is a working day; at Gurugram each employee has their own weekly off), hours worked, time past 8h 30m (on a weekly off every hour counts, no shift) and the OT hours it pays (the same slabs Run Payroll uses) — plus a summary of how many times each person did overtime and their total OT hours.',
    sheetName: 'Overtime Days',
    filename: 'overtime',
    iconBg: 'var(--success-light)',
    iconFg: 'var(--success)',
    raniwalaOnly: true,
  },
  {
    id: 'comp_off',
    label: 'Comp Off Earned',
    icon: 'fa-calendar-plus',
    desc: 'Every comp off earned in the selected date range — the day, why (weekly off / holiday worked, or 4h+ past the shift on a working day) and how much. The weekly off is that of the employee outlet: Delhi is off Monday, so a Delhi Sunday only earns for time past the shift; at Gurugram it is the own weekly off of each employee, shown in its own column — plus a date-wise sheet (how many employees earned it each day and how much) and a total per employee. The last sheet lists every employee\'s comp off balance today (zero balances left out) with a total.',
    sheetName: 'Comp Off Earned',
    filename: 'comp_off_earned',
    iconBg: '#ede9fe',
    iconFg: '#7c3aed',
    raniwalaOnly: true,
  },
  {
    id: 'new_joiners',
    label: 'New Joiners',
    icon: 'fa-user-plus',
    desc: 'Everyone who joined in the selected months (by join date), with the full details filled for them — the Employee Details columns (Join Date right after Date of Birth) plus ESSL code, weekly off, default shift, probation, retention (the rate HR set — None / 5% / 10%, or NOT FILLED — and the retention a month on the current gross), passport and their Earned Leave and Comp Off balance today. Two sheets: Factory, and Office with every other outlet (Office, B2B Sales, Delhi, Gurugram). Follows the Division / Department filters, not the outlet ticks.',
    sheetName: 'New Joiners',
    filename: 'new_joiners',
    iconBg: 'var(--success-light)',
    iconFg: 'var(--success)',
    raniwalaOnly: true,
  },
  {
    id: 'leavers',
    label: 'Leavers',
    icon: 'fa-user-minus',
    desc: 'Everyone who left in the selected months, month by month, with every status — Left (offboarding completed), Serving Notice (offboarding in progress, last day still ahead), Cancelled (resignation withdrawn) and Inactive with no offboarding (set inactive by hand; their last attendance day is the exit date). Each row: exit month, code, name, outlet, department, designation, manager, join date, applied on, exit date / last working day, notice days, tenure, reason, offboarding and employee status, checklist done / pending and notes. Sheets: a month-wise summary (count per status per month), all leavers together, then one sheet per month. Follows the outlet ticks and Division / Department filters.',
    sheetName: 'Leavers',
    filename: 'leavers',
    iconBg: 'var(--danger-light)',
    iconFg: 'var(--danger)',
  },
  {
    id: 'increment_history',
    label: 'Increment History',
    icon: 'fa-arrow-trend-up',
    desc: 'Every increment till date — increment date (effective from), old → new gross and CTC, increment amount and %, how many increments the employee has had, and where and when it was entered. A second sheet lists the work anniversaries of the month picked below (employees completing another year — increment due): join date, years completed, the salary that month, last increment date and amount, months since it, and whether this month\'s increment is already entered (green) or still due (yellow). A third sheet shows each employee\'s monthly gross month by month, the month of a change coloured. Covers the outlet ticks and Division / Department filters; leavers stay in the history.',
    sheetName: 'Increment History',
    filename: 'increment_history',
    iconBg: 'var(--success-light)',
    iconFg: 'var(--success)',
    payroll: true,
    salaryPrivate: true,
  },
  {
    id: 'retention',
    label: 'Retention & Probation',
    icon: 'fa-hourglass-half',
    desc: 'Everyone on probation or with retention: join date, probation end date (6 months is mandatory; Extended when HR moved it later), the retention set now (None / 5% / 10%, or NOT FILLED — highlighted, HR still has to choose), retention a month on the current gross, the last month it is taken, the retention held back so far on processed payslips, and the status. After probation ends nothing is taken (None) unless HR extends the probation date.',
    sheetName: 'Retention & Probation',
    filename: 'retention_probation',
    iconBg: 'var(--warning-light)',
    iconFg: 'var(--warning)',
    raniwalaOnly: true,
    payroll: true,
  },
];

const RETENTION_STATUS_TEXT = {
  'not-filled': 'NOT FILLED — choose None / 5% / 10%',
  taken: 'Taken every month',
  none: 'None (HR chose no retention)',
  ended: 'Ended — probation over, nothing taken',
  completed: 'Probation over',
};
const RETENTION_STATUS_ORDER = ['not-filled', 'taken', 'none', 'ended', 'completed'];

// Leavers: status key (offboarding status, or 'manual' = set Inactive with no
// offboarding) -> sheet text, row fill and summary column.
const LEAVER_STATUS = {
  Completed: { text: 'Left (Completed)', fill: null, summaryKey: 'left' },
  'In Progress': { text: 'Serving Notice (In Progress)', fill: 'FFFFEB9C', summaryKey: 'notice' },
  manual: { text: 'Inactive — no offboarding', fill: 'FFFCE4D6', summaryKey: 'manual' },
  Cancelled: { text: 'Cancelled (Withdrawn)', fill: 'FFE7E6E6', summaryKey: 'cancelled' },
};
const leaverStatusKey = (r) => (r.source === 'manual' ? 'manual' : r.status);
const LEAVER_STATUS_FILTERS = [
  { id: 'all', label: 'All statuses' },
  { id: 'Completed', label: 'Left (Completed)' },
  { id: 'In Progress', label: 'Serving Notice' },
  { id: 'manual', label: 'Inactive — no offboarding' },
  { id: 'Cancelled', label: 'Cancelled (Withdrawn)' },
];
// Whole days from a to b ('YYYY-MM-DD'); null when either is missing.
const daysBetween = (a, b) => (a && b ? Math.round((new Date(b) - new Date(a)) / 86400000) : null);
// Join date -> last day as "2y 3m" (or "15d" under a month).
function tenureText(from, to) {
  if (!from || !to || to < from) return '';
  const [fy, fm, fd] = from.split('-').map(Number);
  const [ty, tm, td] = to.split('-').map(Number);
  let months = (ty - fy) * 12 + (tm - fm) - (td < fd ? 1 : 0);
  if (months <= 0) return `${daysBetween(from, to) + 1}d`;
  const y = Math.floor(months / 12);
  months %= 12;
  return [y ? `${y}y` : '', months ? `${months}m` : ''].filter(Boolean).join(' ');
}
// '2026-11' -> 'Nov-2026'
const monthShort = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return `${new Date(y, m - 1, 1).toLocaleDateString('en-GB', { month: 'short' })}-${y}`;
};

// Raniwala's outlet pick: the id standing for employees with no outlet.
const NO_OUTLET = 'none';

// Dropdown of outlet tick boxes with an "All" row; at least one stays ticked.
function OutletChecklist({ options, picked, onChange, label, disabled }) {
  const [open, setOpen] = useState(false);
  const ref = useRef(null);
  useEffect(() => {
    if (!open) return;
    const close = (e) => { if (!ref.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const allChecked = options.every((o) => picked.has(o.id));
  const toggle = (id) => {
    const next = new Set(picked);
    if (next.has(id)) {
      if (next.size === 1) return;
      next.delete(id);
    } else {
      next.add(id);
    }
    onChange(next);
  };

  return (
    <div ref={ref} style={{ position: 'relative' }}>
      <button
        type="button"
        className="form-select"
        style={{ minWidth: 200, maxWidth: 320, textAlign: 'left', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        onClick={() => setOpen((o) => !o)}
        disabled={disabled}
        title={label}
      >
        {label}
      </button>
      {open && (
        <div style={{
          position: 'absolute', top: 'calc(100% + 4px)', left: 0, zIndex: 30, minWidth: 240,
          border: '1px solid var(--border)', borderRadius: 8, padding: '8px 10px',
          background: 'var(--surface)', boxShadow: '0 6px 18px rgba(0,0,0,0.12)', fontSize: 13,
        }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0', fontWeight: 600, cursor: 'pointer' }}>
            <input type="checkbox" checked={allChecked} onChange={() => !allChecked && onChange(new Set(options.map((o) => o.id)))} />
            All Outlets (Combined)
          </label>
          {options.map((o) => (
            <label key={o.id} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '3px 0', cursor: 'pointer' }}>
              <input type="checkbox" checked={picked.has(o.id)} onChange={() => toggle(o.id)} />
              {o.name}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

export default function MasterReportPage() {
  const { tenant, profile } = useAuth();
  // HR Support (no payroll): no Monthly Payroll report, no CTC/PF/ESIC columns.
  const hrSupport = isHrSupport(profile);
  const { outlets, selectedOutletId, selectedOutletName, outletProfileIds, selectOutlet } = useOutletView();
  const { isEnabled } = useFeatures();
  const raniwala = isRaniwalaTenant(tenant);
  // Late Comers Report keeps its own feature-toggle key (unchanged by the
  // move from its old standalone page into this one) — everything else here
  // is already gated at the route level by "master_report".
  const visibleConfigs = REPORT_CONFIGS.filter((c) => (!c.featureKey || isEnabled(c.featureKey)) && (!c.raniwalaOnly || raniwala) && !(c.salaryPrivate && !tenant?.salary_private) && !(c.payroll && hrSupport));
  // Raniwala's employee master (name/department/division) is maintained in
  // ALL CAPS on purpose (matches their HR system) — don't title-case it away.
  const cap = (s) => (raniwala ? (s || '') : toTitleCase(s));
  // The whole tenant roster + its year summary, unscoped; the outlet pick
  // below narrows both in memory, so changing outlets never refetches.
  const [allEmployees, setAllEmployees] = useState([]);
  const [managerById, setManagerById] = useState({});
  const [loading,   setLoading]   = useState(true);
  const [exporting, setExporting] = useState(null); // null | 'all' | reportId
  // Import a corrected report back (components/MasterReportImport).
  const [showImport, setShowImport] = useState(false);
  const [allSummary, setAllSummary] = useState([]);

  // Raniwala: tick any mix of outlets (Factory, Office, Delhi, Gurugram,
  // B2B Sales) and every report covers just those employees. Local to this
  // page; starts from the app-wide outlet (Office there meant every
  // non-factory outlet, so it starts as that). NO_OUTLET = employees with no
  // outlet assigned. Other tenants keep the single app-wide outlet select.
  const hasNoOutlet = useMemo(() => allEmployees.some((e) => !e.outlet_id), [allEmployees]);
  const outletOptions = useMemo(() => [
    ...outlets.map((o) => ({ id: o.id, name: o.name })),
    ...(hasNoOutlet ? [{ id: NO_OUTLET, name: 'No outlet' }] : []),
  ], [outlets, hasNoOutlet]);
  const [pickedOutlets, setPickedOutlets] = useState(null); // Set of outlet ids
  useEffect(() => {
    if (!raniwala || pickedOutlets || !outlets.length) return;
    const isFactory = (o) => /factory/i.test(o?.name || '');
    const selected = outlets.find((o) => o.id === selectedOutletId);
    const ids = [...outlets.map((o) => o.id), NO_OUTLET];
    if (!selected) setPickedOutlets(new Set(ids));
    else if (isFactory(selected)) setPickedOutlets(new Set([selected.id]));
    else if (/office/i.test(selected.name || '')) setPickedOutlets(new Set(ids.filter((id) => !isFactory(outlets.find((o) => o.id === id)))));
    else setPickedOutlets(new Set([selected.id]));
  }, [raniwala, pickedOutlets, outlets, selectedOutletId]);
  const allOutletsPicked = !pickedOutlets || outletOptions.every((o) => pickedOutlets.has(o.id));
  const inScope = useCallback((emp) => {
    if (raniwala) return !pickedOutlets || pickedOutlets.has(emp.outlet_id || NO_OUTLET);
    return !outletProfileIds || outletProfileIds.has(emp.id);
  }, [raniwala, pickedOutlets, outletProfileIds]);
  const employees = useMemo(() => allEmployees.filter(inScope), [allEmployees, inScope]);
  const summary   = useMemo(() => allSummary.filter((r) => inScope(r.emp)), [allSummary, inScope]);
  // Names of the ticked outlets for the sheet heading and file names; empty
  // when everything is ticked (= Combined).
  const scopeLabel = raniwala
    ? (allOutletsPicked ? '' : outletOptions.filter((o) => pickedOutlets.has(o.id)).map((o) => o.name).join(' + '))
    : selectedOutletName;
  const [year,      setYear]      = useState(new Date().getFullYear());

  // Department/Division refine the outlet-scoped roster further — applied on
  // top of whatever outlet is selected above, so a report can be downloaded
  // for e.g. "Jaipur outlet, Sales department" in one go.
  const [deptFilter,     setDeptFilter]     = useState('');
  const [divisionFilter, setDivisionFilter] = useState('');

  // Attendance Log has its own date range instead of following `year` —
  // it's the one report people repeatedly need for an arbitrary window
  // (a pay-cycle, a specific fortnight) rather than a full calendar year.
  const [attFrom, setAttFrom] = useState(() => {
    const d = new Date();
    d.setDate(1);
    return dateStr(d);
  });
  const [attTo, setAttTo] = useState(() => dateStr(new Date()));
  const [attRangeMap, setAttRangeMap] = useState({}); // { [profileId]: { [date]: record } }
  const [attRangeLoading, setAttRangeLoading] = useState(false);
  // Raniwala's Absent/Leave days: leave requests come from the leave list
  // fetchData already loads; holidays are fetched with the attendance range
  // (for every tenant — the Attendance Register marks them HOL).
  const [leaveRequests, setLeaveRequests] = useState([]);
  const [rangeHolidays, setRangeHolidays] = useState([]);
  // New Joiners: a month range on join date ('YYYY-MM'), this month by default.
  const thisMonth = todayStr().slice(0, 7);
  const [joinFrom, setJoinFrom] = useState(thisMonth);
  const [joinTo, setJoinTo] = useState(thisMonth);
  // Increment History: the month whose work anniversaries (increment due) are listed.
  const [incMonth, setIncMonth] = useState(thisMonth);
  // Leavers: exit-month range (January of this year to this month by
  // default, so the whole year's leaver sheet is one download) + a status pick.
  const [leaverFrom, setLeaverFrom] = useState(`${thisMonth.slice(0, 4)}-01`);
  const [leaverTo, setLeaverTo] = useState(thisMonth);
  const [leaverStatus, setLeaverStatus] = useState('all');
  // Raniwala Employee Details: leavers whose last day falls in this
  // month range are listed after the roster (January to this month by default).
  const [edLeaverFrom, setEdLeaverFrom] = useState(`${thisMonth.slice(0, 4)}-01`);
  const [edLeaverTo, setEdLeaverTo] = useState(thisMonth);
  // …or every inactive employee, whenever they left (or with no exit date known).
  const [edAllInactive, setEdAllInactive] = useState(true);
  const [allLeavers, setAllLeavers] = useState([]);
  const [leaversLoading, setLeaversLoading] = useState(true);
  useEffect(() => {
    if (!tenant) return undefined;
    let live = true;
    setLeaversLoading(true);
    fetchLeaversReport(tenant.id).then(({ data, error }) => {
      if (!live) return;
      if (error) showToast('Failed to load leavers: ' + error.message, 'error');
      setAllLeavers(data || []);
      setLeaversLoading(false);
    });
    return () => { live = false; };
  }, [tenant]);
  // Raniwala: employee_payroll_settings ({ [profile_id]: row }) — retention,
  // probation end, PF switches. HR Support reads only the retention and
  // probation end (employee_retention_settings, 20261123_1).
  const [payrollSettings, setPayrollSettings] = useState({});
  // Bumped after an import, so the next download shows what was saved.
  const [settingsVersion, setSettingsVersion] = useState(0);
  useEffect(() => {
    if (!tenant || !raniwala) return undefined;
    let live = true;
    (hrSupport ? fetchRetentionSettings(tenant.id) : fetchPayrollSettings(tenant.id))
      .then(({ data, error }) => {
        if (!live) return;
        if (error) showToast('Failed to load retention / PF settings: ' + error.message, 'error');
        setPayrollSettings(data || {});
      });
    return () => { live = false; };
  }, [tenant, raniwala, hrSupport, settingsVersion]);

  // Raniwala: PF / ESIC as payroll takes them this month — the same rule
  // Run Payroll uses (raniwalaPfStatus): compulsory for a Basic of
  // Rs.25,000 or less, always on with a UAN unless HR switched this month
  // off, else HR's tick. ESIC follows the Basic alone. HR's Yes / No from a
  // Master Report import wins over both, from its month on
  // (raniwalaEsicStatus / pf_switches). emp.ctc is the gross.
  const raniwalaCompliance = useCallback((emp) => {
    const now = new Date();
    const gross = Number(emp.ctc) || 0;
    const settings = payrollSettings[emp.id];
    const at = { year: now.getFullYear(), month: now.getMonth() };
    const pf = raniwalaPfStatus({ gross, uan: hasUan(emp), settings, ...at, ctc: emp.salary_ctc });
    const structure = raniwalaStructure(gross);
    const esic = raniwalaEsicStatus({ gross, settings, ...at });
    return {
      pf,
      pfAmount: pf.on ? structure.pf.employee : 0,
      esic,
      esicOn: esic.on,
      esicAmount: esic.on ? raniwalaEsic(structure.basic, structure.basic, esic.force).employee : 0,
    };
  }, [payrollSettings]);
  const hasCompliance = (emp) => {
    if (!raniwala) return !!(emp.pf_enabled || emp.esic_enabled);
    const c = raniwalaCompliance(emp);
    return c.pf.on || c.esicOn;
  };

  const fetchData = useCallback(async () => {
    if (!tenant) return;
    setLoading(true);
    try {
      const [empsRes, attRes, payRes, leaveRes] = await Promise.all([
        // Salary (CTC column) comes from employee_salaries for a salary-private tenant.
        hrSupport ? listActiveEmployees(tenant.id) : listActiveEmployees(tenant.id).then((res) => withSalaries(tenant, res)),
        fetchAllAttendanceWithPunches(tenant.id, year),
        hrSupport ? { data: [] } : fetchAllPayslipsForReport(tenant.id, year),
        listAllLeaveRequests(tenant.id),
      ]);

      // Managers may sit outside the currently-selected outlet, so resolve
      // manager_id -> name from the full tenant roster, not the scoped list.
      setManagerById(Object.fromEntries((empsRes.data || []).map((e) => [e.id, fullName(e)])));
      // Management (owners') logins: not in the attendance register or any sheet.
      const emps     = (empsRes.data || []).filter((e) => !isManagementLogin(e));
      const attAll   = attRes.data   || [];
      const payrolls = payRes.data   || [];
      const leaves   = leaveRes.data || [];

      const attMap = {};
      attAll.forEach(r => {
        if (!attMap[r.profile_id]) attMap[r.profile_id] = {};
        attMap[r.profile_id][r.date] = r;
      });

      const payMap = {};
      payrolls.forEach(pr => {
        (pr.payslips || []).forEach(ps => {
          const key = `${pr.year}-${pr.month}`;
          if (!payMap[ps.profile_id]) payMap[ps.profile_id] = {};
          payMap[ps.profile_id][key] = ps.net_pay;
        });
      });

      const leaveUsed  = {};
      const leaveStats = {};

      leaves.forEach(lr => {
        const yr = lr.start_date ? parseInt(lr.start_date.split('-')[0], 10) : 0;
        if (yr !== year) return;
        // duration_days is the request's real length (0.5 for a half day).
        const days   = lr.duration_days != null ? Number(lr.duration_days) : 1;
        const empId  = lr.profile_id;
        const status = (lr.status || '').toLowerCase();
        if (!leaveStats[empId]) leaveStats[empId] = { approved: 0, pending: 0, rejected: 0, compOffUsed: 0 };
        if (status === 'approved') {
          if (!leaveUsed[empId]) leaveUsed[empId] = 0;
          leaveUsed[empId] += days;
          leaveStats[empId].approved += days;
          if (lr.leave_type === 'Comp Off') leaveStats[empId].compOffUsed += days;
        } else if (status === 'pending') {
          leaveStats[empId].pending += days;
        } else if (status === 'rejected') {
          leaveStats[empId].rejected += days;
        }
      });

      const rows = emps.map(emp => {
        const empAtt      = attMap[emp.id] || {};
        const attRecords  = Object.values(empAtt);
        const presentDays = attRecords.filter(r => isFullPaidDayStatus(r.status)).length;
        const lateDays    = attRecords.filter(r => r.status === 'Late').length;
        const halfDays    = attRecords.filter(r => r.status === 'Half Day').length;
        const leaveDays   = attRecords.filter(r => r.status === 'Leave').length;
        const empPayMap   = payMap[emp.id] || {};
        const payValues   = Object.values(empPayMap);
        const totalNetPaid = payValues.reduce((s, v) => s + (v || 0), 0);
        const sortedKeys   = Object.keys(empPayMap).sort((a, b) => b.localeCompare(a));
        const lastPay      = sortedKeys.length ? empPayMap[sortedKeys[0]] : null;
        const usedThisYear = leaveUsed[emp.id] || 0;
        const leavesRemaining = Math.max(0, (emp.leave_allocation || 0) - usedThisYear);
        const ls = leaveStats[emp.id] || { approved: 0, pending: 0, rejected: 0, compOffUsed: 0 };

        return {
          emp,
          presentDays, lateDays, halfDays, leaveDays,
          totalNetPaid, lastPay,
          usedThisYear, leavesRemaining,
          leaveApproved: ls.approved,
          leavePending:  ls.pending,
          leaveRejected: ls.rejected,
          compOffUsed:   ls.compOffUsed,
          payMap: empPayMap,
        };
      });

      setAllEmployees(emps);
      setAllSummary(rows);
      setLeaveRequests(leaves);
    } catch (err) {
      showToast('Failed to load data: ' + err.message, 'error');
    } finally {
      setLoading(false);
    }
  }, [tenant, year, hrSupport]);

  useEffect(() => { fetchData(); }, [fetchData]);

  const [turnover, setTurnover] = useState([]);
  // Raniwala: the ticked outlets' employee ids (null = all ticked).
  const turnoverIds = useMemo(() => {
    if (!raniwala) return outletProfileIds;
    if (allOutletsPicked) return null;
    return new Set(employees.map((e) => e.id));
  }, [raniwala, outletProfileIds, allOutletsPicked, employees]);
  useEffect(() => {
    if (!tenant || (raniwala && (!pickedOutlets || loading))) return;
    let cancelled = false;
    fetchTurnoverTrend(tenant.id, 6, turnoverIds).then(({ data }) => { if (!cancelled) setTurnover(data || []); });
    return () => { cancelled = true; };
  }, [tenant, raniwala, pickedOutlets, loading, turnoverIds]);

  const fetchAttendanceRange = useCallback(async () => {
    if (!tenant || !attFrom || !attTo) return;
    setAttRangeLoading(true);
    try {
      const [{ data, error }, holRes] = await Promise.all([
        fetchAttendanceRangeWithPunches(tenant.id, attFrom, attTo),
        fetchHolidaysInRange(tenant.id, attFrom, attTo),
      ]);
      if (error) throw error;
      if (holRes.error) throw holRes.error;
      // Kept for every outlet: each report reads it by employee id from its
      // own (outlet-scoped) employee list, and the Office register needs the
      // other outlets' days too.
      const map = {};
      (data || []).forEach(r => {
        if (!map[r.profile_id]) map[r.profile_id] = {};
        map[r.profile_id][r.date] = r;
      });
      setAttRangeMap(map);
      setRangeHolidays(holRes.data || []);
    } catch (err) {
      showToast('Failed to load attendance range: ' + err.message, 'error');
    } finally {
      setAttRangeLoading(false);
    }
  }, [tenant, attFrom, attTo]);

  useEffect(() => { fetchAttendanceRange(); }, [fetchAttendanceRange]);
  // Back on this tab after editing attendance elsewhere (Employee Calendar,
  // Attendance Log): read the range again so the cards show the change. The
  // Raniwala register also re-reads everything itself at download.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') fetchAttendanceRange(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [fetchAttendanceRange]);

  const divisions = useMemo(
    () => [...new Set(employees.map((e) => e.division).filter(Boolean))].sort(),
    [employees],
  );
  // Outlet -> Division -> Department cascade: department options narrow to
  // whichever division is also selected, not just the outlet-scoped roster,
  // so picking a division only ever offers departments that exist within it.
  const departments = useMemo(
    () => [...new Set(
      employees.filter((e) => !divisionFilter || e.division === divisionFilter).map((e) => e.department).filter(Boolean)
    )].sort(),
    [employees, divisionFilter],
  );

  // Outlet/division changed and the current selection no longer applies —
  // clear it back to "All" instead of silently filtering to zero rows.
  useEffect(() => {
    if (divisionFilter && !divisions.includes(divisionFilter)) setDivisionFilter('');
  }, [divisions, divisionFilter]);
  useEffect(() => {
    if (deptFilter && !departments.includes(deptFilter)) setDeptFilter('');
  }, [departments, deptFilter]);

  const matchesDeptDivision = useCallback((emp) => {
    if (deptFilter && emp.department !== deptFilter) return false;
    if (divisionFilter && emp.division !== divisionFilter) return false;
    return true;
  }, [deptFilter, divisionFilter]);

  // Every sheet builder + the row-count preview reads these instead of the
  // raw outlet-scoped `employees`/`summary` state, so the Department/Division
  // filters above apply to every report in one pass.
  const filteredEmployees = useMemo(() => employees.filter(matchesDeptDivision), [employees, matchesDeptDivision]);
  const filteredSummary   = useMemo(() => summary.filter((r) => matchesDeptDivision(r.emp)), [summary, matchesDeptDivision]);

  // One entry per employee with their day rows in the attFrom/attTo range —
  // the single source for the Attendance Log and Absentees sheets.
  // For Raniwala this adds the Absent/Leave days that have no attendance row
  // and rewords under-hours days as Short Fall (rules in lib/attendanceRegister).
  const dayRowsByEmployee = useMemo(() => buildDayRows({
    raniwala, tenant, outlets, employees: filteredEmployees, attByProfile: attRangeMap,
    fromDate: attFrom, toDate: attTo, today: todayStr(), leaves: leaveRequests, holidays: rangeHolidays,
  }), [raniwala, tenant, outlets, filteredEmployees, attRangeMap, attFrom, attTo, leaveRequests, rangeHolidays]);

  // The Attendance Register card: the same day rows laid out one employee per
  // row, one cell per date, plus working days in the range.
  const register = useMemo(() => buildRegister({
    entries: dayRowsByEmployee,
    tenant, outlets, fromDate: attFrom, toDate: attTo, today: todayStr(), holidays: rangeHolidays,
  }), [dayRowsByEmployee, tenant, outlets, attFrom, attTo, rangeHolidays]);

  // The Absentees card: date-wise, everyone with no clock in and no clock
  // out that day — plain absent or on leave. A day with any punch (Short
  // Fall, Mispunch, or someone who punched while on leave) is not listed.
  const absenteeRows = useMemo(() => (
    dayRowsByEmployee
      .flatMap(({ emp, rows }) => rows
        .filter(isAbsenteeDay)
        .map((r) => ({ emp, ...r })))
      .sort((a, b) => a.date.localeCompare(b.date))
  ), [dayRowsByEmployee]);

  // The same absences as a grid: a row per employee absent at least once,
  // a column per date (lib/attendanceRegister), most days absent first.
  const absenteeGrid = useMemo(() => {
    const grid = buildAbsenteeGrid({
      entries: dayRowsByEmployee, tenant, outlets, holidays: rangeHolidays,
      fromDate: attFrom, toDate: attTo, today: todayStr(),
    });
    grid.rows.sort((a, b) => b.absentDays - a.absentDays);
    return grid;
  }, [dayRowsByEmployee, tenant, outlets, rangeHolidays, attFrom, attTo]);

  // Overtime: OT-ticked employees' days that pay OT in the range — the same
  // per-day slabs Run Payroll adds to pay (raniwalaPayableOtHours). The day
  // type uses the employee's own outlet's weekly off (Delhi: Monday); on a
  // weekly off every hour worked counts, there is no shift.
  const overtimeRows = useMemo(() => {
    if (!raniwala) return [];
    const outletById = Object.fromEntries((outlets || []).map((o) => [o.id, o]));
    return filteredEmployees.filter((e) => e.overtime_applicable).flatMap((emp) => (
      Object.values(attRangeMap[emp.id] || {})
        .map((rec) => {
          const dayType = dayTypeFor({ emp, outlet: outletById[emp.outlet_id], tenant, holidays: rangeHolidays, date: rec.date });
          const offDay = dayType === 'Weekly off';
          // Half-day leave kept (Factory, 20261128_6): past the other half.
          // Half-day leave given back (20261202_3): no less than the hours after the shift end.
          const half = !offDay && (!!rec.half_leave_work || rec.after_shift_hours != null);
          return {
            emp, date: rec.date, rec, dayType: half ? `${dayType} · half-day leave` : dayType,
            extra: raniwalaExtraHours(rec.total_hours, offDay, rec.half_leave_work, rec.after_shift_hours), ot: raniwalaPayableOtHours(rec.total_hours, offDay, rec.half_leave_work, rec.after_shift_hours),
          };
        })
        .filter((r) => r.ot > 0)
    )).sort((a, b) => a.date.localeCompare(b.date));
  }, [raniwala, filteredEmployees, attRangeMap, outlets, tenant, rangeHolidays]);

  // Comp off: every day the DB credited (attendance.comp_off_credit) in the
  // range. comp_off_granted = a weekly off / holiday worked; otherwise it was
  // time past the employee's shift on a normal day (20261012_4). The weekly
  // off is the employee's own outlet's (Delhi: Monday — 20261014_2).
  const compOffRows = useMemo(() => {
    if (!raniwala) return [];
    const outletById = Object.fromEntries((outlets || []).map((o) => [o.id, o]));
    return filteredEmployees.flatMap((emp) => {
      const outlet = outletById[emp.outlet_id];
      const shift = compOffShiftHours(outlet, tenant);
      return Object.values(attRangeMap[emp.id] || {})
        .filter((rec) => Number(rec.comp_off_credit) > 0)
        .map((rec) => {
          // Half-day leave kept (Factory, 20261128_6): the day's work is half the shift.
          const half = !rec.comp_off_granted && !!rec.half_leave_work;
          const dayType = dayTypeFor({ emp, outlet, tenant, holidays: rangeHolidays, date: rec.date });
          return {
            emp, date: rec.date, rec, credit: Number(rec.comp_off_credit),
            offDay: !!rec.comp_off_granted, shift: half ? shift / 2 : shift,
            dayType: half ? `${dayType} · half-day leave` : dayType,
            extra: rec.comp_off_granted ? null : Math.max(0, (Number(rec.total_hours) || 0) - (half ? shift / 2 : shift), Number(rec.after_shift_hours) || 0),
          };
        });
    }).sort((a, b) => a.date.localeCompare(b.date));
  }, [raniwala, filteredEmployees, attRangeMap, outlets, tenant, rangeHolidays]);

  // Comp Off Balance sheet: everyone with a non-zero balance, highest first.
  const compOffBalanceRows = useMemo(() => (
    raniwala
      ? filteredEmployees
        .filter((e) => Number(e.comp_off_balance || 0) !== 0)
        .sort((a, b) => Number(b.comp_off_balance) - Number(a.comp_off_balance))
      : []
  ), [raniwala, filteredEmployees]);

  // New Joiners: the whole roster (not the outlet ticks — the report splits
  // Factory / Office itself) joined within the month range, Division /
  // Department filters applied, oldest joiner first.
  const newJoiners = useMemo(() => {
    if (!raniwala) return { factory: [], office: [] };
    const [ty, tm] = joinTo.split('-').map(Number);
    const from = `${joinFrom}-01`;
    const to = dateStr(new Date(ty, tm, 0));
    const factoryIds = new Set((outlets || []).filter((o) => /factory/i.test(o.name || '')).map((o) => o.id));
    const list = allEmployees
      .filter((e) => e.join_date && e.join_date >= from && e.join_date <= to && matchesDeptDivision(e))
      .sort((a, b) => a.join_date.localeCompare(b.join_date) || fullName(a).localeCompare(fullName(b)));
    return {
      factory: list.filter((e) => factoryIds.has(e.outlet_id)),
      office: list.filter((e) => !factoryIds.has(e.outlet_id)),
    };
  }, [raniwala, allEmployees, outlets, joinFrom, joinTo, matchesDeptDivision]);

  // Leavers: exits in the month range, scoped like every other report
  // (outlet ticks / the app-wide outlet, Division / Department) and the
  // status pick, oldest month first. Leavers sit outside the active roster,
  // so the outlet is matched on their own outlet_id (no outlet = every outlet,
  // as OutletViewContext does).
  const inLeaverScope = useCallback((emp) => {
    if (raniwala) return !pickedOutlets || pickedOutlets.has(emp.outlet_id || NO_OUTLET);
    return !selectedOutletId || !emp.outlet_id || emp.outlet_id === selectedOutletId;
  }, [raniwala, pickedOutlets, selectedOutletId]);
  const leaverRows = useMemo(() => {
    return allLeavers
      .filter((r) => r.month && r.month >= leaverFrom && r.month <= leaverTo)
      .filter((r) => leaverStatus === 'all' || leaverStatusKey(r) === leaverStatus)
      .filter((r) => inLeaverScope(r.emp) && matchesDeptDivision(r.emp) && !(raniwala && isRaniwalaHrLogin(r.emp)))
      .sort((a, b) => a.month.localeCompare(b.month)
        || String(a.lastWorkingDay || a.exitDate).localeCompare(String(b.lastWorkingDay || b.exitDate))
        || fullName(a.emp).localeCompare(fullName(b.emp)));
  }, [allLeavers, leaverFrom, leaverTo, leaverStatus, raniwala, inLeaverScope, matchesDeptDivision]);
  // Set inactive by hand and never punched: no exit date, so no month to file them under.
  const leaversNoDate = useMemo(() => allLeavers.filter((r) => !r.month).length, [allLeavers]);

  // Raniwala Employee Details: each leaver's exit (a withdrawn resignation
  // is not one) by profile id — `notice` while still Active (serving
  // notice), `left` once Inactive.
  const exitByProfile = useMemo(() => {
    if (!raniwala) return {};
    // Inactive after a withdrawn resignation: still a leaver, no exit date known.
    return Object.fromEntries(allLeavers
      .filter((r) => r.status !== 'Cancelled' || r.emp.status !== 'Active')
      .map((r) => {
        const cancelled = r.status === 'Cancelled';
        return [r.emp.id, {
          kind: r.emp.status === 'Active' ? 'notice' : 'left',
          manual: r.source === 'manual' || cancelled,
          exitDate: cancelled ? '' : r.exitDate || r.lastWorkingDay || '',
          lastWorkingDay: cancelled ? '' : r.lastWorkingDay || r.exitDate || '',
        }];
      }));
  }, [raniwala, allLeavers]);
  // The inactive employees the sheet adds after the roster: all of them, or
  // only those who left in the month range; outlet ticks + Division /
  // Department as the roster, oldest exit first (no exit date known last).
  const detailLeavers = useMemo(() => {
    if (!raniwala) return [];
    const lastDay = (r) => (exitByProfile[r.emp.id]?.lastWorkingDay || '9999');
    return allLeavers
      .filter((r) => r.emp.status !== 'Active')
      .filter((r) => edAllInactive || (r.status !== 'Cancelled' && r.month && r.month >= edLeaverFrom && r.month <= edLeaverTo))
      .filter((r) => inLeaverScope(r.emp) && matchesDeptDivision(r.emp) && !isRaniwalaHrLogin(r.emp))
      .sort((a, b) => lastDay(a).localeCompare(lastDay(b)) || fullName(a.emp).localeCompare(fullName(b.emp)));
  }, [raniwala, allLeavers, exitByProfile, edAllInactive, edLeaverFrom, edLeaverTo, inLeaverScope, matchesDeptDivision]);
  const servingNoticeCount = useMemo(
    () => filteredSummary.filter((r) => exitByProfile[r.emp.id]?.kind === 'notice').length,
    [filteredSummary, exitByProfile],
  );

  // Increment History card: work anniversaries in the picked month (the
  // salary history itself is read only when the report is downloaded).
  const incAnniversaries = useMemo(() => (
    workAnniversaries(filteredEmployees.filter((e) => !(raniwala && isRaniwalaHrLogin(e))), incMonth)
  ), [filteredEmployees, raniwala, incMonth]);

  // Retention & Probation: the ticked outlets' staff on probation today or
  // with a retention rate (HR's company logins left out), HR's open
  // questions first, then the newest joiners.
  const retentionRows = useMemo(() => {
    if (!raniwala || hrSupport) return [];
    const today = todayStr();
    return filteredEmployees
      .filter((e) => !isRaniwalaHrLogin(e))
      .map((emp) => ({ emp, ...retentionStatusToday({ emp, settings: payrollSettings[emp.id], today }) }))
      .filter((r) => r.status !== 'completed')
      .sort((a, b) => RETENTION_STATUS_ORDER.indexOf(a.status) - RETENTION_STATUS_ORDER.indexOf(b.status)
        || String(b.emp.join_date || '').localeCompare(String(a.emp.join_date || '')));
  }, [raniwala, hrSupport, filteredEmployees, payrollSettings]);
  const retentionNotFilled = retentionRows.filter((r) => r.status === 'not-filled').length;

  const yearOptions = Array.from({ length: 5 }, (_, i) => new Date().getFullYear() - i);

  // Leads every sheet's rows with the employee's own code instead of a
  // row-number serial — a serial renumbers itself whenever rows are
  // sorted/filtered in Excel, while the employee code stays a stable
  // per-employee identifier.
  const empCode = (emp) => ((emp.employee_id || emp.essl_employee_code || '')).toString().toUpperCase();

  // Single source of truth for each report's full column set — read by both
  // the sheet builders below (filtered down to whatever's ticked) and the
  // ColumnPicker UI (so the checklist always matches what actually gets
  // written). Raniwala-only columns (Division, extra Attendance Log/Late
  // Comers fields) only appear here when `raniwala` is true, exactly as they
  // did when hardcoded per-builder.
  function columnsFor(reportId) {
    switch (reportId) {
      case 'employee_details':
        return [
          { header: 'Employee Code', key: 'code', width: 12 },
          { header: 'Employee Name', key: 'name', width: 24 },
          { header: "Father's Name", key: 'fatherName', width: 22 },
          { header: 'Gender', key: 'gender', width: 9 },
          { header: 'Date of Birth', key: 'dob', width: 12 },
          { header: 'Marital Status', key: 'maritalStatus', width: 13 },
          { header: 'Blood Group', key: 'bloodGroup', width: 10 },
          { header: 'Nationality', key: 'nationality', width: 11 },
          { header: 'Phone', key: 'phone', width: 14 },
          { header: 'Email', key: 'email', width: 28 },
          { header: 'Personal Email', key: 'personalEmail', width: 28 },
          { header: 'Alternate Phone', key: 'altPhone', width: 16 },
          { header: 'Department', key: 'department', width: 18 },
          { header: 'Designation', key: 'designation', width: 20 },
          ...(raniwala ? [{ header: 'Division', key: 'division', width: 16 }] : []),
          { header: 'Outlet / Location', key: 'location', width: 16 },
          { header: 'Manager', key: 'manager', width: 22 },
          { header: 'HOD', key: 'hod', width: 22 },
          { header: 'Join Date', key: 'joinDate', width: 12 },
          // Raniwala: leavers are listed too, their exit highlighted.
          ...(raniwala ? [
            { header: 'Employee Status', key: 'empStatus', width: 16 },
            { header: 'Exit Date', key: 'exitDate', width: 13 },
            { header: 'Last Working Day', key: 'lastWorkingDay', width: 15 },
          ] : []),
          { header: 'Current Address', key: 'currentAddress', width: 40 },
          { header: 'Permanent Address', key: 'permanentAddress', width: 40 },
          { header: 'Emergency Contact', key: 'emergencyContact', width: 32 },
          { header: 'PAN', key: 'pan', width: 12 },
          { header: 'Aadhaar', key: 'aadhar', width: 15 },
          // HR Support sees and fills the IFSC (user, 29 Nov 2026), not the account.
          ...(hrSupport ? [{ header: 'IFSC', key: 'ifsc', width: 13 }] : [
            { header: 'Bank Name', key: 'bankName', width: 20 },
            { header: 'Bank A/c No.', key: 'bankAcc', width: 20 },
            { header: 'IFSC', key: 'ifsc', width: 13 },
            // A salary-private tenant (Raniwala) keeps gross / CTC / actual
            // gross apart in employee_salaries; emp.ctc there is the gross.
            ...(tenant?.salary_private ? [
              { header: 'Monthly Gross (₹)', key: 'ctc', width: 16 },
              { header: 'CTC (₹)', key: 'salaryCtc', width: 14 },
              { header: 'Actual Gross (₹)', key: 'actualGross', width: 16 },
              { header: 'Gross Advance (₹)', key: 'grossAdvance', width: 16 },
            ] : [{ header: 'CTC (₹)', key: 'ctc', width: 14 }]),
            { header: 'PF Enabled', key: 'pfEnabled', width: 12 },
            ...(raniwala ? [{ header: 'PF Basis', key: 'pfBasis', width: 30 }] : []),
            { header: 'PF / UAN No.', key: 'pfNumber', width: 16 },
            { header: 'PF Amount (₹)', key: 'pfAmount', width: 15 },
            { header: 'ESIC Enabled', key: 'esicEnabled', width: 14 },
            ...(raniwala ? [{ header: 'ESIC Basis', key: 'esicBasis', width: 30 }] : []),
            { header: 'ESIC No.', key: 'esicNumber', width: 16 },
            { header: 'ESIC Amount (₹)', key: 'esicAmount', width: 16 },
          ]),
          ...(raniwala ? [
            { header: 'OT Applicable', key: 'otApplicable', width: 13 },
            { header: 'Comp Off Eligible', key: 'compOffEligible', width: 16 },
            // Retention as set on the employee (Add / Edit Employee, Run Payroll).
            { header: 'Probation Ends', key: 'probationEnd', width: 14 },
            { header: 'Retention Applicable', key: 'retentionApplicable', width: 14 },
            { header: 'Retention %', key: 'retentionPercent', width: 12 },
            ...(hrSupport ? [] : [{ header: 'Retention / Month (₹)', key: 'retentionAmount', width: 14 }]),
            { header: 'Retention Status', key: 'retentionStatus', width: 30 },
          ] : []),
          { header: 'Leave Allocation', key: 'leaveAllocation', width: 16 },
        ];
      // Employee Details plus the rest of the joining form and the balances
      // today. Join Date sits right after Date of Birth here, and retention
      // (rate + a month on the current gross) follows probation.
      case 'new_joiners': {
        const base = columnsFor('employee_details').filter((c) => !LEAVER_DETAIL_KEYS.includes(c.key));
        const joinCol = base.find((c) => c.key === 'joinDate');
        const cols = base.filter((c) => c.key !== 'joinDate');
        cols.splice(cols.findIndex((c) => c.key === 'dob') + 1, 0, joinCol);
        return [
          ...cols,
          { header: 'ESSL Code', key: 'esslCode', width: 11 },
          { header: 'Weekly Off', key: 'weeklyOff', width: 12 },
          { header: 'Default Shift', key: 'shift', width: 24 },
          { header: 'Probation (Months)', key: 'probation', width: 12 },
          // Probation end + retention come with the Employee Details columns.
          { header: 'Passport No.', key: 'passport', width: 14 },
          { header: 'Earned Leave Balance', key: 'earnedLeave', width: 14 },
          { header: 'Comp Off Balance', key: 'compOffBalance', width: 13 },
        ];
      }
      case 'leavers':
        return [
          { header: 'Exit Month', key: 'month', width: 11 },
          { header: 'Employee Code', key: 'code', width: 12 },
          { header: 'Employee Name', key: 'name', width: 24 },
          { header: 'Outlet / Location', key: 'outlet', width: 16 },
          ...(raniwala ? [{ header: 'Division', key: 'division', width: 16 }] : []),
          { header: 'Department', key: 'department', width: 18 },
          { header: 'Designation', key: 'designation', width: 20 },
          { header: 'Manager', key: 'manager', width: 22 },
          { header: 'Join Date', key: 'joinDate', width: 12 },
          // Raniwala: the leaver's CTC from employee_salaries (read at
          // download). HR Support sees no salary, as in Employee Details.
          ...(raniwala && !hrSupport ? [{ header: 'CTC (₹)', key: 'salaryCtc', width: 14 }] : []),
          { header: 'Applied On (Resignation)', key: 'appliedOn', width: 14 },
          { header: 'Exit Date', key: 'exitDate', width: 12 },
          { header: 'Last Working Day', key: 'lastWorkingDay', width: 14 },
          { header: 'Notice (Days)', key: 'noticeDays', width: 10 },
          { header: 'Tenure', key: 'tenure', width: 10 },
          { header: 'Reason', key: 'reason', width: 28 },
          { header: 'Status', key: 'status', width: 28 },
          { header: 'Employee Status', key: 'empStatus', width: 12 },
          { header: 'Checklist Done / Total', key: 'checklist', width: 12 },
          { header: 'Pending Tasks', key: 'pendingTasks', width: 10 },
          { header: 'Notes', key: 'notes', width: 36 },
        ];
      case 'retention':
        return [
          { header: 'EMP CODE', key: 'code', width: 10 },
          { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
          { header: 'OUTLET', key: 'outlet', width: 18 },
          { header: 'DEPARTMENT', key: 'department', width: 16 },
          { header: 'DESIGNATION', key: 'designation', width: 18 },
          { header: 'JOIN DATE', key: 'joinDate', width: 12 },
          { header: 'PROBATION (MONTHS)', key: 'probationMonths', width: 12 },
          { header: 'PROBATION ENDS', key: 'probationEnd', width: 14 },
          { header: 'PROBATION', key: 'probation', width: 14 },
          { header: 'MONTHLY GROSS (₹)', key: 'gross', width: 14 },
          { header: 'RETENTION SET', key: 'rate', width: 14 },
          { header: 'RETENTION / MONTH (₹)', key: 'perMonth', width: 14 },
          { header: 'TAKEN TILL (LAST MONTH)', key: 'till', width: 16 },
          { header: 'MONTHS LEFT', key: 'monthsLeft', width: 10 },
          { header: 'HELD SO FAR (₹)', key: 'heldTotal', width: 14 },
          { header: 'MONTHS TAKEN', key: 'heldMonths', width: 10 },
          { header: 'LAST TAKEN', key: 'lastTaken', width: 14 },
          { header: 'STATUS', key: 'status', width: 36 },
        ];
      case 'attendance_log':
        return raniwala
          ? [
              { header: 'EMP CODE', key: 'code', width: 10 },
              { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
              { header: 'DESIGNATION', key: 'designation', width: 18 },
              { header: 'DIVISION', key: 'division', width: 16 },
              { header: 'DEPARTMENT', key: 'department', width: 16 },
              { header: 'WEEKLY OFF', key: 'weeklyOff', width: 12 },
              { header: 'STATUS', key: 'status', width: 12 },
              { header: 'MANAGER', key: 'manager', width: 20 },
              { header: 'CLOCK IN', key: 'clockIn', width: 12 },
              { header: 'DATE', key: 'date', width: 12 },
              { header: 'DAY', key: 'day', width: 6 },
              { header: 'CLOCK OUT', key: 'clockOut', width: 12 },
              { header: 'HOURS WORKED', key: 'hoursWorked', width: 16 },
            ]
          : [
              { header: 'ESSL Employee Code', key: 'code', width: 16 },
              { header: 'Employee Name', key: 'name', width: 24 },
              { header: 'Department', key: 'department', width: 18 },
              { header: 'Designation', key: 'designation', width: 20 },
              { header: 'Date', key: 'date', width: 12 },
              { header: 'Day', key: 'day', width: 6 },
              { header: 'Status', key: 'status', width: 12 },
              { header: 'Clock In', key: 'clockIn', width: 12 },
              { header: 'Clock Out', key: 'clockOut', width: 12 },
              { header: 'Hours Worked', key: 'hoursWorked', width: 16 },
            ];
      case 'attendance_register':
        // dayStatus/dayIn/dayOut stand for the sub-columns repeated under
        // every date; everything else is a single column.
        return [
          { header: 'EMP CODE', key: 'code', width: 10 },
          { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
          ...(raniwala ? [{ header: 'DIVISION', key: 'division', width: 14 }] : []),
          { header: 'DEPARTMENT', key: 'department', width: 16 },
          // Several outlets can be ticked at once.
          ...(raniwala ? [{ header: 'OUTLET', key: 'outlet', width: 18 }] : []),
          // Each employee's own weekly off (Gurgaon: per employee).
          ...(raniwala ? [{ header: 'WEEKLY OFF', key: 'weeklyOff', width: 12 }] : []),
          { header: 'DOJ', key: 'doj', width: 11 },
          // Raniwala has it at the end, beside TOTAL PRESENT.
          ...(raniwala ? [] : [{ header: 'WORKING DAYS', key: 'workingDays', width: 10 }]),
          { header: 'Daily Status (every date)', key: 'dayStatus' },
          { header: 'Daily Clock In (every date)', key: 'dayIn' },
          { header: 'Daily Clock Out (every date)', key: 'dayOut' },
          { header: 'PRESENT', key: 'P', width: 9 },
          { header: 'LATE', key: 'Late', width: 7 },
          { header: 'HALF DAY', key: 'HF', width: 9 },
          ...(raniwala ? [
            { header: 'SHORT FALL', key: 'SF', width: 9 },
            { header: 'MISPUNCH', key: 'MP', width: 10 },
          ] : []),
          { header: 'LEAVE', key: 'L', width: 7 },
          ...(raniwala ? [
            { header: 'MARRIAGE LEAVE', key: 'ML', width: 10 },
            { header: 'MISFORTUNE LEAVE', key: 'MFL', width: 11 },
            { header: 'UNPAID LEAVE', key: 'UL', width: 9 },
          ] : []),
          { header: 'ABSENT', key: 'A', width: 8 },
          { header: 'COMP OFF', key: 'CO', width: 9 },
          { header: 'WEEKLY OFF', key: 'WO', width: 9 },
          { header: 'HOLIDAY', key: 'HOL', width: 9 },
          // Raniwala: the days paid for (Run Payroll's count) instead of
          // days present, then each employee's leave balances today.
          ...(raniwala ? [
            { header: 'WORKING DAYS', key: 'workingDays', width: 10 },
            { header: 'EL BALANCE (TODAY)', key: 'elBalance', width: 12 },
            { header: 'COMP OFF BALANCE (TODAY)', key: 'coBalance', width: 13 },
            // Earned Leave + Comp Off, the days off the employee can still take.
            { header: 'TOTAL LEAVE BALANCE (TODAY)', key: 'totalLeaveBalance', width: 13 },
            { header: 'PAID DAYS', key: 'paidDays', width: 10 },
          ] : [{ header: 'TOTAL PRESENT', key: 'presentDays', width: 10 }]),
        ];
      case 'monthly_payroll':
        return [
          { header: 'Employee Code', key: 'code', width: 12 },
          { header: 'Employee Name', key: 'name', width: 24 },
          { header: 'Department', key: 'department', width: 18 },
          { header: 'Designation', key: 'designation', width: 20 },
          ...(raniwala ? [{ header: 'Division', key: 'division', width: 16 }] : []),
          { header: 'Month', key: 'month', width: 14 },
          { header: 'Year', key: 'year', width: 8 },
          { header: 'Net Pay (₹)', key: 'netPay', width: 16 },
        ];
      case 'leave_summary':
        return [
          { header: 'Employee Code', key: 'code', width: 12 },
          { header: 'Employee Name', key: 'name', width: 24 },
          { header: 'Department', key: 'department', width: 18 },
          ...(raniwala ? [{ header: 'Division', key: 'division', width: 16 }] : []),
          { header: 'Opening Balance', key: 'opening', width: 12 },
          { header: 'Monthly Credit', key: 'credited', width: 12 },
          { header: 'HR Added', key: 'hrAdded', width: 10 },
          { header: 'HR Removed', key: 'hrRemoved', width: 10 },
          { header: 'Leave Taken', key: 'taken', width: 10 },
          { header: 'Encashed / Expired', key: 'encashed', width: 12 },
          { header: leaveBalanceHeader(), key: 'remaining', width: 16 },
          { header: 'Comp Off HR Added', key: 'coAdded', width: 12 },
          { header: 'Comp Off HR Removed', key: 'coRemoved', width: 12 },
          { header: 'Comp Off Used', key: 'coUsed', width: 10 },
          { header: 'Comp Off Balance (Today)', key: 'coBalance', width: 14 },
          { header: 'Approved Days', key: 'approved', width: 11 },
          { header: 'Pending Days', key: 'pending', width: 11 },
          { header: 'Rejected Days', key: 'rejected', width: 11 },
          { header: 'HR Edits', key: 'hrEdits', width: 70 },
        ];
      case 'late_comers':
        return raniwala
          ? [
              { header: 'EMP CODE', key: 'code', width: 10 },
              { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
              { header: 'DESIGNATION', key: 'designation', width: 18 },
              { header: 'DIVISION', key: 'division', width: 16 },
              { header: 'DEPARTMENT', key: 'department', width: 16 },
              { header: 'MANAGER', key: 'manager', width: 20 },
              { header: 'LOCATION', key: 'location', width: 14 },
              { header: 'DATE', key: 'date', width: 12 },
              { header: 'CLOCK IN', key: 'clockIn', width: 12 },
              { header: 'CLOCK OUT', key: 'clockOut', width: 12 },
              { header: 'HOURS', key: 'hours', width: 12 },
            ]
          : [
              { header: 'Employee Name', key: 'name', width: 24 },
              { header: 'Department', key: 'department', width: 18 },
              { header: 'Date', key: 'date', width: 12 },
              { header: 'Clock In', key: 'clockIn', width: 12 },
              { header: 'Clock Out', key: 'clockOut', width: 12 },
              { header: 'Hours', key: 'hours', width: 12 },
            ];
      // The grid's lead columns; one column per date always follows them.
      case 'absentees':
        return [
          { header: 'EMP CODE', key: 'code', width: 10 },
          { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
          { header: 'DEPARTMENT', key: 'department', width: 16 },
          { header: 'NO. OF DAYS ABSENT', key: 'absentDays', width: 12 },
        ];
      case 'overtime':
        return [
          { header: 'EMP CODE', key: 'code', width: 10 },
          { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
          { header: 'DESIGNATION', key: 'designation', width: 18 },
          { header: 'DEPARTMENT', key: 'department', width: 16 },
          { header: 'LOCATION', key: 'location', width: 14 },
          { header: 'WEEKLY OFF', key: 'weeklyOff', width: 12 },
          { header: 'DATE', key: 'date', width: 12 },
          { header: 'DAY', key: 'day', width: 6 },
          { header: 'DAY TYPE', key: 'dayType', width: 12 },
          { header: 'CLOCK IN', key: 'clockIn', width: 12 },
          { header: 'CLOCK OUT', key: 'clockOut', width: 12 },
          { header: 'HOURS WORKED', key: 'hoursWorked', width: 14 },
          { header: `EXTRA (PAST ${fmtDuration(RANIWALA_DAY_HOURS).toUpperCase()}; HALF-DAY LEAVE: PAST ${fmtDuration(RANIWALA_DAY_HOURS / 2).toUpperCase()}; WEEKLY OFF: ALL)`, key: 'extra', width: 34 },
          { header: 'OT HOURS', key: 'ot', width: 10 },
        ];
      case 'comp_off':
        return [
          { header: 'EMP CODE', key: 'code', width: 10 },
          { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
          { header: 'DESIGNATION', key: 'designation', width: 18 },
          { header: 'DEPARTMENT', key: 'department', width: 16 },
          { header: 'LOCATION', key: 'location', width: 14 },
          { header: 'WEEKLY OFF', key: 'weeklyOff', width: 12 },
          { header: 'DATE', key: 'date', width: 12 },
          { header: 'DAY', key: 'day', width: 6 },
          { header: 'DAY TYPE', key: 'dayType', width: 12 },
          { header: 'REASON', key: 'reason', width: 26 },
          { header: 'CLOCK IN', key: 'clockIn', width: 12 },
          { header: 'CLOCK OUT', key: 'clockOut', width: 12 },
          { header: 'HOURS WORKED', key: 'hoursWorked', width: 14 },
          { header: 'SHIFT', key: 'shift', width: 10 },
          { header: 'EXTRA', key: 'extra', width: 10 },
          { header: 'COMP OFF EARNED (DAYS)', key: 'credit', width: 22 },
        ];
      case 'increment_history':
        return INCREMENT_HISTORY_COLUMNS;
      default:
        return [];
    }
  }

  const [selectedColumns, setSelectedColumns] = useState({});
  // Raniwala: every sheet always carries the employee code — it can't be
  // unticked in the column picker.
  const lockedKeys = (reportId) => (raniwala && columnsFor(reportId).some((c) => c.key === 'code') ? ['code'] : []);
  const getSelectedKeys = (reportId) => {
    const keys = selectedColumns[reportId] || new Set(columnsFor(reportId).map((c) => c.key));
    const missing = lockedKeys(reportId).filter((k) => !keys.has(k));
    return missing.length ? new Set([...keys, ...missing]) : keys;
  };
  const setSelectedKeys = (reportId, next) =>
    setSelectedColumns((s) => ({ ...s, [reportId]: next }));

  // `extras` = fetchEmployeeMasterExtras() — loaded by the download handlers.
  // Raniwala: the leavers (extras._leavers, loaded at download) follow the roster.
  function addEmployeeDetailsSheet(wb, selectedKeys, extras = {}) {
    const emps = [...filteredSummary.map((r) => r.emp), ...(raniwala ? extras._leavers || [] : [])];
    fillEmployeeDetails(wb.addWorksheet('Employee Details'), emps, selectedKeys, extras);
  }

  // New Joiners: the same columns, Factory on one sheet, every other outlet
  // (Office, B2B Sales, Delhi, Gurugram) on the Office sheet.
  function addNewJoinersSheet(wb, selectedKeys, extras = {}) {
    fillEmployeeDetails(wb.addWorksheet('New Joiners - Factory'), newJoiners.factory, selectedKeys, extras, 'new_joiners');
    fillEmployeeDetails(wb.addWorksheet('New Joiners - Office'), newJoiners.office, selectedKeys, extras, 'new_joiners');
  }

  // Leavers: a month-wise summary (count per status), every leaver on one
  // sheet, then one sheet per exit month — same columns, coloured by status.
  // `salaries` = loadLeaverSalaries() ({ [profileId]: employee_salaries row }).
  function addLeaversSheet(wb, selectedKeys, salaries = {}) {
    const outletName = Object.fromEntries((outlets || []).map((o) => [o.id, o.name]));
    const cols = columnsFor('leavers').filter((c) => selectedKeys.has(c.key));
    const months = [];
    let [y, m] = leaverFrom.split('-').map(Number);
    while (`${y}-${String(m).padStart(2, '0')}` <= leaverTo) {
      months.push(`${y}-${String(m).padStart(2, '0')}`);
      m += 1;
      if (m > 12) { m = 1; y += 1; }
    }

    // Summary: every month in the range, a zero month included.
    const wsSum = wb.addWorksheet('Leavers Summary');
    wsSum.columns = [
      { header: 'Month', key: 'month', width: 12 },
      { header: 'Total Leavers', key: 'total', width: 12 },
      { header: 'Left (Completed)', key: 'left', width: 14 },
      { header: 'Serving Notice', key: 'notice', width: 14 },
      { header: 'Inactive — no offboarding', key: 'manual', width: 16 },
      { header: 'Cancelled (Withdrawn)', key: 'cancelled', width: 16 },
    ];
    const blank = () => ({ total: 0, left: 0, notice: 0, manual: 0, cancelled: 0 });
    const byMonth = Object.fromEntries(months.map((m) => [m, blank()]));
    leaverRows.forEach((r) => {
      const s = byMonth[r.month];
      if (!s) return;
      const key = LEAVER_STATUS[leaverStatusKey(r)]?.summaryKey;
      if (key) s[key]++;
      // A withdrawn resignation is not a leaver.
      if (key !== 'cancelled') s.total++;
    });
    const grand = blank();
    months.forEach((m) => {
      wsSum.addRow({ month: monthShort(m), ...byMonth[m] });
      Object.keys(grand).forEach((k) => { grand[k] += byMonth[m][k]; });
    });
    applySheetChrome(wsSum, wsSum.columns.length);
    wsSum.addRow({ month: 'TOTAL', ...grand }).font = { bold: true };
    wsSum.addRow({});
    wsSum.addRow({ month: 'Total Leavers counts Left + Serving Notice + Inactive; Cancelled (resignation withdrawn) is listed but not counted.' }).font = { italic: true, color: { argb: 'FF666666' } };

    const fillSheet = (ws, rows) => {
      ws.columns = cols;
      rows.forEach((r) => {
        const { emp } = r;
        const st = LEAVER_STATUS[leaverStatusKey(r)] || { text: r.status };
        const lastDay = r.lastWorkingDay || r.exitDate;
        const row = ws.addRow({
          month: monthShort(r.month),
          code: empCode(emp),
          name: cap(fullName(emp)),
          outlet: outletName[emp.outlet_id] || cap(emp.outlet_location),
          division: cap(emp.division),
          department: cap(emp.department),
          designation: cap(emp.designation),
          manager: emp.manager_id ? cap(managerById[emp.manager_id] || '') : '',
          joinDate: dmy(emp.join_date),
          salaryCtc: salaries[emp.id]?.ctc != null ? Number(salaries[emp.id].ctc) : '',
          appliedOn: dmy(r.appliedOn),
          exitDate: dmy(r.exitDate),
          lastWorkingDay: dmy(lastDay),
          noticeDays: r.appliedOn && lastDay ? daysBetween(r.appliedOn, lastDay) : '',
          tenure: tenureText(emp.join_date, lastDay),
          reason: r.reason,
          status: st.text,
          empStatus: emp.status || '',
          checklist: r.tasksTotal ? `${r.tasksDone} / ${r.tasksTotal}` : '',
          pendingTasks: r.tasksTotal ? r.tasksTotal - r.tasksDone : '',
          notes: r.source === 'manual' ? 'Exit date = last attendance day' : r.notes,
        });
        if (st.fill) row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: st.fill } };
      });
      applySheetChrome(ws, cols.length);
    };

    fillSheet(wb.addWorksheet('All Leavers'), leaverRows);
    months.forEach((m) => {
      const rows = leaverRows.filter((r) => r.month === m);
      if (rows.length) fillSheet(wb.addWorksheet(`Leavers ${monthShort(m)}`), rows);
    });
  }

  // Retention & Probation: `taken` = fetchRetentionTaken() at download time.
  function addRetentionSheet(wb, selectedKeys, taken = {}) {
    const ws = wb.addWorksheet('Retention & Probation');
    ws.columns = columnsFor('retention').filter((c) => selectedKeys.has(c.key));
    const outletById = Object.fromEntries((outlets || []).map((o) => [o.id, o.name]));
    const now = new Date();
    let perMonthTotal = 0;
    let heldTotal = 0;
    retentionRows.forEach((r) => {
      const { emp } = r;
      const gross = Number(emp.ctc) || 0;
      const active = r.status === 'taken';
      const perMonth = active ? Math.round((gross * r.percent) / 100) : 0;
      const last = active ? retentionLastMonth(r.probationEnd) : null;
      const held = taken[emp.id] || null;
      perMonthTotal += perMonth;
      heldTotal += held?.total || 0;
      const row = ws.addRow({
        code: empCode(emp),
        name: cap(fullName(emp)),
        outlet: cap(outletById[emp.outlet_id] || emp.outlet_location),
        department: cap(emp.department),
        designation: cap(emp.designation),
        joinDate: emp.join_date || '',
        probationMonths: Number(emp.probation_months) > 0 ? Number(emp.probation_months) : RANIWALA_RULES.probationMonths,
        probationEnd: r.probationEnd || '',
        probation: !r.onProbation ? 'Completed' : r.extended ? 'Extended' : 'On probation',
        gross,
        rate: r.status === 'not-filled' ? 'NOT FILLED' : r.percent ? `${r.percent}%` : 'None',
        perMonth,
        till: last ? monthLabel(last.month, last.year) : '',
        monthsLeft: last ? monthsThrough(now.getFullYear(), now.getMonth(), last) : '',
        heldTotal: held?.total || 0,
        heldMonths: held?.months || 0,
        lastTaken: held?.last ? monthLabel(held.last.month, held.last.year) : '',
        status: RETENTION_STATUS_TEXT[r.status],
      });
      if (r.status === 'not-filled') row.eachCell((cell) => { cell.fill = ASK_FILL; });
    });
    applySheetChrome(ws, ws.columns.length);
    const totalRow = ws.addRow({ name: 'TOTAL', perMonth: perMonthTotal, heldTotal });
    totalRow.font = { bold: true };
  }

  function fillEmployeeDetails(ws, emps, selectedKeys, extras, reportId = 'employee_details') {
    ws.columns = columnsFor(reportId).filter((c) => selectedKeys.has(c.key));
    const address = (a) => ['line1', 'line2', 'city', 'state', 'pincode', 'country']
      .map((k) => (a?.[k] || '').toString().trim()).filter(Boolean).join(', ');
    const contacts = (list) => (Array.isArray(list) ? list : [])
      .map((c) => [c.name, c.relation && `(${c.relation})`, c.phone].filter(Boolean).join(' ')).filter(Boolean).join('; ');
    // Phone-only logins carry a placeholder address, not a real email.
    const realEmail = (e) => (/crewcore\.internal$/i.test(e || '') ? '' : (e || ''));
    const today = todayStr();
    emps.forEach((rosterEmp) => {
      const x = extras[rosterEmp.id] || {};
      // Bank / UAN as saved right now (the employee may have just updated
      // them), not as the page loaded them.
      const emp = { ...rosterEmp };
      ['bank_acc', 'bank_name', 'ifsc_code', 'pf_number'].forEach((k) => { if (k in x) emp[k] = x[k]; });
      const d = x.details || {};
      // Raniwala: retention as the Retention & Probation sheet works it out
      // (a month on the current gross, only while it is being taken), and
      // PF / ESIC as payroll takes them this month.
      const ret = raniwala
        ? retentionStatusToday({ emp, settings: payrollSettings[emp.id], today })
        : null;
      const comp = raniwala && !hrSupport ? raniwalaCompliance(emp) : null;
      const exit = reportId === 'employee_details' ? exitByProfile[emp.id] : null;
      const row = ws.addRow({
        code: empCode(emp),
        name: cap(fullName(emp)),
        fatherName: cap(x.father_name),
        gender: d.gender || '',
        dob: x.date_of_birth || d.date_of_birth || '',
        maritalStatus: d.marital_status || '',
        bloodGroup: d.blood_group || '',
        nationality: d.nationality || '',
        phone: x.phone || '',
        email: realEmail(x.email),
        personalEmail: d.personal_email || '',
        altPhone: d.work_number || d.residence_number || '',
        department: cap(emp.department),
        designation: cap(emp.designation),
        ...(raniwala ? { division: cap(emp.division) } : {}),
        location: cap(emp.outlet_location),
        manager: cap(managerById[emp.manager_id] || x.manager_display_name),
        hod: cap(managerById[x.hod_id] || x.hod_display_name),
        joinDate: emp.join_date || '',
        empStatus: !exit ? 'Active' : exit.kind === 'notice' ? 'Serving Notice' : exit.manual ? 'Inactive (no offboarding)' : 'Left',
        exitDate: exit?.exitDate || '',
        lastWorkingDay: exit?.lastWorkingDay || '',
        currentAddress: address(d.current_address),
        permanentAddress: address(d.permanent_address),
        emergencyContact: contacts(d.emergency_contacts),
        pan: x.pan || '',
        aadhar: x.aadhar || '',
        bankName: emp.bank_name || '',
        bankAcc: emp.bank_acc || '',
        ifsc: emp.ifsc_code || '',
        ctc: emp.ctc || 0,
        salaryCtc: emp.salary_ctc || 0,
        actualGross: emp.actual_gross || 0,
        grossAdvance: emp.gross_advance || 0,
        pfEnabled: (comp ? comp.pf.on : emp.pf_enabled) ? 'Yes' : 'No',
        pfBasis: comp ? statutoryReasonText(comp.pf, PF_STATUS_TEXT) : '',
        pfNumber: emp.pf_number || '',
        pfAmount: comp ? comp.pfAmount : emp.pf_amount || 0,
        esicEnabled: (comp ? comp.esicOn : emp.esic_enabled) ? 'Yes' : 'No',
        esicBasis: comp ? statutoryReasonText(comp.esic, ESIC_STATUS_TEXT) : '',
        esicNumber: x.esic_number || '',
        esicAmount: comp ? comp.esicAmount : emp.esic_amount || 0,
        otApplicable: emp.overtime_applicable ? 'Yes' : 'No',
        compOffEligible: emp.comp_off_eligible ? 'Yes' : 'No',
        leaveAllocation: emp.leave_allocation || 0,
        esslCode: emp.essl_employee_code || '',
        weeklyOff: weeklyOffOf(emp),
        shift: x.shift_label || 'Company Default',
        probation: emp.probation_months ?? '',
        probationEnd: ret?.probationEnd ? fmtYmd(ret.probationEnd) : '',
        retentionApplicable: !ret ? '' : ret.status === 'not-filled' ? 'NOT FILLED' : ret.percent ? 'Yes' : 'No',
        retentionPercent: !ret ? '' : ret.status === 'not-filled' ? 'NOT FILLED' : ret.percent ? `${ret.percent}%` : 'None',
        retentionAmount: ret?.status === 'taken' ? Math.round(((Number(emp.ctc) || 0) * ret.percent) / 100) : 0,
        retentionStatus: ret ? `${RETENTION_STATUS_TEXT[ret.status]}${ret.extended && ret.onProbation ? ' (probation extended)' : ''}` : '',
        passport: x.passport_number || '',
        earnedLeave: x.earned_leave_balance || 0,
        compOffBalance: Number(emp.comp_off_balance || 0),
      });
      if (ret?.status === 'not-filled') {
        ['retentionApplicable', 'retentionPercent'].forEach((k) => { if (selectedKeys.has(k)) row.getCell(k).fill = ASK_FILL; });
      }
      // PF is deducted but no UAN is on file: HR still has to fill it.
      if (comp?.pf.on && !hasUan(emp) && selectedKeys.has('pfNumber')) row.getCell('pfNumber').fill = ASK_FILL;
      // A leaver: the whole row tinted (cells already flagged keep their
      // colour), Status / Exit Date / Last Working Day marked strong.
      if (exit) {
        const mark = LEAVER_DETAIL_MARK[exit.kind];
        row.eachCell({ includeEmpty: true }, (cell) => { if (!cell.fill) cell.fill = mark.row; });
        LEAVER_DETAIL_KEYS.forEach((k) => {
          if (!selectedKeys.has(k)) return;
          const cell = row.getCell(k);
          cell.fill = mark.cell;
          cell.font = mark.font;
        });
        if (selectedKeys.has('joinDate')) {
          const cell = row.getCell('joinDate');
          cell.fill = LEAVER_JOIN_MARK.fill;
          cell.font = LEAVER_JOIN_MARK.font;
        }
      }
    });
    applySheetChrome(ws, ws.columns.length);
  }

  // Raniwala Jewellers' downloads follow the same column order as the
  // Attendance page's daily download: EMP CODE, EMPLOYEE NAME, DESIGNATION,
  // DIVISION, DEPARTMENT, STATUS, MANAGER, CLOCK IN — with DATE/DAY/CLOCK OUT/HOURS
  // WORKED appended since this report spans a date range instead of a single
  // day; other tenants keep the original layout. Only the row for a date an
  // employee was actually marked Late gets highlighted — an employee with,
  // say, 15 days of data in range has just their late day(s) flagged, not
  // every row.
  function addAttendanceLogSheet(wb, selectedKeys) {
    const ws = wb.addWorksheet('Attendance Log');
    ws.columns = columnsFor('attendance_log').filter((c) => selectedKeys.has(c.key));

    dayRowsByEmployee.forEach(({ emp, rows }) => {
      const name = fullName(emp);
      // rec is null on a Raniwala Absent/Leave day that has no attendance row.
      rows.forEach(({ date: dt, rec, status: dayStatus, leaveLabel }) => {
        // Own Marriage / Misfortune / Unpaid Leave read by name.
        const status = (dayStatus === 'Leave' && leaveLabel) || dayStatus;
        const dayName     = new Date(dt + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short' });
        const clockIn     = getFirstIn(rec?.punches);
        const clockOut    = getLastOut(rec?.punches);
        const hoursWorked = rec?.total_hours != null ? fmtDuration(rec.total_hours) : '';
        const row = ws.addRow(raniwala
          ? {
              code: empCode(emp), name: cap(name), designation: cap(emp.designation), division: cap(emp.division), department: cap(emp.department),
              weeklyOff: weeklyOffOf(emp), status, manager: cap(managerById[emp.manager_id]),
              clockIn: clockIn ? fmtTime12(clockIn) : '',
              date: dt, day: dayName,
              clockOut: clockOut ? fmtTime12(clockOut) : '',
              hoursWorked,
            }
          : {
              code: empCode(emp), name: cap(name), department: cap(emp.department), designation: cap(emp.designation),
              date: dt, day: dayName, status,
              clockIn: clockIn ? fmtTime12(clockIn) : '',
              clockOut: clockOut ? fmtTime12(clockOut) : '',
              hoursWorked,
            });
        if (status === 'Late') {
          row.eachCell((cell) => {
            cell.fill = FLAG_FILL;
            cell.font = FLAG_FONT;
          });
        }
      });
    });
    applySheetChrome(ws, ws.columns.length);
  }

  // HR's register layout: title, filters and legend, then a two-row header —
  // the employee columns, each date over its STATUS / IN / OUT sub-columns,
  // and the totals — one row per employee, each date coloured by its status.
  // Raniwala's register, built afresh at download so every edit made since
  // the page opened (Employee Calendar, Attendance Log, leave approvals, HR's
  // balance edits) is in it: the attendance over the range plus the sandwich
  // rule's edge days, holidays, leave requests and leave balances, all read
  // now. PAID DAYS is Run Payroll's count (rangePaidSummary) and the weekly
  // offs / holidays it leaves unpaid show as A, so the cells add up to it.
  // Returns { register, paidDays, elBalance, coBalance } ({ [id]: n }).
  async function loadRegisterExtras() {
    if (!raniwala || !attFrom || !attTo || attFrom > attTo) return undefined;
    const span = rangePaidDaysSpan(attFrom, attTo, REGISTER_EDGE_DAYS);
    const [attRes, holRes, typesRes, sandwichRes, balRes, leaveRes, coRes] = await Promise.all([
      fetchAttendanceRangeWithPunches(tenant.id, span.from, span.to),
      fetchHolidaysInRange(tenant.id, span.from, span.to),
      listLeaveTypes(tenant.id),
      fetchLeaveSandwichDaysInRange(tenant.id, span.from, span.to),
      // The whole tenant's (one row per employee and type): a few hundred ids
      // in an .in() filter would make the request URL too long.
      fetchTenantLeaveBalances(tenant.id),
      listAllLeaveRequests(tenant.id),
      fetchTenantCompOffSummary(tenant.id, attFrom, attTo),
    ]);
    const error = attRes.error || holRes.error || typesRes.error || sandwichRes.error || balRes.error || leaveRes.error || coRes.error;
    if (error) throw error;
    const attBy = {};
    const rangeAtt = {};
    (attRes.data || []).forEach((a) => {
      (attBy[a.profile_id] = attBy[a.profile_id] || {})[a.date] = a;
      if (a.date >= attFrom && a.date <= attTo) (rangeAtt[a.profile_id] = rangeAtt[a.profile_id] || {})[a.date] = a;
    });
    const holidays = holRes.data || [];
    const leaves = leaveRes.data || [];
    const unpaidLeaveTypes = (typesRes.data || []).filter((t) => t.is_paid === false).map((t) => t.name);
    const outletById = Object.fromEntries((outlets || []).map((o) => [o.id, o]));
    const today = todayStr();
    const paidDays = {};
    const unpaidOffDates = {};
    filteredEmployees.forEach((emp) => {
      const res = rangePaidSummary({
        fromDate: attFrom, toDate: attTo, edgeDays: REGISTER_EDGE_DAYS,
        emp, tenant, outlet: outletById[emp.outlet_id] || null,
        attByDate: attBy[emp.id] || {},
        holidays,
        leaves: leaves.filter((lr) => lr.profile_id === emp.id && (lr.status || '').toLowerCase() === 'approved'),
        unpaidLeaveTypes, today,
        sandwichDays: (sandwichRes.data || []).filter((x) => x.profile_id === emp.id),
      });
      paidDays[emp.id] = res.paidDays;
      unpaidOffDates[emp.id] = res.sandwichDates;
    });
    const freshRegister = buildRegister({
      entries: buildDayRows({
        raniwala, tenant, outlets, employees: filteredEmployees, attByProfile: rangeAtt,
        fromDate: attFrom, toDate: attTo, today, leaves, holidays, unpaidLeaveTypes,
      }),
      tenant, outlets, fromDate: attFrom, toDate: attTo, today, holidays, unpaidOffDates,
    });
    // Earned Leave, as Leave Balances and the app show it.
    const elBalance = {};
    (balRes.data || [])
      .filter((b) => /earned/i.test(b.leave_type?.name || ''))
      .forEach((b) => { elBalance[b.profile_id] = (elBalance[b.profile_id] || 0) + Number(b.balance || 0); });
    return { register: freshRegister, paidDays, elBalance, coBalance: coRes.balance || {} };
  }

  function addAttendanceRegisterSheet(wb, selectedKeys, extras) {
    const ws = wb.addWorksheet('Attendance Register');
    const cols = columnsFor('attendance_register');
    const firstPart = cols.findIndex((c) => c.key === REGISTER_DAY_PARTS[0].key);
    const lead = cols.slice(0, firstPart).filter((c) => selectedKeys.has(c.key));
    const totals = cols.slice(firstPart + REGISTER_DAY_PARTS.length).filter((c) => selectedKeys.has(c.key));
    const parts = REGISTER_DAY_PARTS.filter((p) => selectedKeys.has(p.key));
    const { dates, rows } = extras?.register || register;
    const colCount = lead.length + dates.length * parts.length + totals.length;
    const HEAD = 4;

    const filters = [scopeLabel, divisionFilter, deptFilter].filter(Boolean).join(' · ');
    const outletName = Object.fromEntries((outlets || []).map((o) => [o.id, o.name]));
    const note = (row, value, font) => Object.assign(ws.getCell(row, 1), { value, font });
    note(1, `ATTENDANCE REGISTER — ${shortDate(attFrom)} to ${shortDate(attTo)} (${dates.length} days)`, { bold: true, size: 13 });
    note(2, [tenant?.company_name, filters].filter(Boolean).join(' · '), { bold: true, color: { argb: 'FF595959' } });
    note(3, REGISTER_LEGEND, { italic: true, size: 9, color: { argb: 'FF595959' } });

    const head = (r, c, value) => Object.assign(ws.getCell(r, c), {
      value,
      fill: REGISTER_HEAD_FILL,
      font: { bold: true, color: { argb: 'FFFFFFFF' } },
      alignment: { horizontal: 'center', vertical: 'middle', wrapText: true },
      border: REGISTER_BOX,
    });
    // A single column spanning both header rows.
    const tallHead = (c, col) => {
      head(HEAD, c, col.header);
      head(HEAD + 1, c, col.header);
      ws.mergeCells(HEAD, c, HEAD + 1, c);
      ws.getColumn(c).width = col.width;
    };
    let c = 1;
    lead.forEach((col) => tallHead(c++, col));
    dates.forEach(({ date }) => {
      parts.forEach((p, i) => {
        head(HEAD, c + i, `${shortDate(date)} ${dayName(date)}`);
        head(HEAD + 1, c + i, p.sub);
        ws.getColumn(c + i).width = p.width;
      });
      if (parts.length > 1) ws.mergeCells(HEAD, c, HEAD, c + parts.length - 1);
      c += parts.length;
    });
    totals.forEach((col) => tallHead(c++, col));
    ws.getRow(HEAD).height = 30;

    rows.forEach(({ emp, workingDays, presentDays, counts, cells }, i) => {
      const r = HEAD + 2 + i;
      let col = 1;
      const put = (value, style, align = 'center') => {
        const cell = Object.assign(ws.getCell(r, col++), { value, border: REGISTER_BOX, alignment: { horizontal: align } });
        if (style) {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: style[0] } };
          cell.font = { color: { argb: style[1] } };
        }
      };
      const leadValues = {
        code: empCode(emp), name: cap(fullName(emp)), division: cap(emp.division),
        department: cap(emp.department), outlet: outletName[emp.outlet_id] || '', doj: dmy(emp.join_date), workingDays,
        weeklyOff: weeklyOffOf(emp),
      };
      lead.forEach((l) => put(leadValues[l.key], null, l.key === 'name' ? 'left' : 'center'));
      cells.forEach((day) => {
        const style = REGISTER_STYLE[day.code];
        parts.forEach((p) => put(
          p.key === 'dayStatus' ? day.code
            : p.key === 'dayIn' ? (day.in ? fmtTime12(day.in) : '')
              : (day.out ? fmtTime12(day.out) : ''),
          style,
        ));
      });
      // Raniwala: PAID DAYS as Run Payroll counts them from attendance
      // (rangePaidDays), and the leave balances today.
      const round2 = (n) => Math.round(Number(n || 0) * 100) / 100;
      const el = Number(extras?.elBalance?.[emp.id] || 0);
      const co = Number(extras?.coBalance?.[emp.id] ?? emp.comp_off_balance ?? 0);
      const totalValues = {
        presentDays, workingDays,
        paidDays: round2(extras?.paidDays?.[emp.id]),
        elBalance: round2(el),
        coBalance: round2(co),
        totalLeaveBalance: round2(el + co),
      };
      totals.forEach((t) => put(t.key in totalValues ? totalValues[t.key] : (counts[t.key] || 0)));
    });

    ws.views = [{ state: 'frozen', xSplit: Math.min(2, lead.length), ySplit: HEAD + 1 }];
    ws.autoFilter = { from: { row: HEAD + 1, column: 1 }, to: { row: HEAD + 1, column: colCount } };
  }

  function addMonthlyPayrollSheet(wb, selectedKeys) {
    const ws = wb.addWorksheet('Monthly Payroll');
    ws.columns = columnsFor('monthly_payroll').filter((c) => selectedKeys.has(c.key));
    filteredSummary.forEach(({ emp, payMap: pm }) => {
      const name = fullName(emp);
      Object.keys(pm).sort((a, b) => b.localeCompare(a)).forEach(key => {
        const [y, m] = key.split('-').map(Number);
        ws.addRow({
          code: empCode(emp),
          name: cap(name),
          department: cap(emp.department),
          designation: cap(emp.designation),
          ...(raniwala ? { division: cap(emp.division) } : {}),
          month: new Date(y, m - 1).toLocaleDateString('en-IN', { month: 'long' }),
          year: y,
          netPay: pm[key] ?? 0,
        });
      });
    });
    applySheetChrome(ws, ws.columns.length);
  }

  // The balance column is today's for this year (every ledger row, the same
  // number Leave Balances and the app show); an earlier year shows 31 Dec.
  const currentYear = new Date().getFullYear();
  function leaveBalanceHeader() {
    return year >= currentYear ? 'Leave Balance (Today)' : `Leave Balance (31 Dec ${year})`;
  }

  // Read when Leave Summary is downloaded (not on page open): the whole leave
  // ledger, the leave types, and the comp off counters + HR's comp off edits
  // of the year — so the sheet is live, HR's latest +/- included.
  async function loadLeaveSummaryData() {
    const [ledgerRes, typesRes, coRes] = await Promise.all([
      fetchTenantLeaveLedger(tenant.id),
      listLeaveTypes(tenant.id),
      fetchTenantCompOffSummary(tenant.id, `${year}-01-01`, `${year}-12-31`),
    ]);
    if (ledgerRes.error) throw ledgerRes.error;
    if (typesRes.error) throw typesRes.error;
    if (coRes.error) throw coRes.error;
    return { ledger: ledgerRes.data, leaveTypes: typesRes.data, compOff: coRes };
  }

  function addLeaveSummarySheet(wb, selectedKeys, data) {
    const ws = wb.addWorksheet('Leave Summary');
    ws.columns = columnsFor('leave_summary').filter((c) => selectedKeys.has(c.key));
    const { ledger = [], leaveTypes = [], compOff = { balance: {}, adjustments: [] } } = data || {};

    // Earned Leave is the balance employees spend (as on Leave Balances);
    // a tenant without one counts every balance-tracked type.
    const tracked = leaveTypes.filter((lt) => !lt.is_unlimited);
    const earned = tracked.filter((lt) => /earned/i.test(lt.name));
    const typeIds = new Set((earned.length ? earned : tracked).map((lt) => lt.id));
    const yearStart = `${year}-01-01`;
    const yearEnd = year >= currentYear ? '9999-12-31' : `${year}-12-31`;
    const round = (n) => Math.round(n * 100) / 100;
    const fmtD = (n) => (n > 0 ? '+' : '−') + String(round(Math.abs(n)));
    const fmtDate = (d) => new Date(`${d.slice(0, 10)}T00:00:00`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });

    // Per employee: opening = everything before the year + the carried-forward
    // base + an opening balance given on joining; Allocation rows are HR's
    // +/- edits on Leave Balances (and leave given back for a worked day).
    const per = {};
    const row = (id) => (per[id] ||= { opening: 0, credited: 0, hrAdded: 0, hrRemoved: 0, taken: 0, encashed: 0, coAdded: 0, coRemoved: 0, edits: [] });
    ledger.forEach((l) => {
      if (!typeIds.has(l.leave_type_id) || l.effective_date > yearEnd) return;
      const r = row(l.profile_id);
      const days = Number(l.days) || 0;
      const opening = l.entry_type === 'Carry Forward' || (l.entry_type === 'Allocation' && /^opening balance/i.test(l.note || ''));
      if (l.effective_date < yearStart || opening) { r.opening += days; return; }
      if (l.entry_type === 'Accrual') r.credited += days;
      else if (l.entry_type === 'Deduction') r.taken -= days;
      else if (l.entry_type === 'Allocation') {
        if (days >= 0) r.hrAdded += days; else r.hrRemoved -= days;
        r.edits.push({ date: l.effective_date, text: `${fmtDate(l.effective_date)}: ${fmtD(days)} EL${l.note ? ` (${l.note})` : ''}` });
      } else r.encashed -= days; // Encashment / Expiry
    });
    compOff.adjustments.forEach((a) => {
      const r = row(a.profile_id);
      const days = Number(a.days) || 0;
      if (days >= 0) r.coAdded += days; else r.coRemoved -= days;
      r.edits.push({ date: a.created_at, text: `${fmtDate(a.created_at)}: ${fmtD(days)} Comp Off${a.note ? ` (${a.note})` : ''}` });
    });

    filteredSummary.forEach(({ emp, leaveApproved, leavePending, leaveRejected, compOffUsed }) => {
      const r = row(emp.id);
      ws.addRow({
        code: empCode(emp),
        name: cap(fullName(emp)),
        department: cap(emp.department),
        ...(raniwala ? { division: cap(emp.division) } : {}),
        opening: round(r.opening),
        credited: round(r.credited),
        hrAdded: round(r.hrAdded),
        hrRemoved: round(r.hrRemoved),
        taken: round(r.taken),
        encashed: round(r.encashed),
        remaining: round(r.opening + r.credited + r.hrAdded - r.hrRemoved - r.taken - r.encashed),
        coAdded: round(r.coAdded),
        coRemoved: round(r.coRemoved),
        coUsed: round(compOffUsed || 0),
        coBalance: round(compOff.balance[emp.id] ?? Number(emp.comp_off_balance || 0)),
        approved: round(leaveApproved),
        pending: round(leavePending),
        rejected: round(leaveRejected),
        hrEdits: r.edits.sort((a, b) => a.date.localeCompare(b.date)).map((e) => e.text).join('\n'),
      });
    });
    applySheetChrome(ws, ws.columns.length);
    const editsCol = ws.columns.findIndex((c) => c.key === 'hrEdits') + 1;
    if (editsCol) ws.getColumn(editsCol).alignment = { wrapText: true, vertical: 'top' };
  }

  // Late instances (status === 'Late') within the shared attFrom/attTo range —
  // reads the exact same attRangeMap the Attendance Log card already fetches,
  // so "Late Comers" is just a filtered view of the same range, not a second
  // date picker or a second fetch.
  function lateInstancesInRange() {
    const instances = [];
    filteredEmployees.forEach((emp) => {
      const am = attRangeMap[emp.id] || {};
      Object.keys(am).sort().forEach((dt) => {
        const rec = am[dt];
        if (rec.status !== 'Late') return;
        instances.push({ emp, date: dt, rec });
      });
    });
    return instances;
  }

  function addLateComersSheet(wb, selectedKeys) {
    const instances = lateInstancesInRange();

    const ws = wb.addWorksheet('Late Instances');
    ws.columns = columnsFor('late_comers').filter((c) => selectedKeys.has(c.key));
    instances.forEach(({ emp, date, rec }) => {
      const clockIn  = getFirstIn(rec.punches);
      const clockOut = getLastOut(rec.punches);
      const hours    = rec.total_hours != null ? fmtDuration(rec.total_hours) : '';
      ws.addRow(raniwala
        ? {
            code: empCode(emp), name: cap(fullName(emp)), designation: cap(emp.designation),
            division: cap(emp.division), department: cap(emp.department),
            manager: cap(managerById[emp.manager_id]), location: cap(emp.outlet_location),
            date, clockIn: clockIn ? fmtTime12(clockIn) : '', clockOut: clockOut ? fmtTime12(clockOut) : '', hours,
          }
        : {
            name: cap(fullName(emp)), department: cap(emp.department),
            date, clockIn: clockIn ? fmtTime12(clockIn) : '', clockOut: clockOut ? fmtTime12(clockOut) : '', hours,
          });
    });
    applySheetChrome(ws, ws.columns.length);

    // Repeat Offenders summary — a fixed small sheet, not part of the column
    // picker (same as how every other report here is a single configurable
    // sheet plus this one extra always-on summary).
    const counts = {};
    instances.forEach((r) => { counts[r.emp.id] = (counts[r.emp.id] || 0) + 1; });
    const threshold = 3 * monthsInRange(attFrom, attTo);
    const wsSummary = wb.addWorksheet('Repeat Offenders');
    wsSummary.columns = [
      { header: 'Employee Code', key: 'code', width: 12 },
      { header: 'Employee Name', key: 'name', width: 24 },
      { header: 'Department', key: 'department', width: 18 },
      { header: 'Total Late', key: 'count', width: 12 },
      { header: `Exceeds Threshold (>${threshold})`, key: 'exceeds', width: 24 },
    ];
    Object.entries(counts)
      .map(([empId, count]) => ({ emp: filteredEmployees.find((e) => e.id === empId), count }))
      .filter((r) => r.emp)
      .sort((a, b) => b.count - a.count)
      .forEach(({ emp, count }) => {
        wsSummary.addRow({
          code: empCode(emp), name: cap(fullName(emp)), department: cap(emp.department),
          count, exceeds: count > threshold ? 'Yes' : 'No',
        });
      });
    applySheetChrome(wsSummary, wsSummary.columns.length);
  }

  // Raniwala only (see REPORT_CONFIGS). Laid out like Raniwala's own
  // attendance sheet: EMP CODE, EMPLOYEE NAME, DEPARTMENT, NO. OF DAYS ABSENT,
  // then one column per date. A / L cells carry a note with the leave behind
  // them (approved, or applied and still pending).
  function addAbsenteesSheet(wb, selectedKeys) {
    const ws = wb.addWorksheet('Absentees');
    const lead = columnsFor('absentees').filter((c) => selectedKeys.has(c.key));
    ws.columns = [
      ...lead,
      ...absenteeGrid.dates.map((date) => ({ header: gridDateHeader(date), key: date, width: 10 })),
    ];
    absenteeGrid.rows.forEach(({ emp, absentDays, cells }) => {
      const row = ws.addRow({
        code: empCode(emp), name: cap(fullName(emp)), department: cap(emp.department), absentDays,
        ...Object.fromEntries(absenteeGrid.dates.map((date) => [date, cells[date]?.code || ''])),
      });
      absenteeGrid.dates.forEach((date) => {
        const c = cells[date];
        const cell = row.getCell(date);
        cell.alignment = { horizontal: 'center' };
        if (!c) return;
        if (c.code === 'A') { cell.fill = FLAG_FILL; cell.font = FLAG_FONT; }
        else if (c.code === 'UL') { cell.fill = FLAG_FILL; cell.font = FLAG_FONT; }
        else if (LEAVE_CODES.has(c.code)) cell.fill = LEAVE_FILL;
        else if (c.code === 'WO' || c.code === 'HOL') cell.fill = OFF_FILL;
        if (c.absent && c.leave) {
          const lv = c.leave;
          const what = c.status === 'Leave' ? 'Leave' : 'Leave applied (pending)';
          const type = leaveTypeOn(lv, date);
          cell.note = `${what}: ${type ? `${type} ` : ''}${lv.start_date} to ${lv.end_date}`;
        }
      });
      if (selectedKeys.has('absentDays')) row.getCell('absentDays').alignment = { horizontal: 'center' };
    });
    applySheetChrome(ws, ws.columns.length);
    ws.views = [{ state: 'frozen', xSplit: lead.length, ySplit: 1 }];

    // Day-by-day list behind the grid: why each absent day had no punch —
    // Took Leave (approved), Leave Applied (Pending) or plain Absent — with
    // that leave request's own type and dates.
    const wsList = wb.addWorksheet('Absentee Details');
    wsList.columns = [
      { header: 'EMP CODE', key: 'code', width: 10 },
      { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
      { header: 'DESIGNATION', key: 'designation', width: 18 },
      { header: 'DIVISION', key: 'division', width: 16 },
      { header: 'DEPARTMENT', key: 'department', width: 16 },
      { header: 'MANAGER', key: 'manager', width: 20 },
      { header: 'LOCATION', key: 'location', width: 14 },
      { header: 'DATE', key: 'date', width: 12 },
      { header: 'DAY', key: 'day', width: 6 },
      { header: 'STATUS', key: 'status', width: 24 },
      { header: 'LEAVE TYPE', key: 'leaveType', width: 18 },
      { header: 'LEAVE FROM', key: 'leaveFrom', width: 12 },
      { header: 'LEAVE TO', key: 'leaveTo', width: 12 },
    ];
    absenteeRows.forEach(({ emp, date, status, leave, leaveLabel }) => {
      wsList.addRow({
        code: empCode(emp), name: cap(fullName(emp)), designation: cap(emp.designation),
        division: cap(emp.division), department: cap(emp.department),
        manager: cap(managerById[emp.manager_id]), location: cap(emp.outlet_location),
        date, day: dayName(date),
        status: status === 'Leave' ? (leaveLabel === 'Unpaid Leave' ? 'Took Unpaid Leave (not paid)' : leaveLabel ? `Took ${leaveLabel} (paid)` : 'Took Leave')
          : leave ? 'Leave Applied (Pending)' : 'Absent',
        leaveType: leave ? leaveTypeOn(leave, date) : '',
        leaveFrom: leave?.start_date || '',
        leaveTo: leave?.end_date || '',
      });
    });
    applySheetChrome(wsList, wsList.columns.length);
  }

  const dayName = (date) => new Date(date + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'short' });
  const weeklyOffOf = (emp) => weeklyOffLabel(tenant, (outlets || []).find((o) => o.id === emp.outlet_id), emp);

  function addOvertimeSheet(wb, selectedKeys) {
    const ws = wb.addWorksheet('Overtime Days');
    ws.columns = columnsFor('overtime').filter((c) => selectedKeys.has(c.key));
    overtimeRows.forEach(({ emp, date, rec, extra, ot, dayType }) => {
      const clockIn = getFirstIn(rec.punches);
      const clockOut = getLastOut(rec.punches);
      ws.addRow({
        code: empCode(emp), name: cap(fullName(emp)), designation: cap(emp.designation),
        department: cap(emp.department), location: cap(emp.outlet_location), weeklyOff: weeklyOffOf(emp),
        date, day: dayName(date), dayType,
        clockIn: clockIn ? fmtTime12(clockIn) : '', clockOut: clockOut ? fmtTime12(clockOut) : '',
        hoursWorked: fmtDuration(Number(rec.total_hours) || 0), extra: fmtDuration(extra), ot,
      });
    });
    applySheetChrome(ws, ws.columns.length);

    // How many times each person did overtime in the range, and the total.
    const byEmp = new Map();
    overtimeRows.forEach((r) => {
      const t = byEmp.get(r.emp.id) || { emp: r.emp, days: 0, ot: 0, extra: 0 };
      t.days += 1; t.ot += r.ot; t.extra += r.extra;
      byEmp.set(r.emp.id, t);
    });
    const wsSum = wb.addWorksheet('Overtime Summary');
    wsSum.columns = [
      { header: 'EMP CODE', key: 'code', width: 10 },
      { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
      { header: 'DEPARTMENT', key: 'department', width: 16 },
      { header: 'LOCATION', key: 'location', width: 14 },
      { header: 'TIMES (OT DAYS)', key: 'days', width: 16 },
      { header: 'TOTAL OT HOURS', key: 'ot', width: 16 },
      { header: 'TOTAL EXTRA TIME', key: 'extra', width: 18 },
    ];
    [...byEmp.values()].sort((a, b) => b.ot - a.ot || b.days - a.days).forEach((t) => {
      wsSum.addRow({
        code: empCode(t.emp), name: cap(fullName(t.emp)), department: cap(t.emp.department), location: cap(t.emp.outlet_location),
        days: t.days, ot: t.ot, extra: fmtDuration(t.extra),
      });
    });
    applySheetChrome(wsSum, wsSum.columns.length);
  }

  function addCompOffSheet(wb, selectedKeys) {
    const ws = wb.addWorksheet('Comp Off Earned');
    ws.columns = columnsFor('comp_off').filter((c) => selectedKeys.has(c.key));
    compOffRows.forEach(({ emp, date, rec, credit, offDay, shift, extra, dayType }) => {
      const clockIn = getFirstIn(rec.punches);
      const clockOut = getLastOut(rec.punches);
      ws.addRow({
        code: empCode(emp), name: cap(fullName(emp)), designation: cap(emp.designation),
        department: cap(emp.department), location: cap(emp.outlet_location), weeklyOff: weeklyOffOf(emp),
        date, day: dayName(date), dayType,
        reason: !offDay ? 'Extra hours past the shift'
          : dayType === 'Weekly off' ? 'Weekly off worked'
            : dayType === 'Holiday' ? 'Holiday worked' : 'Weekly off / holiday worked',
        clockIn: clockIn ? fmtTime12(clockIn) : '', clockOut: clockOut ? fmtTime12(clockOut) : '',
        hoursWorked: fmtDuration(Number(rec.total_hours) || 0),
        shift: offDay ? '' : fmtDuration(shift), extra: offDay ? '' : fmtDuration(extra),
        credit,
      });
    });
    applySheetChrome(ws, ws.columns.length);

    // Date-wise: how many employees earned comp off that day, and how much.
    const byDate = new Map();
    compOffRows.forEach((r) => {
      const t = byDate.get(r.date) || { date: r.date, people: 0, days: 0, who: [] };
      const code = empCode(r.emp);
      t.people += 1; t.days += r.credit; t.who.push(`${code ? `${code} ` : ''}${cap(fullName(r.emp))} (${r.credit})`);
      byDate.set(r.date, t);
    });
    const wsDate = wb.addWorksheet('Comp Off By Date');
    wsDate.columns = [
      { header: 'DATE', key: 'date', width: 12 },
      { header: 'DAY', key: 'day', width: 6 },
      { header: 'EMPLOYEES', key: 'people', width: 12 },
      { header: 'TOTAL EARNED (DAYS)', key: 'days', width: 20 },
      { header: 'WHO (EMP CODE NAME (DAYS EARNED))', key: 'who', width: 80 },
    ];
    [...byDate.values()].forEach((t) => wsDate.addRow({ date: t.date, day: dayName(t.date), people: t.people, days: t.days, who: t.who.join(', ') }));
    applySheetChrome(wsDate, wsDate.columns.length);

    const byEmp = new Map();
    compOffRows.forEach((r) => {
      const t = byEmp.get(r.emp.id) || { emp: r.emp, times: 0, days: 0 };
      t.times += 1; t.days += r.credit;
      byEmp.set(r.emp.id, t);
    });
    const wsEmp = wb.addWorksheet('Comp Off By Employee');
    wsEmp.columns = [
      { header: 'EMP CODE', key: 'code', width: 10 },
      { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
      { header: 'DEPARTMENT', key: 'department', width: 16 },
      { header: 'TIMES EARNED', key: 'times', width: 14 },
      { header: 'EARNED IN RANGE (DAYS)', key: 'days', width: 22 },
      { header: 'BALANCE NOW (DAYS)', key: 'balance', width: 20 },
    ];
    [...byEmp.values()].sort((a, b) => b.days - a.days).forEach((t) => {
      wsEmp.addRow({
        code: empCode(t.emp), name: cap(fullName(t.emp)), department: cap(t.emp.department),
        times: t.times, days: t.days, balance: Number(t.emp.comp_off_balance || 0),
      });
    });
    applySheetChrome(wsEmp, wsEmp.columns.length);

    // Last sheet: everyone's comp off balance today (earned in range or not,
    // HR adjustments included), zero balances left out, with a grand total.
    const wsBal = wb.addWorksheet('Comp Off Balance');
    wsBal.columns = [
      { header: 'EMP CODE', key: 'code', width: 10 },
      { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
      { header: 'DEPARTMENT', key: 'department', width: 16 },
      { header: 'LOCATION', key: 'location', width: 14 },
      { header: 'COMP OFF BALANCE (DAYS)', key: 'balance', width: 24 },
    ];
    compOffBalanceRows.forEach((emp) => {
      wsBal.addRow({
        code: empCode(emp), name: cap(fullName(emp)), department: cap(emp.department),
        location: cap(emp.outlet_location), balance: Number(emp.comp_off_balance),
      });
    });
    applySheetChrome(wsBal, wsBal.columns.length);
    const totalRow = wsBal.addRow({
      name: 'TOTAL', balance: compOffBalanceRows.reduce((s, e) => s + Number(e.comp_off_balance), 0),
    });
    totalRow.font = { bold: true };
  }

  // Increment History: the salary history + roster (leavers too), read at
  // download time, narrowed to the outlet ticks and Division / Department.
  async function loadIncrementData() {
    const { data, error } = await fetchIncrementData(tenant.id);
    if (error) throw error;
    return data;
  }

  function addIncrementHistorySheet(wb, selectedKeys, data) {
    if (!data) return;
    const people = data.people.filter((p) => inScope(p) && matchesDeptDivision(p) && !(raniwala && isRaniwalaHrLogin(p)));
    const report = buildIncrementReport({ people, revisions: data.revisions, monthKey: incMonth });
    const outletName = Object.fromEntries((outlets || []).map((o) => [o.id, o.name]));
    addIncrementReportSheets(wb, report, { monthKey: incMonth, selectedKeys, outletName });
  }

  const SHEET_BUILDERS = {
    employee_details: addEmployeeDetailsSheet,
    attendance_log:   addAttendanceLogSheet,
    attendance_register: addAttendanceRegisterSheet,
    monthly_payroll:  addMonthlyPayrollSheet,
    leave_summary:    addLeaveSummarySheet,
    late_comers:      addLateComersSheet,
    absentees:        addAbsenteesSheet,
    overtime:         addOvertimeSheet,
    comp_off:         addCompOffSheet,
    new_joiners:      addNewJoinersSheet,
    leavers:          addLeaversSheet,
    increment_history: addIncrementHistorySheet,
    retention:        addRetentionSheet,
  };
  // Builders that need fetchEmployeeMasterExtras().
  const needsExtras = (reportId) => reportId === 'employee_details' || reportId === 'new_joiners';
  // Leave Summary reads the live leave ledger + comp off edits at download time.
  const extrasFor = (reportId) => (
    needsExtras(reportId) ? loadEmployeeExtras(reportId === 'new_joiners')
      : reportId === 'leave_summary' ? loadLeaveSummaryData()
        : reportId === 'increment_history' ? loadIncrementData()
          : reportId === 'retention' ? loadRetentionTaken()
            : reportId === 'attendance_register' ? loadRegisterExtras()
              : reportId === 'leavers' ? loadLeaverSalaries() : undefined
  );
  // Raniwala Leavers: the listed leavers' salary rows (CTC column). Skipped
  // when the column is not shown (HR Support, other tenants) or not ticked.
  async function loadLeaverSalaries() {
    if (!raniwala || hrSupport || !getSelectedKeys('leavers').has('salaryCtc') || !leaverRows.length) return {};
    // Over 200 ids the whole tenant is read instead (a long id list overflows the URL), as withSalaries does.
    const { data, error } = await fetchSalaryMap(tenant.id, leaverRows.length > 200 ? null : leaverRows.map((r) => r.emp.id));
    if (error) throw error;
    return data;
  }
  async function loadRetentionTaken() {
    const { data, error } = await fetchRetentionTaken(tenant.id);
    if (error) throw error;
    return data;
  }

  // Attendance Log/Register, Late Comers, Absentees, Overtime and Comp Off all read the same shared
  // attFrom/attTo range fetch instead of the `year` selector everything else uses.
  const usesDateRange = (reportId) => ['attendance_log', 'attendance_register', 'late_comers', 'absentees', 'overtime', 'comp_off'].includes(reportId);

  function getRowCount(reportId) {
    if (reportId === 'attendance_log') {
      return dayRowsByEmployee.reduce((s, e) => s + e.rows.length, 0);
    }
    if (reportId === 'attendance_register') return register.rows.length;
    if (reportId === 'late_comers') {
      return lateInstancesInRange().length;
    }
    if (reportId === 'absentees') {
      return absenteeGrid.rows.length;
    }
    if (reportId === 'overtime') return overtimeRows.length;
    if (reportId === 'comp_off') return compOffRows.length || compOffBalanceRows.length;
    if (reportId === 'new_joiners') return newJoiners.factory.length + newJoiners.office.length;
    if (reportId === 'retention') return retentionRows.length;
    if (reportId === 'leavers') return leaverRows.length;
    // The history is read at download; the roster stands in so the card can download.
    if (reportId === 'increment_history') return filteredEmployees.length;
    if (reportId === 'employee_details') return filteredSummary.length + detailLeavers.length;
    if (!filteredSummary.length) return 0;
    if (reportId === 'monthly_payroll')  return filteredSummary.reduce((s, r) => s + Object.keys(r.payMap).length, 0);
    if (reportId === 'leave_summary')    return filteredSummary.length;
    return 0;
  }

  async function downloadWorkbook(wb, filename) {
    const buffer = await wb.xlsx.writeBuffer();
    const blob = new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  // Filenames carry the active Outlet/Department/Division filters so a batch
  // of per-outlet or per-department downloads doesn't collide or get mixed up.
  const filterSuffix = (reportId) => {
    const parts = [];
    if (scopeLabel && reportId !== 'new_joiners') parts.push(scopeLabel.replace(/ \+ /g, '+'));
    if (deptFilter) parts.push(deptFilter);
    if (divisionFilter) parts.push(divisionFilter);
    return parts.length ? `_${parts.join('_').replace(/\s+/g, '_')}` : '';
  };

  // With `withJoinerBalances`, each new joiner also gets earned_leave_balance:
  // the Earned Leave ledger summed today — the same number as Leave Balances
  // and the app. Read only for the joiners listed, not the whole tenant. Also
  // shift_label: the default shift as the employee form shows it.
  // Raniwala: also `_leavers`, the Employee Details leavers' full rows (with
  // salary), their extras read alongside the roster's.
  async function loadEmployeeExtras(withJoinerBalances = false) {
    const joinerIds = withJoinerBalances ? [...newJoiners.factory, ...newJoiners.office].map((e) => e.id) : [];
    const leaverIds = detailLeavers.map((r) => r.emp.id);
    const [{ data, error }, balRes, shiftRes, leaverRes] = await Promise.all([
      fetchEmployeeMasterExtras(tenant.id, leaverIds),
      joinerIds.length ? fetchTenantLeaveBalances(tenant.id, joinerIds) : { data: [] },
      joinerIds.length ? listShifts(tenant.id) : { data: [] },
      leaverIds.length
        ? listEmployeesByIds(tenant.id, leaverIds).then((res) => (hrSupport ? res : withSalaries(tenant, res)))
        : { data: [] },
    ]);
    if (error) throw error;
    if (balRes.error) throw balRes.error;
    if (shiftRes.error) throw shiftRes.error;
    if (leaverRes.error) throw leaverRes.error;
    const leaverById = Object.fromEntries((leaverRes.data || []).map((e) => [e.id, e]));
    data._leavers = leaverIds.map((id) => leaverById[id]).filter(Boolean);
    const shiftById = Object.fromEntries((shiftRes.data || []).map((s) => [s.id, `${s.name} (${s.start_time}-${s.end_time})`]));
    joinerIds.forEach((id) => {
      if (data[id]?.shift_id) data[id].shift_label = shiftById[data[id].shift_id] || '';
    });
    (balRes.data || [])
      .filter((b) => /earned/i.test(b.leave_type?.name || ''))
      .forEach((b) => {
        if (!data[b.profile_id]) return;
        data[b.profile_id].earned_leave_balance = (data[b.profile_id].earned_leave_balance || 0) + Number(b.balance || 0);
      });
    return data;
  }

  const handleDownload = async (reportId) => {
    if (getRowCount(reportId) === 0) return showToast('No data to export', 'warning');
    setExporting(reportId);
    try {
      const { default: ExcelJS } = await import('exceljs');
      const config = REPORT_CONFIGS.find(r => r.id === reportId);
      const wb = new ExcelJS.Workbook();
      SHEET_BUILDERS[reportId](wb, getSelectedKeys(reportId), await extrasFor(reportId));
      const suffix = usesDateRange(reportId) ? `${attFrom}_to_${attTo}`
        : reportId === 'new_joiners' ? (joinFrom === joinTo ? joinFrom : `${joinFrom}_to_${joinTo}`)
          : reportId === 'leavers' ? `${leaverFrom === leaverTo ? leaverFrom : `${leaverFrom}_to_${leaverTo}`}${leaverStatus === 'all' ? '' : `_${leaverStatus.replace(/\s+/g, '_')}`}`
          : reportId === 'increment_history' ? `till_${dateStr(new Date())}_anniversary_${incMonth}`
          : dateStr(new Date());
      await downloadWorkbook(wb, `${config.filename}${filterSuffix(reportId)}_${suffix}.xlsx`);
      showToast(`${config.label} downloaded`, 'success');
    } catch (err) {
      showToast('Export failed: ' + err.message, 'error');
    } finally {
      setExporting(null);
    }
  };

  const handleExportAll = async () => {
    if (!filteredSummary.length) return showToast('No data to export', 'warning');
    setExporting('all');
    try {
      const { default: ExcelJS } = await import('exceljs');
      const wb = new ExcelJS.Workbook();
      const [extras, leaveData, incData, retentionTaken, registerExtras, leaverSalaries] = await Promise.all([
        loadEmployeeExtras(visibleConfigs.some((c) => c.id === 'new_joiners')),
        visibleConfigs.some((c) => c.id === 'leave_summary') ? loadLeaveSummaryData() : undefined,
        visibleConfigs.some((c) => c.id === 'increment_history') ? loadIncrementData() : undefined,
        visibleConfigs.some((c) => c.id === 'retention') ? loadRetentionTaken() : undefined,
        visibleConfigs.some((c) => c.id === 'attendance_register') ? loadRegisterExtras() : undefined,
        visibleConfigs.some((c) => c.id === 'leavers') ? loadLeaverSalaries() : undefined,
      ]);
      visibleConfigs.forEach(config => SHEET_BUILDERS[config.id](
        wb, getSelectedKeys(config.id),
        needsExtras(config.id) ? extras : config.id === 'leave_summary' ? leaveData
          : config.id === 'increment_history' ? incData
            : config.id === 'retention' ? retentionTaken
              : config.id === 'attendance_register' ? registerExtras
                : config.id === 'leavers' ? leaverSalaries : undefined,
      ));
      await downloadWorkbook(wb, `master_report${filterSuffix()}_${dateStr(new Date())}.xlsx`);
      showToast('Master report exported successfully', 'success');
    } catch (err) {
      showToast('Export failed: ' + err.message, 'error');
    } finally {
      setExporting(null);
    }
  };

  return (
    <>
      <Header
        title="Master Report"
        breadcrumb="Dashboard / Master Report"
        actions={
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <select
              className="form-select"
              value={year}
              onChange={(e) => setYear(Number(e.target.value))}
              disabled={loading || exporting !== null}
              title="Report year — payroll and leave data is scoped to this year (Attendance Log uses its own date range below)"
            >
              {yearOptions.map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
            <button
              className="btn btn-primary"
              onClick={handleExportAll}
              disabled={exporting !== null || loading}
            >
              {exporting === 'all'
                ? <><div className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} /> Generating…</>
                : <><i className="fas fa-file-excel" /> Export All Sheets</>}
            </button>
            <button
              className="btn btn-outline"
              onClick={() => setShowImport(true)}
              disabled={exporting !== null || loading}
              title="Import a corrected Master Report sheet — fills employee details, salary, retention … by EMP CODE"
            >
              <i className="fas fa-file-import" /> Import Sheet
            </button>
          </div>
        }
      />

      <div className="page-content">
        {loading ? (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-muted)' }}>
            <div className="spinner" style={{ margin: '0 auto 16px' }} />Loading employee data…
          </div>
        ) : (
          <>
            {/* Outlet -> Division -> Department -> Date, applied to every report below.
                Outlet persists across the whole app (OutletViewContext, localStorage-backed),
                so it's already set once and carried between this page, Late Comers Report, etc. */}
            <div className="filter-bar" style={{ marginBottom: 20, flexWrap: 'wrap' }}>
              {raniwala && pickedOutlets && (
                <OutletChecklist
                  options={outletOptions}
                  picked={pickedOutlets}
                  onChange={setPickedOutlets}
                  label={allOutletsPicked ? 'All Outlets (Combined)' : scopeLabel}
                  disabled={exporting !== null}
                />
              )}
              {!raniwala && outlets.length > 0 && (
                <select
                  className="form-select"
                  value={selectedOutletId || ''}
                  onChange={(e) => selectOutlet(e.target.value || null)}
                  disabled={exporting !== null}
                  title="Location (Outlet)"
                >
                  <option value="">All Outlets (Combined)</option>
                  {outlets.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
                </select>
              )}
              {raniwala && divisions.length > 0 && (
                <select
                  className="form-select"
                  value={divisionFilter}
                  onChange={(e) => setDivisionFilter(e.target.value)}
                  disabled={exporting !== null}
                >
                  <option value="">All Divisions</option>
                  {divisions.map((d) => <option key={d}>{d}</option>)}
                </select>
              )}
              <select
                className="form-select"
                value={deptFilter}
                onChange={(e) => setDeptFilter(e.target.value)}
                disabled={exporting !== null}
              >
                <option value="">All Departments</option>
                {departments.map((d) => <option key={d}>{d}</option>)}
              </select>
              <input
                type="date"
                className="form-input"
                style={{ maxWidth: 150 }}
                value={attFrom}
                max={attTo}
                disabled={exporting !== null}
                onChange={(e) => setAttFrom(e.target.value)}
                title="Attendance Log: from date"
              />
              <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>to</span>
              <input
                type="date"
                className="form-input"
                style={{ maxWidth: 150 }}
                value={attTo}
                min={attFrom}
                max={dateStr(new Date())}
                disabled={exporting !== null}
                onChange={(e) => setAttTo(e.target.value)}
                title="Attendance Log: to date"
              />
            </div>

            {/* Stats row */}
            <div className="stats-row" style={{ marginBottom: 20 }}>
              <div className="stat-card">
                <div className="stat-icon" style={{ background: 'var(--primary-light)', color: 'var(--primary)' }}>
                  <i className="fas fa-users" />
                </div>
                <div>
                  <div className="stat-value">{filteredEmployees.length}</div>
                  <div className="stat-label">Active Employees</div>
                </div>
              </div>
              {!hrSupport && (<>
              <div className="stat-card">
                <div className="stat-icon" style={{ background: 'var(--success-light)', color: 'var(--success)' }}>
                  <i className="fas fa-shield-alt" />
                </div>
                <div>
                  <div className="stat-value">{filteredEmployees.filter(hasCompliance).length}</div>
                  <div className="stat-label">With Compliance</div>
                </div>
              </div>
              <div className="stat-card">
                <div className="stat-icon" style={{ background: 'var(--warning-light)', color: 'var(--warning)' }}>
                  <i className="fas fa-times-circle" />
                </div>
                <div>
                  <div className="stat-value">{filteredEmployees.filter((e) => !hasCompliance(e)).length}</div>
                  <div className="stat-label">Non-Compliance</div>
                </div>
              </div>
              </>)}
              <div className="stat-card" style={{ alignItems: 'flex-start' }}>
                <div className="stat-icon" style={{ background: 'var(--danger-light)', color: 'var(--danger)' }}>
                  <i className="fas fa-arrow-right-from-bracket" />
                </div>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div className="stat-value">
                    {turnover.length ? `${turnover[turnover.length - 1].rate}%` : '—'}
                  </div>
                  <div className="stat-label">Employee Turnover (this month)</div>
                  {turnover.length > 0 && (() => {
                    const max = Math.max(1, ...turnover.map((t) => t.leavers));
                    return (
                      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 6, height: 44, marginTop: 8 }}>
                        {turnover.map((t) => (
                          <div key={t.label} title={`${t.label}: ${t.leavers} left, ${t.joiners} joined · ${t.rate}% turnover`}
                            style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 2 }}>
                            <div style={{
                              width: '100%', maxWidth: 16, borderRadius: 3,
                              height: Math.max(3, Math.round((t.leavers / max) * 30)),
                              background: t.leavers ? 'var(--danger)' : 'var(--border)',
                            }} />
                            <span style={{ fontSize: 9, color: 'var(--text-muted)' }}>{t.label}</span>
                          </div>
                        ))}
                      </div>
                    );
                  })()}
                </div>
              </div>
            </div>

            {/* Individual Report Download Cards */}
            <div className="card" style={{ marginBottom: 20 }}>
              <div className="card-header">
                <h3>Download Reports</h3>
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                  Download each report individually, or use <strong>Export All Sheets</strong> above for a combined workbook
                </span>
              </div>
              <div style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))',
                gap: 16,
                padding: '4px 20px 20px',
              }}>
                {visibleConfigs.map(config => {
                  const count      = getRowCount(config.id);
                  const isExporting = exporting === config.id;
                  const busy        = exporting !== null;
                  const isAttendance = usesDateRange(config.id);
                  return (
                    <div
                      key={config.id}
                      style={{
                        border: '1px solid var(--border)',
                        borderRadius: 10,
                        padding: '16px 18px',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 10,
                        background: 'var(--card-bg)',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                        <div style={{
                          width: 44, height: 44, borderRadius: 10, flexShrink: 0,
                          background: config.iconBg, color: config.iconFg,
                          display: 'flex', alignItems: 'center', justifyContent: 'center',
                          fontSize: 18,
                        }}>
                          <i className={`fas ${config.icon}`} />
                        </div>
                        <div>
                          <div style={{ fontWeight: 600, fontSize: 14, color: 'var(--text)' }}>
                            {config.label}
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                            {(attRangeLoading && isAttendance) || (leaversLoading && config.id === 'leavers')
                              ? 'Loading…'
                              : config.id === 'increment_history'
                                ? <>{incAnniversaries.length} work anniversar{incAnniversaries.length === 1 ? 'y' : 'ies'} in {monthLabel(Number(incMonth.slice(5, 7)) - 1, Number(incMonth.slice(0, 4)))}</>
                              : count > 0
                                ? <>{count.toLocaleString()} row{count !== 1 ? 's' : ''}</>
                                : <span style={{ color: 'var(--warning)' }}>No data</span>}
                          </div>
                        </div>
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.55, flexGrow: 1 }}>
                        {(hrSupport && config.hrSupportDesc) || (raniwala && config.raniwalaDesc) || config.desc}
                      </div>
                      {isAttendance && (
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          <input
                            type="date"
                            className="form-input"
                            style={{ fontSize: 12, padding: '4px 6px' }}
                            value={attFrom}
                            max={attTo}
                            disabled={busy}
                            onChange={(e) => setAttFrom(e.target.value)}
                            title="From date"
                          />
                          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>to</span>
                          <input
                            type="date"
                            className="form-input"
                            style={{ fontSize: 12, padding: '4px 6px' }}
                            value={attTo}
                            min={attFrom}
                            max={dateStr(new Date())}
                            disabled={busy}
                            onChange={(e) => setAttTo(e.target.value)}
                            title="To date"
                          />
                        </div>
                      )}
                      {raniwala && config.id === 'employee_details' && (
                        <>
                          <label style={{ display: 'flex', gap: 6, alignItems: 'center', fontSize: 12, cursor: 'pointer' }}>
                            <input
                              type="checkbox"
                              checked={edAllInactive}
                              disabled={busy}
                              onChange={(e) => setEdAllInactive(e.target.checked)}
                            />
                            All inactive employees (any exit date)
                          </label>
                          {!edAllInactive && <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Leavers from</span>
                            <input
                              type="month"
                              className="form-input"
                              style={{ fontSize: 12, padding: '4px 6px' }}
                              value={edLeaverFrom}
                              max={edLeaverTo}
                              disabled={busy}
                              onChange={(e) => e.target.value && setEdLeaverFrom(e.target.value)}
                              title="Leavers who left from this month"
                            />
                            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>to</span>
                            <input
                              type="month"
                              className="form-input"
                              style={{ fontSize: 12, padding: '4px 6px' }}
                              value={edLeaverTo}
                              min={edLeaverFrom}
                              disabled={busy}
                              onChange={(e) => e.target.value && setEdLeaverTo(e.target.value)}
                              title="Leavers who left up to this month"
                            />
                          </div>}
                          <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                            {leaversLoading ? 'Loading leavers…' : <>
                              {filteredSummary.length} active
                              {' · '}<span style={{ color: 'var(--danger)' }}>{detailLeavers.length} inactive</span>
                              {' · '}<span style={{ color: 'var(--warning)' }}>{servingNoticeCount} serving notice</span>
                            </>}
                          </div>
                        </>
                      )}
                      {config.id === 'retention' && (
                        <div style={{ fontSize: 12, color: retentionNotFilled ? 'var(--warning)' : 'var(--text-muted)' }}>
                          {retentionRows.filter((r) => r.onProbation).length} on probation
                          {' · '}{retentionRows.filter((r) => r.status === 'taken').length} with retention
                          {retentionNotFilled ? <> · <strong>{retentionNotFilled} not filled</strong> — set in Run Payroll › Retention or the employee form</> : null}
                        </div>
                      )}
                      {config.id === 'new_joiners' && (
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          <input
                            type="month"
                            className="form-input"
                            style={{ fontSize: 12, padding: '4px 6px' }}
                            value={joinFrom}
                            max={joinTo}
                            disabled={busy}
                            onChange={(e) => e.target.value && setJoinFrom(e.target.value)}
                            title="Joined from month"
                          />
                          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>to</span>
                          <input
                            type="month"
                            className="form-input"
                            style={{ fontSize: 12, padding: '4px 6px' }}
                            value={joinTo}
                            min={joinFrom}
                            max={thisMonth}
                            disabled={busy}
                            onChange={(e) => e.target.value && setJoinTo(e.target.value)}
                            title="Joined to month"
                          />
                        </div>
                      )}
                      {config.id === 'leavers' && (
                        <>
                          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                            <input
                              type="month"
                              className="form-input"
                              style={{ fontSize: 12, padding: '4px 6px' }}
                              value={leaverFrom}
                              max={leaverTo}
                              disabled={busy}
                              onChange={(e) => e.target.value && setLeaverFrom(e.target.value)}
                              title="Exit from month"
                            />
                            <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>to</span>
                            <input
                              type="month"
                              className="form-input"
                              style={{ fontSize: 12, padding: '4px 6px' }}
                              value={leaverTo}
                              min={leaverFrom}
                              disabled={busy}
                              onChange={(e) => e.target.value && setLeaverTo(e.target.value)}
                              title="Exit to month (a later month shows who is serving notice)"
                            />
                          </div>
                          <select
                            className="form-select"
                            style={{ fontSize: 12, padding: '4px 6px' }}
                            value={leaverStatus}
                            disabled={busy}
                            onChange={(e) => setLeaverStatus(e.target.value)}
                            title="Leaver status"
                          >
                            {LEAVER_STATUS_FILTERS.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                          </select>
                          {!leaversLoading && (() => {
                            const n = (k) => leaverRows.filter((r) => leaverStatusKey(r) === k).length;
                            return (
                              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                                {n('Completed')} left · {n('In Progress')} serving notice · {n('manual')} inactive (no offboarding) · {n('Cancelled')} cancelled
                                {leaversNoDate > 0 && <> · <span title="Set Inactive by hand with no offboarding and no attendance — no exit date to file them under a month">{leaversNoDate} with no exit date not listed</span></>}
                              </div>
                            );
                          })()}
                        </>
                      )}
                      {config.id === 'increment_history' && (
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Anniversaries in</span>
                          <input
                            type="month"
                            className="form-input"
                            style={{ fontSize: 12, padding: '4px 6px' }}
                            value={incMonth}
                            disabled={busy}
                            onChange={(e) => e.target.value && setIncMonth(e.target.value)}
                            title="Month whose work anniversaries (increment due) are listed"
                          />
                        </div>
                      )}
                      <ColumnPicker
                        columns={columnsFor(config.id).map((c) => ({ key: c.key, label: c.header }))}
                        selected={getSelectedKeys(config.id)}
                        locked={lockedKeys(config.id)}
                        onChange={(next) => setSelectedKeys(config.id, next)}
                        disabled={busy}
                      />
                      <button
                        className="btn btn-outline btn-block btn-sm"
                        style={{ marginTop: 2 }}
                        onClick={() => handleDownload(config.id)}
                        disabled={busy || count === 0 || (isAttendance && attRangeLoading)}
                      >
                        {isExporting
                          ? <><div className="spinner" style={{ width: 11, height: 11, borderWidth: 2 }} /> Downloading…</>
                          : <><i className="fas fa-download" /> Download .xlsx</>}
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>

          </>
        )}
      </div>
      <MasterReportImport
        show={showImport}
        onClose={() => setShowImport(false)}
        tenant={tenant}
        employees={allEmployees}
        payroll={!hrSupport}
        onDone={() => { fetchData(); setSettingsVersion((v) => v + 1); }}
      />
    </>
  );
}
