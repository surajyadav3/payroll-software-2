// Increments and the month-by-month salary of an employee, read from
// employee_salary_history (salary-private tenants, Raniwala — 20261014_4).
//
// Same rule as payroll (lib/salaryAsOf): the EFFECTIVE DATE decides which
// salary a month is paid on, never the day HR typed it in. So the history is
// first folded into one salary per effective date (several saves for the same
// date = corrections, the one saved last stands) and an increment is the step
// from one effective date's salary to the next one's:
//
//   - a change saved without a date (employee form) corrects the salary that
//     was on record, so it counts from that salary's effective date;
//   - the figures from before the very first change are the opening salary;
//   - staff paid on an actual gross are compared on the actual gross (their
//     monthly gross is the fixed structure figure).

import { withEffectiveDates, istDate, salaryAsOf } from './salaryAsOf.js';

const ALWAYS = '0001-01-01';
// A rupee either way is rounding in HR's sheet, not a salary change.
const ROUNDING = 1;

const num = (v) => (v == null || v === '' ? null : Number(v));
const pad = (n) => String(n).padStart(2, '0');

/** What the employee is actually paid on: the actual gross when there is one. */
export const paidGross = (s) => (Number(s?.actual_gross) > 0 ? Number(s.actual_gross) : Number(s?.gross) || 0);

/**
 * One employee's salary over time: one point per effective date, oldest
 * first. `effective` is null for the opening salary (in force from the
 * start). Each point carries the revision that set it (source, note,
 * changed_at, changed_by) and `dated` = HR gave that effective date.
 */
export function salaryTimeline(revisions) {
  const revs = withEffectiveDates(revisions);
  if (!revs.length) return [];
  const byDate = new Map();
  // Save order: a later save for the same effective date replaces the earlier.
  revs.forEach((r) => {
    const earlier = byDate.get(r.effective);
    byDate.set(r.effective, {
      effective: r.effective === ALWAYS ? null : r.effective,
      gross: num(r.gross) || 0,
      ctc: num(r.ctc),
      actual_gross: num(r.actual_gross),
      source: r.source || '',
      note: r.note || '',
      changed_at: r.changed_at,
      changed_by: r.changed_by || null,
      // Dated when any save for this date named it.
      dated: !!r.effective_from || !!earlier?.dated,
      saves: (earlier?.saves || 0) + 1,
    });
  });
  const points = [...byDate.values()].sort((a, b) => (a.effective || ALWAYS).localeCompare(b.effective || ALWAYS));
  // The salary before the first change ever saved.
  const first = revs[0];
  if (points[0].effective && num(first.prev_gross) > ROUNDING) {
    points.unshift({
      effective: null,
      gross: num(first.prev_gross),
      ctc: num(first.prev_ctc),
      actual_gross: num(first.prev_actual_gross),
      source: 'opening salary', note: '', changed_at: null, changed_by: null, dated: false, saves: 0,
    });
  }
  return points;
}

/** 'increment' | 'decrease' | null between two salaries. */
function stepKind(from, to) {
  const pay = paidGross(to) - paidGross(from);
  if (Math.abs(pay) > ROUNDING) return pay > 0 ? 'increment' : 'decrease';
  // Same pay: the CTC alone moved (both must be on record).
  if (from.ctc > 0 && to.ctc > 0) {
    const ctc = to.ctc - from.ctc;
    if (Math.abs(ctc) > ROUNDING) return ctc > 0 ? 'increment' : 'decrease';
  }
  return null;
}

/**
 * Every salary change of one employee, oldest first:
 *   { kind, effective, dated, from, to, amount, percent, ctcAmount,
 *     source, note, changed_at, changed_by }
 * `amount` is on the paid gross (actual gross when there is one).
 */
export function salarySteps(revisions) {
  const points = salaryTimeline(revisions);
  const steps = [];
  for (let i = 1; i < points.length; i += 1) {
    const from = points[i - 1];
    const to = points[i];
    const kind = stepKind(from, to);
    if (!kind) continue;
    const amount = paidGross(to) - paidGross(from);
    steps.push({
      kind,
      effective: to.effective,
      dated: to.dated,
      from: { gross: from.gross, ctc: from.ctc, actual_gross: from.actual_gross },
      to: { gross: to.gross, ctc: to.ctc, actual_gross: to.actual_gross },
      amount,
      percent: paidGross(from) > 0 ? (amount / paidGross(from)) * 100 : null,
      ctcAmount: from.ctc > 0 && to.ctc > 0 ? to.ctc - from.ctc : null,
      source: to.source, note: to.note, changed_at: to.changed_at, changed_by: to.changed_by,
    });
  }
  return steps;
}

/**
 * Work anniversaries in a month ('YYYY-MM'): everyone who joined in that
 * calendar month of an earlier year — the month HR looks at their increment.
 * Returns [{ emp, date ('YYYY-MM-DD' this year), years }], by date then name.
 * A 29 Feb joiner's anniversary is the 28th in a non-leap year.
 */
export function workAnniversaries(people, monthKey) {
  const [y, m] = monthKey.split('-').map(Number);
  const lastDay = new Date(y, m, 0).getDate();
  return (people || [])
    .filter((e) => /^\d{4}-\d{2}-\d{2}/.test(e.join_date || ''))
    .map((e) => {
      const [jy, jm, jd] = e.join_date.slice(0, 10).split('-').map(Number);
      if (jm !== m || jy >= y) return null;
      return { emp: e, date: `${monthKey}-${pad(Math.min(jd, lastDay))}`, years: y - jy };
    })
    .filter(Boolean)
    .sort((a, b) => a.date.localeCompare(b.date)
      || [a.emp.first_name, a.emp.last_name].join(' ').localeCompare([b.emp.first_name, b.emp.last_name].join(' ')));
}

