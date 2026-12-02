// Master Report › Increment History (salary-private tenants, Raniwala).
// Three sheets, all read from employee_salary_history with the same rules
// payroll uses (lib/salaryIncrements, lib/salaryAsOf):
//   1. Increment History — every increment till date: date, old → new, amount.
//   2. Anniversary <Month> — who completes a year of service in the picked
//      month (increment due), their salary, last increment and whether this
//      month's increment is already entered.
//   3. Salary Month-wise — each employee's monthly gross month by month, the
//      month a change took effect filled green (up) or red (down).

import { salarySteps, salaryByMonth, workAnniversaries, monthsBetween, paidGross } from './salaryIncrements.js';
import { salaryAsOf } from './salaryAsOf.js';

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ymLabel = (key) => `${MONTH[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
const ddmmyyyy = (d) => (d ? d.slice(0, 10).split('-').reverse().join('/') : '');
const name = (p) => [p?.first_name, p?.middle_name, p?.last_name].filter(Boolean).join(' ');
const code = (p) => String(p?.employee_id || p?.essl_employee_code || '').toUpperCase();
const n = (v) => (v == null || v === '' || !Number(v) ? '' : Number(v));
const pct = (v) => (v == null ? '' : Math.round(v * 100) / 100);
const monthEnd = (key) => {
  const [y, m] = key.split('-').map(Number);
  return `${key}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
};
const istDay = (ts) => (ts ? new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }) : '');

const FILL = (argb) => ({ type: 'pattern', pattern: 'solid', fgColor: { argb } });
const UP = FILL('FFE2EFDA');
const DOWN = FILL('FFFFC7CE');
const DUE = FILL('FFFFF2CC');
const HEAD = FILL('FF1F6E4A');

function chrome(ws, colCount) {
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = HEAD;
  head.alignment = { vertical: 'middle', wrapText: true };
  head.height = 30;
  ws.views = [{ state: 'frozen', ySplit: 1, xSplit: 2 }];
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: colCount } };
}

