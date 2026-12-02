// Paid days behind Raniwala's Run Payroll. Pure — no Supabase, no React — so
// the rules are unit tested (tests/unit/paid-days.test.mjs).
import { dateStr, getTenantWeeklyOffDays, isFullPaidDayStatus, computeLateDeductionDays } from './helpers.js';
import { leaveDays } from './halfDayLeave.js';

// Months HR closed from their own signed-off sheet (the attendance was aligned
// to it day by day), as 'YYYY-MM'. The sheet's days are final, so the
// late-coming ladder is not taken off again for these.
//   2026-09: "Sep Attendance & Remaining Leave balance.xlsx" (migration 20261010_6)
export const RANIWALA_SHEET_SETTLED_MONTHS = ['2026-09'];

// From this date an approved half-day leave on a day with no punch (or one
// scored Absent) is a Half Day, not an absence: the leave covers one half and
// the other half is marked present, so the day is paid in full (user, 28 Nov
// 2026 — Jaishri Dhir, 409, 12 Nov). Before it (October, already paid) the
// missing half stays unpaid.
export const HALF_LEAVE_PRESENT_FROM = '2026-11-01';

// Leave days the attendance screens and the Master Report name by type
// instead of "On Leave" / "Absent" (Raniwala, 28 Nov 2026):
//   Own Marriage Leave / Misfortune Leave (20261128_2): no balance, paid in
//     full — also when HR switched an Earned Leave to one and the Earned
//     Leave went back;
//   Unpaid Leave: an approved leave of an unpaid type, or the days of an
//     Earned Leave its balance did not cover (unpaid_days, 20261115_5) — not paid.
// Value: [short label for a calendar tile, Attendance Register code].
export const UNPAID_LEAVE_LABEL = 'Unpaid Leave';
export const NAMED_LEAVES = {
  'Own Marriage Leave': ['Marriage Leave', 'ML'],
  'Misfortune Leave': ['Misfortune', 'MFL'],
  [UNPAID_LEAVE_LABEL]: ['Unpaid Leave', 'UL'],
};

/** A leave request's type as lists show it: an Earned Leave whose balance
 * covered none of it (unpaid_days = all its days) reads Unpaid Leave; one
 * covered in part reads both, e.g. ['Earned Leave', 'Unpaid Leave']. The
 * stored leave_type is unchanged (balance and approvals still read it). */
export function leaveTypeParts(req) {
  const type = req?.leave_type || '';
  const unpaid = Number(req?.unpaid_days) || 0;
  if (!(unpaid > 0) || type === UNPAID_LEAVE_LABEL) return [type];
  return unpaid >= (leaveDays(req) || 1) ? [UNPAID_LEAVE_LABEL] : [type, UNPAID_LEAVE_LABEL];
}
export const leaveTypeLabel = (req) => leaveTypeParts(req).join(' + ');

/** The type of `req` on one `date` of it: Unpaid Leave on its last
 * unpaid_days (the days the Earned Leave balance did not cover), else its type. */
export function leaveTypeOn(req, date) {
  const unpaid = Number(req?.unpaid_days) || 0;
  if (unpaid > 0 && req.end_date && (req.half_day || date >= addDays(req.end_date, 1 - Math.ceil(unpaid)))) return UNPAID_LEAVE_LABEL;
  return req?.leave_type || '';
}

/** The label of `leave` (an approved full-day request) on `date`:
 * UNPAID_LEAVE_LABEL when that day is not paid, the type's name for a
 * NAMED_LEAVES type, else null (Earned Leave, Comp Off … stay "Leave"). */
export function leaveDayLabel(leave, date, unpaidLeaveTypes = []) {
  if (!leave || leave.half_day) return null;
  if (unpaidLeaveTypes.includes(leave.leave_type)
    || (leave.unpaid_days > 0 && date >= addDays(leave.end_date, 1 - leave.unpaid_days))) return UNPAID_LEAVE_LABEL;
  return NAMED_LEAVES[leave.leave_type] ? leave.leave_type : null;
}

/** { [date]: label } (leaveDayLabel) for the approved full-day `leaves` in
 * fromDate..toDate, plus a weekly off / holiday the sandwich rule charged to
 * a NAMED_LEAVES type (`sandwichDays` with charged_leave_type, paid). */
