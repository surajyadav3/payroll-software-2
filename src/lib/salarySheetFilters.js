// Salary sheet review filters (user, 26 Nov 2026: "all filtering possible so
// I know it's correct"): one-click quick filters with counts, a filter box on
// every column, and sorting. Pure, so it is unit tested
// (tests/unit/salary-sheet-filters.test.mjs).
//
// A line is the review's { id, name, leaver, record, emp, autoDays, hrDays };
// `record` is the salary sheet row (column name → value).
import { RANIWALA_RULES } from './raniwalaPayroll.js';
import {
  TOTAL_EARNINGS_COL, ADJUSTMENT_COL, EARNED_CTC_COL, EARNED_GROSS_COL, ARREAR_PLUS_COL, ARREAR_MINUS_COL,
} from './raniwalaSheetFormulas.js';

const num = (v) => Number(v) || 0;
const blank = (v) => v === '' || v == null || String(v).trim() === '';
const yes = (r, k) => r[k] === 'Y';
const isHdfc = (l) => /hdfc/i.test(l.record['BANK NAME'] || '') || /^HDFC/i.test(l.emp?.ifsc_code || '');

/**
 * Quick filters, in groups. Every filter that is on must match (AND). In an
 * `exclusive` group only one can be on at a time (Working / Inactive…).
 * `ctx`: { lowPaid, lowPresent, monthStart, monthEnd } ('YYYY-MM-DD').
 */
export const FILTER_GROUPS = [
  {
    id: 'who', label: 'Employees', exclusive: true,
    items: [
      { id: 'active', label: 'Working only', test: (l) => !l.leaver },
      { id: 'inactive', label: 'Inactive only', test: (l) => !!l.leaver },
      { id: 'joined', label: 'Joined this month', test: (l, c) => !!l.emp?.join_date && l.emp.join_date >= c.monthStart && l.emp.join_date <= c.monthEnd },
    ],
  },
  {
    id: 'days', label: 'Days',
    items: [
      { id: 'low-paid', label: (c) => `Paid days below ${c.lowPaid}`, test: (l, c) => num(l.record['PAID DAYS']) < num(c.lowPaid) },
      { id: 'low-present', label: (c) => `Present days below ${c.lowPresent}`, test: (l, c) => !blank(l.record['PRESENT DAYS']) && num(l.record['PRESENT DAYS']) < num(c.lowPresent) },
      { id: 'full-month', label: 'Full month paid', test: (l) => num(l.record['MONTH DAYS']) > 0 && num(l.record['PAID DAYS']) >= num(l.record['MONTH DAYS']) },
      { id: 'late', label: 'Late deduction', test: (l) => num(l.record['LATE DEDUCTION DAYS']) > 0 },
      { id: 'hr-days', label: 'Paid days set by HR', test: (l) => l.hrDays !== undefined && num(l.hrDays) !== num(l.autoDays) },
    ],
  },
  {
    id: 'pf', label: 'PF / ESIC', exclusive: true,
    items: [
      { id: 'pf-esic', label: 'PF + ESIC', test: (l) => yes(l.record, 'PF (Y/N)') && yes(l.record, 'ESIC (Y/N)') },
      { id: 'pf-only', label: 'PF only', test: (l) => yes(l.record, 'PF (Y/N)') && !yes(l.record, 'ESIC (Y/N)') },
      { id: 'esic-only', label: 'ESIC only', test: (l) => !yes(l.record, 'PF (Y/N)') && yes(l.record, 'ESIC (Y/N)') },
      { id: 'neither', label: 'No PF, no ESIC', test: (l) => !yes(l.record, 'PF (Y/N)') && !yes(l.record, 'ESIC (Y/N)') },
      { id: 'pf-on', label: 'All with PF', test: (l) => yes(l.record, 'PF (Y/N)') },
      { id: 'esic-on', label: 'All with ESIC', test: (l) => yes(l.record, 'ESIC (Y/N)') },
      { id: 'pf-off', label: 'No PF', test: (l) => !yes(l.record, 'PF (Y/N)') },
      { id: 'esic-off', label: 'No ESIC', test: (l) => !yes(l.record, 'ESIC (Y/N)') },
    ],
  },
  {
    id: 'pf-detail', label: 'PF / ESIC details',
    items: [
      { id: 'pf-capped', label: `PF wage capped (₹${RANIWALA_RULES.pfBasicCeiling.toLocaleString('en-IN')})`, test: (l) => yes(l.record, 'PF (Y/N)') && num(l.record['PF WAGE']) >= RANIWALA_RULES.pfBasicCeiling },
      { id: 'pf-by-hr', label: 'PF set by HR', test: (l) => /HR/.test(l.record['PF REASON'] || '') },
      { id: 'esic-by-hr', label: 'ESIC set by HR', test: (l) => /HR/.test(l.record['ESIC REASON'] || '') },
      { id: 'no-uan', label: 'PF without UAN', test: (l) => yes(l.record, 'PF (Y/N)') && blank(l.record.UAN) },
      { id: 'no-esic-no', label: 'ESIC without ESIC no.', test: (l) => yes(l.record, 'ESIC (Y/N)') && blank(l.record['ESIC NO']) },
    ],
  },
  {
    id: 'pay', label: 'Earnings & deductions',
    items: [
      { id: 'arrear', label: 'Arrear / incentive (+)', test: (l) => num(l.record['ARREAR / INCENTIVE (+)']) > 0 },
      { id: 'arrear-ded', label: 'Arrear deduction', test: (l) => num(l.record['ARREAR DEDUCTION']) > 0 },
      { id: 'ot', label: 'Overtime', test: (l) => num(l.record.OVERTIME) > 0 },
      { id: 'advance', label: 'Advance deducted', test: (l) => num(l.record['ADVANCE DEDUCTED']) > 0 },
      { id: 'advance-open', label: 'Advance balance left', test: (l) => num(l.record['ADVANCE BALANCE']) > 0 },
      { id: 'tds', label: 'TDS', test: (l) => num(l.record.TDS) > 0 },
      { id: 'retention', label: 'Retention', test: (l) => num(l.record.RETENTION) > 0 },
      { id: 'actual', label: 'Actual gross staff', test: (l) => num(l.record['ACTUAL GROSS']) > 0 },
      { id: 'zero-net', label: 'Net pay ₹0', test: (l) => num(l.record['NET PAY']) === 0 },
    ],
  },
  {
    id: 'bank', label: 'Bank', exclusive: true,
    items: [
      { id: 'hdfc', label: 'HDFC', test: (l) => !blank(l.record['BANK ACCOUNT NO']) && isHdfc(l) },
      { id: 'other-bank', label: 'Other banks', test: (l) => !blank(l.record['BANK ACCOUNT NO']) && !isHdfc(l) },
      { id: 'no-bank', label: 'No bank account', test: (l) => blank(l.record['BANK ACCOUNT NO']) },
    ],
  },
];