/** The Increment History sheet's columns (the Master Report column picker). */
export const INCREMENT_HISTORY_COLUMNS = [
  { header: 'EMP CODE', key: 'code', width: 10 },
  { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
  { header: 'OUTLET', key: 'outlet', width: 14 },
  { header: 'DEPARTMENT', key: 'department', width: 16 },
  { header: 'DESIGNATION', key: 'designation', width: 18 },
  { header: 'STATUS', key: 'status', width: 10 },
  { header: 'JOIN DATE', key: 'joinDate', width: 11 },
  { header: 'INCREMENT DATE (EFFECTIVE FROM)', key: 'date', width: 16 },
  { header: 'SALARY MONTH', key: 'month', width: 11 },
  { header: 'OLD GROSS (₹)', key: 'oldGross', width: 13 },
  { header: 'NEW GROSS (₹)', key: 'newGross', width: 13 },
  { header: 'INCREMENT AMOUNT (₹)', key: 'amount', width: 14 },
  { header: 'INCREMENT %', key: 'percent', width: 11 },
  { header: 'OLD CTC (₹)', key: 'oldCtc', width: 12 },
  { header: 'NEW CTC (₹)', key: 'newCtc', width: 12 },
  { header: 'CTC INCREASE (₹)', key: 'ctcAmount', width: 13 },
  { header: 'OLD ACTUAL GROSS (₹)', key: 'oldActual', width: 14 },
  { header: 'NEW ACTUAL GROSS (₹)', key: 'newActual', width: 14 },
  { header: 'INCREMENT NO.', key: 'number', width: 11 },
  { header: 'ENTERED FROM', key: 'source', width: 22 },
  { header: 'ENTERED ON', key: 'enteredOn', width: 11 },
  { header: 'NOTE', key: 'note', width: 30 },
];

/**
 * Everything the three sheets need, worked out once:
 *   people     the employees in scope (any status), revisions by profile
 *   increments [{ emp, step, number }] newest first
 *   anniversaries for `monthKey`, months for the month-wise sheet
 */
export function buildIncrementReport({ people, revisions, monthKey }) {
  const by = {};
  (revisions || []).forEach((r) => { (by[r.profile_id] ||= []).push(r); });
  const increments = [];
  const stepsBy = {};
  people.forEach((emp) => {
    const steps = salarySteps(by[emp.id]);
    stepsBy[emp.id] = steps;
    steps.filter((s) => s.kind === 'increment').forEach((step, i) => increments.push({ emp, step, number: i + 1 }));
  });
  increments.sort((a, b) => b.step.effective.localeCompare(a.step.effective) || name(a.emp).localeCompare(name(b.emp)));

  const end = monthEnd(monthKey);
  const working = people.filter((e) => (e.status || 'Active') === 'Active');
  const anniversaries = workAnniversaries(working, monthKey).map((a) => {
    const incs = (stepsBy[a.emp.id] || []).filter((s) => s.kind === 'increment');
    const thisMonth = incs.filter((s) => s.effective.startsWith(monthKey));
    const before = incs.filter((s) => s.effective < `${monthKey}-01`);
    const last = before[before.length - 1] || null;
    const salary = by[a.emp.id] ? salaryAsOf(by[a.emp.id], null, end) : null;
    return {
      ...a,
      salary,
      last,
      done: thisMonth[thisMonth.length - 1] || null,
      monthsSince: monthsBetween(last ? last.effective : a.emp.join_date.slice(0, 10), end),
    };
  });

  // Month-wise: from the first dated month on record to the picked month (or
  // a later month a change is already saved for).
  const rows = people.map((emp) => ({ emp, months: salaryByMonth(by[emp.id], monthKey) })).filter((r) => r.months.length);
  const keys = new Set();
  rows.forEach((r) => r.months.forEach((m) => keys.add(m.ym)));
  const months = [...keys].sort();

  return { increments, anniversaries, monthWise: { rows, months } };
}

/** Rows counted on the Master Report card: increments till date. */
export const incrementReportCount = (report) => report.increments.length;

/**
 * Adds the three sheets to an ExcelJS workbook. `selectedKeys` = the ticked
 * Increment History columns; `outletName` = { [outletId]: name }.
 */
export function addIncrementReportSheets(wb, report, { monthKey, selectedKeys, outletName = {} }) {
  const outletOf = (e) => outletName[e.outlet_id] || '';

  // 1. Increment History
  const ws = wb.addWorksheet('Increment History');
  ws.columns = INCREMENT_HISTORY_COLUMNS.filter((c) => !selectedKeys || selectedKeys.has(c.key));
  report.increments.forEach(({ emp, step: s, number }) => {
    ws.addRow({
      code: code(emp), name: name(emp), outlet: outletOf(emp), department: emp.department || '',
      designation: emp.designation || '', status: emp.status || '', joinDate: ddmmyyyy(emp.join_date),
      date: ddmmyyyy(s.effective), month: ymLabel(s.effective.slice(0, 7)),
      oldGross: n(s.from.gross), newGross: n(s.to.gross), amount: s.amount, percent: pct(s.percent),
      oldCtc: n(s.from.ctc), newCtc: n(s.to.ctc), ctcAmount: s.ctcAmount ?? '',
      oldActual: n(s.from.actual_gross), newActual: n(s.to.actual_gross),
      number, source: s.source || '', enteredOn: ddmmyyyy(istDay(s.changed_at)), note: s.note || '',
    });
  });
  if (report.increments.length && ws.columns.some((c) => c.key === 'amount')) {
    const total = ws.addRow({ name: `TOTAL (${report.increments.length} increments)`, amount: report.increments.reduce((t, i) => t + i.step.amount, 0) });
    total.font = { bold: true };
  }
  chrome(ws, ws.columns.length);

  // 2. Work anniversaries of the picked month = increment due.
  const wa = wb.addWorksheet(`Anniversary ${ymLabel(monthKey)}`);
  wa.columns = [
    { header: 'EMP CODE', key: 'code', width: 10 },
    { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
    { header: 'OUTLET', key: 'outlet', width: 14 },
    { header: 'DEPARTMENT', key: 'department', width: 16 },
    { header: 'DESIGNATION', key: 'designation', width: 18 },
    { header: 'JOIN DATE', key: 'joinDate', width: 11 },
    { header: 'WORK ANNIVERSARY', key: 'anniversary', width: 13 },
    { header: 'YEARS COMPLETED', key: 'years', width: 10 },
    { header: `GROSS ${ymLabel(monthKey).toUpperCase()} (₹)`, key: 'gross', width: 13 },
    { header: 'CTC (₹)', key: 'ctc', width: 12 },
    { header: 'ACTUAL GROSS (₹)', key: 'actual', width: 13 },
    { header: 'LAST INCREMENT DATE', key: 'lastDate', width: 13 },
    { header: 'LAST INCREMENT (₹)', key: 'lastAmount', width: 13 },
    { header: 'LAST INCREMENT %', key: 'lastPercent', width: 11 },
    { header: 'MONTHS SINCE LAST INCREMENT / JOINING', key: 'monthsSince', width: 16 },
    { header: 'INCREMENT THIS MONTH', key: 'status', width: 34 },
  ];
  report.anniversaries.forEach((a) => {
    const row = wa.addRow({
      code: code(a.emp), name: name(a.emp), outlet: outletOf(a.emp), department: a.emp.department || '',
      designation: a.emp.designation || '', joinDate: ddmmyyyy(a.emp.join_date), anniversary: ddmmyyyy(a.date),
      years: a.years, gross: n(a.salary?.gross), ctc: n(a.salary?.ctc), actual: n(a.salary?.actual_gross),
      lastDate: a.last ? ddmmyyyy(a.last.effective) : 'None on record',
      lastAmount: a.last ? a.last.amount : '', lastPercent: a.last ? pct(a.last.percent) : '',
      monthsSince: a.monthsSince,
      status: a.done
        ? `Done: ₹${a.done.amount.toLocaleString('en-IN')} from ${ddmmyyyy(a.done.effective)} (${paidGross(a.done.from).toLocaleString('en-IN')} → ${paidGross(a.done.to).toLocaleString('en-IN')})`
        : 'Due — not entered yet',
    });
    row.getCell('status').fill = a.done ? UP : DUE;
  });
  if (!report.anniversaries.length) wa.addRow({ name: `No work anniversary in ${ymLabel(monthKey)}` });
  chrome(wa, wa.columns.length);

  // 3. Salary month by month (monthly gross; the change month coloured).
  const wm = wb.addWorksheet('Salary Month-wise');
  const { rows, months } = report.monthWise;
  wm.columns = [
    { header: 'EMP CODE', key: 'code', width: 10 },
    { header: 'EMPLOYEE NAME', key: 'name', width: 24 },
    { header: 'OUTLET', key: 'outlet', width: 14 },
    { header: 'STATUS', key: 'status', width: 10 },
    ...months.map((m) => ({ header: `${ymLabel(m).toUpperCase()} GROSS (₹)`, key: m, width: 13 })),
    { header: 'CHANGES (DATE: OLD → NEW)', key: 'changes', width: 60 },
  ];
  rows
    .sort((a, b) => code(a.emp).localeCompare(code(b.emp), undefined, { numeric: true }) || name(a.emp).localeCompare(name(b.emp)))
    .forEach(({ emp, months: ms }) => {
      const byYm = Object.fromEntries(ms.map((m) => [m.ym, m]));
      const values = Object.fromEntries(months.map((k) => [k, byYm[k] ? n(byYm[k].gross) : '']));
      const changes = ms.filter((m) => m.change).map((m) => {
        const c = m.change;
        const sign = c.amount > 0 ? '+' : c.amount < 0 ? '−' : '';
        return `${ddmmyyyy(c.effective)}: ${paidGross(c.from).toLocaleString('en-IN')} → ${m.paid.toLocaleString('en-IN')}${c.amount ? ` (${sign}${Math.abs(c.amount).toLocaleString('en-IN')})` : ` (CTC ${c.ctcAmount > 0 ? '+' : '−'}${Math.abs(c.ctcAmount || 0).toLocaleString('en-IN')})`}`;
      }).join('; ');
      const row = wm.addRow({ code: code(emp), name: name(emp), outlet: outletOf(emp), status: emp.status || '', ...values, changes });
      ms.forEach((m) => {
        if (m.change) row.getCell(m.ym).fill = m.change.kind === 'increment' ? UP : DOWN;
      });
    });
  chrome(wm, wm.columns.length);
}