export function namedLeaveByDate(leaves, fromDate, toDate, unpaidLeaveTypes = [], sandwichDays = []) {
  const out = {};
  for (const lr of leaves || []) {
    if (lr.half_day || !lr.start_date || !lr.end_date) continue;
    for (let date = lr.start_date < fromDate ? fromDate : lr.start_date, i = 0;
      date <= lr.end_date && date <= toDate && i < 400; date = addDays(date, 1), i++) {
      const label = leaveDayLabel(lr, date, unpaidLeaveTypes);
      if (label) out[date] = label;
    }
  }
  for (const s of sandwichDays || []) {
    if (s.paid !== false && NAMED_LEAVES[s.charged_leave_type] && s.date >= fromDate && s.date <= toDate) out[s.date] = s.charged_leave_type;
  }
  return out;
}

/** A named leave day shows its label, not its attendance status: nothing
 * marked, 'Leave', or 'Absent'. A day they actually punched keeps its status. */
export function showsNamedLeave(label, rec) {
  return !!label && (!rec || ['Leave', 'Absent'].includes(rec.status)) && !(Number(rec?.total_hours) > 0);
}

/** A weekly off / holiday calendarPaidDays left unpaid (`absentDates`, its
 * sandwichDates) with nothing worked on it: shown as Absent (sandwich), even
 * when the DB wrote a 'Leave' row for it (sandwich between unpaid leaves). */
export function showsSandwichAbsent(absentDates, date, rec) {
  return absentDates.has(date) && !(Number(rec?.total_hours) > 0)
    && (!rec || ['Leave', 'Absent'].includes(rec.status));
}

/**
 * The one half of `date` on approved half-day leave ('first_half' /
 * 'second_half'), or null: no half-day leave, both halves, or a full-day
 * leave over the date. `leaves` are Approved requests.
 */
export function singleHalfLeaveOn(leaves, date) {
  const on = (leaves || []).filter((lr) => date >= lr.start_date && date <= lr.end_date);
  if (on.some((lr) => !lr.half_day)) return null;
  const halves = new Set(on.map((lr) => lr.half_day));
  return halves.size === 1 ? [...halves][0] : null;
}

/** HALF_LEAVE_PRESENT_FROM's rule: `date` (with attendance row `rec`, or
 * none) is marked Half Day present because of its approved half-day leave. */
export function halfLeaveMarkedPresent(leaves, date, rec) {
  return date >= HALF_LEAVE_PRESENT_FROM && (!rec || rec.status === 'Absent')
    && !!singleHalfLeaveOn(leaves, date);
}