const ITEM_BY_ID = Object.fromEntries(FILTER_GROUPS.flatMap((g) => g.items.map((i) => [i.id, { ...i, group: g }])));

export const filterLabel = (id, ctx) => {
  const item = ITEM_BY_ID[id];
  if (!item) return id;
  return typeof item.label === 'function' ? item.label(ctx) : item.label;
};

/** Turn a quick filter on or off; in an exclusive group the others go off. */
export function toggleQuickFilter(active, id) {
  if (active.includes(id)) return active.filter((x) => x !== id);
  const group = ITEM_BY_ID[id]?.group;
  const others = group?.exclusive ? new Set(group.items.map((i) => i.id)) : new Set();
  return [...active.filter((x) => !others.has(x)), id];
}

export const quickFilterMatches = (line, id, ctx) => !!ITEM_BY_ID[id]?.test(line, ctx);

const NUM = '(-?\\d+(?:\\.\\d+)?)';
const cleanNumber = (s) => s.replace(/[₹,\s]/g, '');

/**
 * A column's filter box, as a test on a cell value. Numbers: `<20`, `>=5`,
 * `=0` or `0`, `!=0` / `<>0`, `10-20` (both ends included). Text: the part to
 * look for (any case), `=text` for the whole value, `!text` for "not
 * containing". Both: `blank` / `!blank`. Returns null for an empty box and
 * `false` when the box cannot be read (the box turns red, nothing is hidden).
 */
export function parseColumnFilter(expr, numeric) {
  const e = String(expr ?? '').trim();
  if (!e) return null;
  const lower = e.toLowerCase();
  if (lower === 'blank' || lower === 'empty') return (v) => blank(v);
  if (lower === '!blank' || lower === '!empty' || lower === 'any') return (v) => !blank(v);
  if (numeric) {
    const s = cleanNumber(e);
    const range = s.match(new RegExp(`^${NUM}(?:-|to|\\.\\.)${NUM}$`, 'i'));
    if (range) {
      const lo = Math.min(Number(range[1]), Number(range[2]));
      const hi = Math.max(Number(range[1]), Number(range[2]));
      return (v) => !blank(v) && num(v) >= lo && num(v) <= hi;
    }
    const cmp = s.match(new RegExp(`^(>=|<=|<>|!=|>|<|=)?${NUM}$`));
    if (!cmp) return false;
    const n = Number(cmp[2]);
    const ops = {
      '>': (v) => v > n, '<': (v) => v < n, '>=': (v) => v >= n, '<=': (v) => v <= n,
      '<>': (v) => v !== n, '!=': (v) => v !== n, '=': (v) => v === n,
    };
    const op = ops[cmp[1] || '='];
    return (v) => !blank(v) && op(num(v));
  }
  if (e.startsWith('=')) { const t = lower.slice(1).trim(); return (v) => String(v ?? '').trim().toLowerCase() === t; }
  if (e.startsWith('!')) { const t = lower.slice(1).trim(); return (v) => !String(v ?? '').toLowerCase().includes(t); }
  return (v) => String(v ?? '').toLowerCase().includes(lower);
}