/** Whole months from 'YYYY-MM-DD' `from` to `to` (0 within the same month). */
export function monthsBetween(from, to) {
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  return (ty - fy) * 12 + (tm - fm);
}

/** 'YYYY-MM' of a 'YYYY-MM-DD'. */
const ym = (date) => date.slice(0, 7);
const nextYm = (key) => {
  const [y, m] = key.split('-').map(Number);
  return m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
};
const prevYm = (key) => {
  const [y, m] = key.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`;
};
const monthEnd = (key) => {
  const [y, m] = key.split('-').map(Number);
  return `${key}-${pad(new Date(y, m, 0).getDate())}`;
};

/**
 * The salary in force month by month, oldest first, from the month before
 * the first dated change up to `uptoYm` ('YYYY-MM', normally the current
 * month) or the last change if that is later:
 *   { ym, year, month (1-12), gross, ctc, actual_gross, paid,
 *     change: null | { kind, amount, percent, ctcAmount, from, effective, source, note } }
 * A month is paid whole on the salary in force on its last day, so a change
 * effective mid-month shows on that month (`change.effective` has the date).
 */
export function salaryByMonth(revisions, uptoYm) {
  const points = salaryTimeline(revisions);
  if (!points.length) return [];
  const dated = points.filter((p) => p.effective);
  // Start at the month before the first change (to show the salary it
  // changed from), never before the first salary's own effective month. A
  // salary that never changed starts the month before it was recorded — a
  // new employee's first row is effective from the join date, maybe years
  // back, and the history does not go back that far.
  const firstChange = points.slice(1).find((p) => p.effective);
  const floor = points[0].effective ? ym(points[0].effective) : '0000-00';
  const anchor = firstChange ? firstChange.effective : (points[0].changed_at ? istDate(points[0].changed_at) : null);
  let start = anchor ? prevYm(ym(anchor)) : uptoYm;
  if (floor > start) start = floor;
  let end = uptoYm;
  if (dated.length && ym(dated[dated.length - 1].effective) > end) end = ym(dated[dated.length - 1].effective);
  if (start > end) start = end;

  const rows = [];
  let before = null;
  for (let key = start; key <= end; key = nextYm(key)) {
    const last = monthEnd(key);
    const inForce = points.filter((p) => !p.effective || p.effective <= last);
    // Before every change and no opening salary: nothing on record yet.
    if (!inForce.length) continue;
    const now = inForce[inForce.length - 1];
    let change = null;
    if (before && before !== now) {
      const kind = stepKind(before, now);
      if (kind) {
        const amount = paidGross(now) - paidGross(before);
        change = {
          kind, amount,
          percent: paidGross(before) > 0 ? (amount / paidGross(before)) * 100 : null,
          ctcAmount: before.ctc > 0 && now.ctc > 0 ? now.ctc - before.ctc : null,
          from: { gross: before.gross, ctc: before.ctc, actual_gross: before.actual_gross },
          effective: now.effective, source: now.source, note: now.note,
        };
      }
    }
    const [y, m] = key.split('-').map(Number);
    rows.push({
      ym: key, year: y, month: m,
      gross: now.gross, ctc: now.ctc, actual_gross: now.actual_gross, paid: paidGross(now),
      change,
    });
    before = now;
  }
  return rows;
}

/**
 * What a Raniwala payslip for month `ymKey` ('YYYY-MM') shows about the
 * salary (user, 2 Dec 2026: "mention the CTC entered in the employee's
 * profile, or if someone got an increment, show that"):
 *
 *   ctc        the CTC in force for the month (same effective-date rule as
 *              payroll). A revision saved without a CTC (the 14 Oct move from
 *              the profile) does not blank it: the last CTC on record up to
 *              the month, else the CTC filled on the employee now.
 *   increment  null, or the increment that takes effect in this month:
 *              { effective, amount (paid gross), fromCtc, toCtc, ctcAmount }.
 *
 * Only for the slip: payroll's own figures (PF rule etc.) keep salaryAsOf.
 */
export function slipSalaryForMonth(revisions, current, ymKey) {
  const last = monthEnd(ymKey);
  const filled = (v) => (Number(v) > 0 ? Number(v) : null);
  let ctc = filled(salaryAsOf(revisions, current, last)?.ctc);
  if (ctc == null) {
    const onRecord = salaryTimeline(revisions).filter((p) => (!p.effective || p.effective <= last) && filled(p.ctc));
    ctc = onRecord.length ? filled(onRecord[onRecord.length - 1].ctc) : filled(current?.ctc);
  }
  const change = (revisions || []).length ? salaryByMonth(revisions, ymKey).find((r) => r.ym === ymKey)?.change : null;
  const increment = change?.kind === 'increment' ? {
    effective: change.effective,
    amount: change.amount,
    fromCtc: filled(change.from.ctc),
    toCtc: ctc,
    ctcAmount: filled(change.from.ctc) && ctc ? ctc - filled(change.from.ctc) : null,
  } : null;
  return { ctc, increment };
}