/**
 * Raniwala pays the calendar month (30/31 days), not the days worked: someone
 * who works all 26 working days of a 30-day month is paid 30. So
 *
 *   paid days = days in the month − unpaid days
 *
 * Paid without a punch: the employee's weekly off, a holiday of their outlet
 * (same precedence as My Team's calendar — an outlet with holidays switched
 * off only gets its weekly off) and approved leave of a paid type.
 * Unpaid: days before joining, days after the exit date (`emp.exit_date`, the
 * last day of an offboarding, 20261024_4), a working day with no attendance row, Absent,
 * Mispunch, Pending Approval and approved leave of an unpaid type; Half Day
 * loses half.
 *
 * A month still running is paid only up to `today`: on 11 Oct, someone
 * present every working day so far has 11 paid days, not 31. Today itself
 * counts only when it has an attendance row or is already paid (weekly off,
 * holiday, paid leave). A working day not yet punched is still in progress.
 *
 * `month` is 0-indexed. `attByDate` is `{ [date]: attendanceRow }` for this
 * employee, `leaves` their Approved leave requests, `unpaidLeaveTypes` the
 * leave type names with is_paid = false. A request's `unpaid_days` are its
 * last days, the ones its Earned Leave balance did not cover (20261115_5):
 * those are unpaid too. A half-day leave (`half_day` set, 20261013_2) is half
 * a day of leave: the day is paid in full when the other half was worked
 * (Half Day or better; the DB marks it Present since 20261031_1, which counts
 * as the worked half only, under a full day's hours) and the leave is of a
 * paid type, else what is missing is unpaid. Both halves of a date approved = a whole day of leave.
 * From HALF_LEAVE_PRESENT_FROM, a half-day leave date with no punch or
 * scored Absent is a Half Day: the other half is marked present.
 * A full-day leave date they punched on (20261024_6) is scored from the
 * punches, and the approved paid leave still covers whatever the punches
 * don't (Half Day / Absent / Mispunch stay paid).
 *
 * `fromDay` / `toDay` limit the count to part of the month (a month HR pays
 * in two runs, see raniwalaSplitFor): days outside them are not counted.
 *
 * Sandwich rule (tenant.sandwich_rule_enabled, from tenant.sandwich_rule_from,
 * 20261020_1; HR's wording of 31 Oct 2026; holidays too since 3 Nov 2026) —
 * look at the nearest working day on BOTH sides of a weekly off or a holiday
 * (stepping over other weekly offs and holidays). Any punch on either side:
 * the off day is paid. No punch on both sides: it is sandwiched —
 *   leave on both sides → the weekly off is leave too (3 days, not 2). That is
 *     the DB's job: it charges a leave balance on approval and writes a
 *     leave_sandwich_days row; `sandwichDays` are this employee's rows, and
 *     one with paid = false (no balance left) is unpaid;
 *   otherwise (absent, or leave on one side only) → absent, unpaid.
 * Absent – weekly off – Absent and Absent – holiday – Absent are both three
 * days off pay (user, 3 Nov 2026; until then a holiday was always paid).
 * Not for months closed from HR's sheet, and never for a date HR took out of
 * the rule (tenant.sandwich_exempt_dates, 20261113_2 — Sunday 8 Nov 2026,
 * Diwali): that off day is paid whatever is on either side of it.
 *
 * No present day at all (user, 3 Nov 2026: "HR will not pay who are not
 * present in month"): when the employee never came in on any day counted —
 * no punch, no worked status — none of their weekly offs or holidays is
 * paid either, so the month pays only approved paid leave. Same switch and
 * start date as the sandwich rule; `neverPresent` says it applied.
 * The neighbours can fall outside the month: `edgeDays` says how many days
 * either side of it `attByDate` / `holidays` / `leaves` were loaded for; a
 * neighbour beyond that, today or later is unknown, so the weekly off stays
 * paid.
 *
 * Returns `{ paidDays, paidBeforeLate, presentDays, daysCounted, unpaidDays,
 * lateCount, lateDeduction, sandwichDates, neverPresent, presentDates,
 * unpaidDates, halfPresentDates }` (halfPresentDates: half-day leave dates
 * with no punch / Absent shown as Half Day, HALF_LEAVE_PRESENT_FROM) — the last two list the dates behind presentDays /
 * unpaidDays as `{ date, days, why }`. daysCounted is how many days of
 * the month were counted (the whole month once it is over). paidDays is
 * daysCounted minus unpaid days, with the tenant's late-coming ladder already
 * taken off; paidBeforeLate is the same before the ladder (Raniwala's Run
 * Payroll uses that and takes off only HR's late deduction days, 30 Oct 2026). presentDays are
 * the days actually attended (Present, Late, Travel, Show Visit; Half Day
 * 0.5), weekly offs worked included, leave and comp off not.
 * sandwichDates are the weekly offs / holidays the sandwich rule (or no
 * present day in the month) made unpaid.
 */
// Statuses a day can carry without any punch (sandwich rule).
const NO_PUNCH_STATUSES = ['Absent', 'Leave', 'Comp Off', 'Weekly Off', 'Holiday'];
// A day HR set as a weekly off (20261126_6) or a holiday (20261128_4) from
// the Employee Calendar: an off day like the usual weekly off / holiday, but
// HR's own call, so it is always paid (the sandwich rule and "no present
// day" never take it).
const hrWeeklyOff = (rec) => rec?.status === 'Weekly Off' || rec?.status === 'Holiday';

/** 'YYYY-MM-DD' plus n days. */
function addDays(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  return dateStr(new Date(y, m - 1, d + n));
}