/** Columns that hold numbers (a filter box reads `<20`, `10-20`…), the rest text. */
export function numericColumns(lines, keys) {
  return new Set(keys.filter((k) => !/\(Y\/N\)|REASON|REMARK|UAN|ESIC NO|ACCOUNT/.test(k)
    && lines.some((l) => typeof l.record[k] === 'number')));
}

/**
 * The lines every quick filter (`quick`, ids) and every column box
 * (`columns`, { key: text }) lets through, sorted by `sort` ({ key, dir }
 * with dir 1 / -1; key 'name' sorts by name).
 */
export function applySheetFilters(lines, { quick = [], ctx = {}, columns = {}, numeric = new Set(), sort = null } = {}) {
  const colTests = Object.entries(columns)
    .map(([k, expr]) => [k, parseColumnFilter(expr, numeric.has(k))])
    .filter(([, t]) => typeof t === 'function');
  const out = lines.filter((l) => quick.every((id) => quickFilterMatches(l, id, ctx))
    && colTests.every(([k, t]) => t(l.record[k])));
  if (!sort?.key) return out;
  const val = (l) => (sort.key === 'name' ? l.name : l.record[sort.key]);
  return [...out].sort((a, b) => {
    const x = val(a); const y = val(b);
    // Blanks always last, whichever way.
    if (blank(x) && blank(y)) return 0;
    if (blank(x)) return 1;
    if (blank(y)) return -1;
    const d = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
    return d * sort.dir;
  });
}

/**
 * Check views: the columns needed for one check, so HR does not scroll
 * across the whole sheet (filters still apply). `keys` null = every column.
 */
export const CHECK_VIEWS = [
  { id: 'all', label: 'All columns', icon: 'fa-table', hint: 'Every column of the salary sheet', keys: null },
  { id: 'summary', label: 'Pay summary', icon: 'fa-receipt', hint: 'Gross, days, earnings, deductions, net pay and CTC',
    keys: ['OUTLET', 'GROSS SALARY', 'PAID DAYS', TOTAL_EARNINGS_COL, 'TOTAL DEDUCTIONS', 'NET PAY', EARNED_CTC_COL] },
  { id: 'days', label: 'Days', icon: 'fa-calendar-check', hint: 'Month, present, late and paid days, and what they pay',
    keys: ['OUTLET', 'DEPARTMENT', 'MONTH DAYS', 'PRESENT DAYS', 'LATE DEDUCTION DAYS', 'PAID DAYS', 'GROSS SALARY', EARNED_GROSS_COL, 'LATE DEDUCTION', 'NET PAY'] },
  { id: 'pf', label: 'PF', icon: 'fa-piggy-bank', hint: 'PF on / off, why, UAN, PF wage and both shares',
    keys: ['GROSS SALARY', 'BASIC (FULL MONTH)', 'PAID DAYS', 'BASIC', 'PF (Y/N)', 'PF REASON', 'UAN', 'PF WAGE', 'PF EMPLOYEE', 'PF EMPLOYER'] },
  { id: 'esic', label: 'ESIC', icon: 'fa-notes-medical', hint: 'ESIC on / off, why, ESIC no., ESIC wage and both shares',
    keys: ['GROSS SALARY', 'BASIC (FULL MONTH)', 'PAID DAYS', 'BASIC', 'ESIC (Y/N)', 'ESIC REASON', 'ESIC NO', 'ESIC WAGE', 'ESIC EMPLOYEE', 'ESIC EMPLOYER'] },
  { id: 'earnings', label: 'Earnings', icon: 'fa-plus-circle', hint: 'Everything added to pay',
    keys: ['GROSS SALARY', 'ACTUAL GROSS', 'PAID DAYS', EARNED_GROSS_COL, 'BASIC', 'HRA', 'OVERTIME', ARREAR_PLUS_COL, 'ARREAR REMARK', TOTAL_EARNINGS_COL] },
  { id: 'deductions', label: 'Deductions', icon: 'fa-minus-circle', hint: 'Everything taken off pay, and the advance balance',
    keys: [TOTAL_EARNINGS_COL, 'PF EMPLOYEE', 'ESIC EMPLOYEE', ARREAR_MINUS_COL, 'ADVANCE DEDUCTED', 'TDS', 'LATE DEDUCTION', ADJUSTMENT_COL,
      'RETENTION', 'TOTAL DEDUCTIONS', 'NET PAY', 'ADVANCE OPENING', 'ADVANCE BALANCE'] },
  { id: 'bank', label: 'Bank', icon: 'fa-university', hint: 'Where the salary goes',
    keys: ['OUTLET', 'DEPARTMENT', 'BANK NAME', 'BANK ACCOUNT NO', 'IFSC', 'NET PAY'] },
];
