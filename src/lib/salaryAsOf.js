// The salary that applies to a payroll month, from employee_salary_history
// (salary-private tenants, Raniwala — 20261014_4).
//
// employee_salaries holds the salary of the CURRENT month: a change saved for
// a later month waits in the history as `pending` and is written there when
// its month starts (20261112_2; before that it was written the moment HR
// saved). Payroll for a month must use the salary in force for that month,
// and the EFFECTIVE DATE decides it, never the day it was entered (user,
// 31 Oct 2026):
//
//   - the revision with the latest effective date on or before the month's
//     last day applies; two with the same effective date → the one saved last;
//   - an increment effective mid-month pays the whole month at the new figure;
//   - a change saved without a date (an employee-form edit) corrects the
//     salary that was on record when it was saved, so it takes that
//     revision's effective date (the very first entry with no date counts
//     from always).
//
// With no revision in force yet (the month is before every change), the
// figures from before the first change are used, else the current row.

const ALWAYS = '0001-01-01';

/** 'YYYY-MM-DD' of a timestamp in India time. */
export function istDate(ts) {
  return new Date(ts).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

const bySaved = (a, b) => String(a.changed_at).localeCompare(String(b.changed_at));

/** Was `r`, saved for a later month, still waiting for it at the moment `at`? */
const waitingAt = (r, at) => !!r.pending || (!!r.applied_at && String(r.applied_at) > String(at));

const sameNum =(a, b) => (a == null && b == null) || (a != null && b != null && Number(a) === Number(b));

/**
 * The revision an undated edit corrects: the last one saved before it. When
 * several were saved at the same moment (the Sept sheet import wrote the
 * 1–16 and 17–30 rows together), the one whose figures the edit replaced
 * (its prev_*) — e.g. EMP 778's 3 Nov form raise corrects the 17 Sep salary.
 */
function correctedRevision(all, r) {
  // A change saved for a later month and still waiting for it (20261112_2)
  // is not the salary on record yet, so the edit does not correct that one;
  // once applied, it is on record from the moment it was applied.
  const onRecordAt = (d) => String(d.applied_at || d.changed_at);
  const done = all.filter((d) => !waitingAt(d, r.changed_at))
    .sort((a, b) => onRecordAt(a).localeCompare(onRecordAt(b)));
  const last = done[done.length - 1];
  if (!last) return null;
  const tied = done.filter((d) => String(d.changed_at) === String(last.changed_at));
  if (tied.length < 2) return last;
  return tied.find((d) => sameNum(d.gross, r.prev_gross) && sameNum(d.ctc, r.prev_ctc))
    || tied.find((d) => sameNum(d.gross, r.prev_gross))
    || last;
}

/** The revisions in save order, each with `effective` = the date it applies from. */
export function withEffectiveDates(revisions) {
  const done = [];
  [...(revisions || [])].sort(bySaved).forEach((r) => {
    const corrected = r.effective_from ? null : correctedRevision(done, r);
    const effective = r.effective_from || (corrected ? corrected.effective : ALWAYS);
    done.push({ ...r, effective });
  });
  return done;
}

/**
 * { gross, ctc, actual_gross } in force on `onDate` ('YYYY-MM-DD') for one
 * employee. `revisions` are that employee's history rows (any order);
 * `current` is their employee_salaries row (or null).
 */
export function salaryAsOf(revisions, current, onDate) {
  const revs = withEffectiveDates(revisions);
  const pick = (r) => ({ gross: r.gross, ctc: r.ctc, actual_gross: r.actual_gross });
  // Save order is kept, so a stable sort by effective date leaves the one
  // saved last at the end among equal dates.
  const inForce = revs.filter((r) => r.effective <= onDate)
    .sort((a, b) => a.effective.localeCompare(b.effective));
  if (inForce.length) return pick(inForce[inForce.length - 1]);
  const first = revs[0];
  if (first && first.prev_gross != null) {
    return { gross: first.prev_gross, ctc: first.prev_ctc, actual_gross: first.prev_actual_gross };
  }
  return current ? pick(current) : null;
}

/**
 * `salaryMap` ({ [profileId]: employee_salaries row }) with each employee's
 * gross / CTC / actual gross set to the ones in force on `onDate`. The
 * Gross Advance follows (gross − actual gross, as the generated column).
 */
export function salaryMapAsOf(salaryMap, historyRows, onDate) {
  const byProfile = {};
  (historyRows || []).forEach((h) => { (byProfile[h.profile_id] ||= []).push(h); });
  const out = {};
  Object.entries(salaryMap || {}).forEach(([id, row]) => {
    const s = salaryAsOf(byProfile[id], row, onDate);
    if (!s) { out[id] = row; return; }
    const gross = Number(s.gross) || 0;
    const actual = s.actual_gross == null ? null : Number(s.actual_gross);
    out[id] = { ...row, gross, ctc: s.ctc, actual_gross: actual, gross_advance: actual ? gross - actual : 0 };
  });
  return out;
}