export function calendarPaidDays({
  year, month, emp, tenant, outlet = null, attByDate = {},
  holidays = [], leaves = [], unpaidLeaveTypes = [], today, fromDay = 1, toDay = null,
  sandwichDays = [], edgeDays = 0,
}) {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const fullDayHours = Number(outlet?.min_full_day_hours ?? tenant?.min_full_day_hours ?? 8);
  const offDays = getTenantWeeklyOffDays(tenant, outlet, emp);
  // An outlet with holidays switched off skips the tenant-wide ones only.
  const holidayDates = new Set(
    holidays
      .filter((h) => (h.outlet_id ? h.outlet_id === emp.outlet_id : outlet?.holidays_enabled !== false))
      .map((h) => h.date)
  );
  const leavesOn = (date) => leaves.filter((lr) => date >= lr.start_date && date <= lr.end_date);
  const isPaidLeave = (leave, date) => !!leave && !unpaidLeaveTypes.includes(leave.leave_type)
    && !(leave.unpaid_days > 0 && date >= addDays(leave.end_date, 1 - leave.unpaid_days));

  const monthKey = `${year}-${String(month + 1).padStart(2, '0')}`;
  const settled = RANIWALA_SHEET_SETTLED_MONTHS.includes(monthKey);
  const sandwichOn = !!tenant?.sandwich_rule_enabled && !settled;
  const sandwichFrom = tenant?.sandwich_rule_from || '';
  const sandwichExempt = new Set(tenant?.sandwich_exempt_dates || []);
  const unpaidSandwich = new Set(sandwichDays.filter((s) => s.paid === false).map((s) => s.date));
  const knownFrom = addDays(`${monthKey}-01`, -edgeDays);
  const knownTo = addDays(`${monthKey}-${String(daysInMonth).padStart(2, '0')}`, edgeDays);
  const isOff = (date) => holidayDates.has(date) || hrWeeklyOff(attByDate[date])
    || offDays.includes(new Date(`${date}T00:00:00`).getDay());
  // A working day with no punch at all: no attendance row, or a row with no
  // hours that is only Absent / Leave / Comp Off (any punch, even a Mispunch
  // or a Half Day, means they came in). Unknown days (outside what was
  // loaded, today or later, before joining, after leaving) are never "no punch".
  const noPunch = (date) => {
    if (date < knownFrom || date > knownTo || (today && date >= today)) return false;
    if (emp.join_date && date < emp.join_date) return false;
    if (emp.exit_date && date > emp.exit_date) return false;
    const rec = attByDate[date];
    // A half-day leave date marked Half Day present is not an absence.
    if (halfLeaveMarkedPresent(leaves, date, rec)) return false;
    return !rec || (NO_PUNCH_STATUSES.includes(rec.status) && !(Number(rec.total_hours) > 0));
  };
  const onFullDayLeave = (date) => leavesOn(date).some((lr) => !lr.half_day);
  // The nearest working day before (step -1) / after (step 1) an off day.
  const nearestWorkingDay = (date, step) => {
    let d = addDays(date, step);
    for (let i = 0; i < 7 && isOff(d); i++) d = addDays(d, step);
    return isOff(d) ? null : d;
  };
  // Came in that day: any hours, or any status but an absence / a leave.
  const cameIn = (rec) => !!rec && (Number(rec.total_hours) > 0 || !NO_PUNCH_STATUSES.includes(rec.status));
  const sandwichUnpaid = (date, rec, leave = null) => {
    if (!sandwichOn || date < sandwichFrom || sandwichExempt.has(date)) return false;
    if (unpaidSandwich.has(date)) return true;
    // Inside an unpaid leave (Unpaid Leave, or Earned Leave past its balance;
    // the DB marks the off day 'Leave' too): part of that absence.
    const inUnpaidLeave = !!leave && !isPaidLeave(leave, date);
    // Came in on the off day: worked, not part of an absence.
    if (rec && (Number(rec.total_hours) > 0 || (rec.status !== 'Absent' && !(inUnpaidLeave && rec.status === 'Leave')))) return false;
    const before = nearestWorkingDay(date, -1);
    const after = nearestWorkingDay(date, 1);
    // HR's rule (31 Oct 2026): punches first — no punch on both sides makes it a sandwich.
    if (!before || !after || !noPunch(before) || !noPunch(after)) return false;
    // Weekly off inside an unpaid leave, no punch either side: unpaid (28 Nov 2026).
    if (inUnpaidLeave) return true;
    // Leave on both sides: the weekly off is leave too (3 days, not 2) — the
    // DB charged it on approval (leave_sandwich_days, handled above).
    if (onFullDayLeave(before) && onFullDayLeave(after)) return false;
    // Anything else (absent, or leave on one side only): absent, unpaid.
    return true;
  };

  let unpaidDays = 0;
  let daysCounted = 0;
  let lateCount = 0;
  let presentDays = 0;
  const sandwichDates = [];
  const lastDay = Math.min(daysInMonth, toDay || daysInMonth);
  // Off days paid so far (not sandwiched): unpaid after all when the employee
  // never came in (see "No present day at all" above).
  const paidOffDays = [];
  let everCameIn = false;
  // The dates behind the counts (Low Attendance hover): { date, days, why }.
  const presentDates = [];
  const unpaidDates = [];
  // Half-day leave dates marked Half Day present (HALF_LEAVE_PRESENT_FROM).
  const halfPresentDates = [];
  const unpaid = (date, days, why) => {
    if (days <= 0) return;
    unpaidDays += days;
    unpaidDates.push({ date, days, why });
  };
  const offKind = (date) => (holidayDates.has(date) || attByDate[date]?.status === 'Holiday' ? 'Holiday' : 'Weekly off');
  // (sandwichUnpaid already passes over an HR weekly off: its status is not 'Absent'.)
  const paidSandwichLeave = new Set(sandwichDays.filter((s) => s.paid !== false).map((s) => s.date));
  for (let day = fromDay; day <= lastDay; day++) {
    const d = new Date(year, month, day);
    const date = dateStr(d);
    if (today && date > today) break;
    const rec = attByDate[date];
    const offDay = offDays.includes(d.getDay()) || holidayDates.has(date) || hrWeeklyOff(rec);
    const dayLeaves = leavesOn(date);
    const leave = dayLeaves.find((lr) => !lr.half_day) || null;
    const halves = leave ? [] : dayLeaves.filter((lr) => lr.half_day);
    const halfPaid = Math.min(1, halves.reduce((n, lr) => n + (isPaidLeave(lr, date) ? 0.5 : 0), 0));
    if (date === today && !rec && !offDay && !isPaidLeave(leave, date) && halfPaid < 1) break;
    daysCounted += 1;
    // A weekly off / holiday has no shift, so it is never a late day.
    if (rec?.status === 'Late' && !offDay) lateCount += 1;

    if (emp.join_date && date < emp.join_date) { unpaid(date, 1, 'Before joining'); continue; }
    if (emp.exit_date && date > emp.exit_date) { unpaid(date, 1, 'After exit date'); continue; }
    // Half-day leave, other half worked (Present since 20261031_1): half a
    // day attended, unless they put in a full day's hours.
    const workedHalfOnly = halves.length > 0 && isFullPaidDayStatus(rec?.status)
      && !(Number(rec.total_hours) >= fullDayHours);
    // No punch (or Absent) on a half-day leave date: the other half is
    // marked present (HALF_LEAVE_PRESENT_FROM).
    const markedHalf = !offDay && halves.length > 0 && halfLeaveMarkedPresent(leaves, date, rec);
    if (rec?.status === 'Half Day' || workedHalfOnly || markedHalf) {
      presentDays += 0.5;
      if (markedHalf) halfPresentDates.push(date);
      presentDates.push({ date, days: 0.5, why: markedHalf ? 'Half Day (half-day leave approved)' : workedHalfOnly ? 'Half worked + half-day leave' : 'Half Day' });
    } else if (isFullPaidDayStatus(rec?.status) && rec.status !== 'Comp Off') {
      presentDays += 1;
      presentDates.push({ date, days: 1, why: offDay ? `${rec.status} (worked on ${offKind(date).toLowerCase()})` : rec.status });
    }
    if (cameIn(rec) || markedHalf) everCameIn = true;
    if (offDay) {
      if (sandwichUnpaid(date, rec, leave)) { unpaid(date, 1, `${offKind(date)} – sandwich rule`); sandwichDates.push(date); }
      // An off day charged as leave (sandwich, or inside a paid leave) stays paid.
      else if (sandwichOn && date >= sandwichFrom && !paidSandwichLeave.has(date) && !isPaidLeave(leave, date)
        && !(rec && (rec.status === 'Leave' || hrWeeklyOff(rec)))) paidOffDays.push(date);
      continue;
    }

    if (halves.length) {
      // Half-day leave: the worked half comes from the attendance row.
      const worked = markedHalf ? 0.5
        : !rec || rec.status === 'Leave' ? 0
        : rec.status === 'Half Day' || workedHalfOnly ? 0.5
        : isFullPaidDayStatus(rec.status) ? 1 : 0;
      unpaid(date, 1 - Math.min(1, worked + halfPaid), halfPaid > 0 ? 'Half-day leave, other half not worked' : 'Unpaid half-day leave');
      continue;
    }

    if (!rec) {
      if (!isPaidLeave(leave, date)) unpaid(date, 1, leave ? `${leave.leave_type} (unpaid)` : 'No punch (absent)');
    } else if (rec.status === 'Leave') {
      // A 'Leave' row with no request behind it (HR marked it by hand) is paid.
      if (leave && !isPaidLeave(leave, date)) unpaid(date, 1, `${leave.leave_type} (unpaid)`);
    } else if (rec.status === 'Half Day') {
      // Came in on a day of paid leave (20261024_6): the other half is leave.
      if (!isPaidLeave(leave, date)) unpaid(date, 0.5, 'Half Day (other half)');
    } else if (!isFullPaidDayStatus(rec.status)) {
      // ...and a few punches on a paid leave day never make it unpaid.
      if (!isPaidLeave(leave, date)) unpaid(date, 1, leave ? `${leave.leave_type} (unpaid)` : rec.status);
    }
  }

  // Never came in on any day counted: the weekly offs / holidays are unpaid too.
  const neverPresent = sandwichOn && !everCameIn && daysCounted > 0;
  if (neverPresent) {
    paidOffDays.forEach((date) => unpaid(date, 1, `${offKind(date)} – no present day this month`));
    sandwichDates.push(...paidOffDays);
    sandwichDates.sort();
    unpaidDates.sort((a, b) => a.date.localeCompare(b.date));
  }

  const lateDeduction = settled ? 0 : computeLateDeductionDays(lateCount, tenant);
  return {
    paidDays: Math.max(0, daysCounted - unpaidDays - lateDeduction),
    paidBeforeLate: Math.max(0, daysCounted - unpaidDays),
    presentDays,
    daysCounted,
    unpaidDays,
    lateCount,
    lateDeduction,
    sandwichDates,
    neverPresent,
    presentDates,
    unpaidDates,
    halfPresentDates,
  };
}

/** The days before `fromDate` and after `toDate` rangePaidDays needs loaded:
 * the whole months the range touches plus `edgeDays` either side (for the
 * sandwich rule's neighbours). Returns { from, to } as 'YYYY-MM-DD'. */
export function rangePaidDaysSpan(fromDate, toDate, edgeDays = 3) {
  const [fy, fm] = fromDate.split('-').map(Number);
  const [ty, tm] = toDate.split('-').map(Number);
  return {
    from: dateStr(new Date(fy, fm - 1, 1 - edgeDays)),
    to: dateStr(new Date(ty, tm, edgeDays)),
  };
}

/**
 * Paid days over a date range (Master Report's Attendance Register, Raniwala):
 * calendarPaidDays for each month the range touches, limited to the range's
 * days of it (fromDay / toDay), summed. paidBeforeLate — the attendance
 * figure, before HR's late deduction, as the attendance screens show it.
 * `attByDate` / `holidays` / `leaves` / `sandwichDays` must cover
 * rangePaidDaysSpan(fromDate, toDate, edgeDays), so a neighbour just outside
 * the range is judged on its real attendance.
 */
export function rangePaidDays(args) {
  return rangePaidSummary(args).paidDays;
}

/**
 * rangePaidDays plus `sandwichDates`: the weekly offs / holidays in the range
 * that the sandwich rule or "no present day in the month" made unpaid — the
 * Attendance Register shows them as A, so its cells add up to PAID DAYS
 * (e.g. absent the whole month: every day A, 0 paid).
 */
export function rangePaidSummary({ fromDate, toDate, edgeDays = 3, ...args }) {
  const sandwichDates = [];
  if (!fromDate || !toDate || fromDate > toDate) return { paidDays: 0, sandwichDates };
  let total = 0;
  const [fy, fm] = fromDate.split('-').map(Number);
  const [ty, tm] = toDate.split('-').map(Number);
  // At most 13 months, as the register's own 366-day cap (a mistyped year).
  for (let y = fy, m = fm - 1, n = 0; n < 13 && (y < ty || (y === ty && m <= tm - 1)); n++, m === 11 ? (y++, m = 0) : m++) {
    const first = y === fy && m === fm - 1 ? Number(fromDate.slice(8, 10)) : 1;
    const last = y === ty && m === tm - 1 ? Number(toDate.slice(8, 10)) : null;
    const month = calendarPaidDays({ ...args, year: y, month: m, fromDay: first, toDay: last, edgeDays });
    total += month.paidBeforeLate;
    sandwichDates.push(...month.sandwichDates);
  }
  return { paidDays: total, sandwichDates };
}
