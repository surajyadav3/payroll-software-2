// Unit tests for Raniwala's calendar-month paid days (Run Payroll).
// Run: node --test tests/unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { calendarPaidDays, rangePaidDays, rangePaidSummary, rangePaidDaysSpan, namedLeaveByDate, showsNamedLeave, showsSandwichAbsent, leaveDayLabel } from '../../src/lib/paidDays.js';

// September 2026: 30 days, Sundays on 6/13/20/27, Mondays on 7/14/21/28.
// October 2026: 31 days, Sundays on 4/11/18/25.
const tenant = { weekly_off_days: [0] };
const office = { id: 'office', weekly_off_days: null, holidays_enabled: true };
const emp = (over = {}) => ({ id: 'e1', outlet_id: 'office', join_date: '2024-01-01', ...over });
const pad = (n) => String(n).padStart(2, '0');

/** Attendance for every non-Sunday day of a 2026 month (1-indexed `m`), then `over` on top. */
const worked = (m, over = {}) => {
  const att = {};
  const days = new Date(2026, m, 0).getDate();
  for (let day = 1; day <= days; day++) {
    if (new Date(2026, m - 1, day).getDay() !== 0) att[`2026-${pad(m)}-${pad(day)}`] = { status: 'Present' };
  }
  for (const [date, status] of Object.entries(over)) {
    if (status === null) delete att[date];
    else att[date] = { status };
  }
  return att;
};
const sept = (over = {}) => calendarPaidDays({
  year: 2026, month: 8, emp: emp(), tenant, outlet: office, attByDate: worked(9), today: '2026-10-10', ...over,
});

test('26 worked days in a 30-day month pay 30; in a 31-day month, 31', () => {
  assert.equal(sept().paidDays, 30);
  const oct = calendarPaidDays({
    year: 2026, month: 9, emp: emp(), tenant, outlet: office, attByDate: worked(10), today: '2026-11-05',
  });
  assert.equal(oct.paidDays, 31);
});

test('a working day with no punch, Absent, Mispunch and Pending Approval are unpaid; Half Day loses half', () => {
  const r = sept({ attByDate: worked(9, {
    '2026-09-01': null,
    '2026-09-02': 'Absent',
    '2026-09-03': 'Mispunch',
    '2026-09-04': 'Pending Approval',
    '2026-09-05': 'Half Day',
  }) });
  assert.equal(r.unpaidDays, 4.5);
  assert.equal(r.paidDays, 25.5);
});

test('weekly off is paid whether or not it was worked, and follows the outlet', () => {
  assert.equal(sept({ attByDate: worked(9, { '2026-09-06': 'Half Day' }) }).paidDays, 30);
  // Delhi is off on Monday: the four Mondays are paid, the four Sundays are working days.
  const delhi = { id: 'delhi', weekly_off_days: [1], holidays_enabled: false };
  const r = sept({ emp: emp({ outlet_id: 'delhi' }), outlet: delhi });
  assert.equal(r.unpaidDays, 4);
  assert.equal(r.paidDays, 26);
});

test('an outlet holiday is paid; not for another outlet; holidays off skips only company-wide ones', () => {
  const att = worked(9, { '2026-09-17': null });
  const holidays = [{ date: '2026-09-17', outlet_id: 'office' }];
  const companyWide = [{ date: '2026-09-17', outlet_id: null }];
  const noHolidays = { ...office, holidays_enabled: false };
  assert.equal(sept({ attByDate: att, holidays }).paidDays, 30);
  assert.equal(sept({ attByDate: att, holidays: [{ date: '2026-09-17', outlet_id: 'factory' }] }).paidDays, 29);
  assert.equal(sept({ attByDate: att, holidays: companyWide }).paidDays, 30);
  assert.equal(sept({ attByDate: att, holidays: companyWide, outlet: noHolidays }).paidDays, 29);
  assert.equal(sept({ attByDate: att, holidays, outlet: noHolidays }).paidDays, 30);
});

test('approved paid leave is paid, unpaid leave is not — with or without an attendance row', () => {
  const earned = { start_date: '2026-09-01', end_date: '2026-09-02', leave_type: 'Earned Leave' };
  const unpaid = { start_date: '2026-09-03', end_date: '2026-09-04', leave_type: 'Unpaid Leave' };
  const r = sept({
    attByDate: worked(9, { '2026-09-01': null, '2026-09-02': 'Leave', '2026-09-03': null, '2026-09-04': 'Leave' }),
    leaves: [earned, unpaid],
    unpaidLeaveTypes: ['Unpaid Leave'],
  });
  assert.equal(r.unpaidDays, 2);
  assert.equal(r.paidDays, 28);
  // A 'Leave' row HR set by hand, with no request behind it, is paid.
  assert.equal(sept({ attByDate: worked(9, { '2026-09-08': 'Leave' }) }).paidDays, 30);
});

test('came in on a leave day: scored from the punches, paid leave covers the rest', () => {
  // 20261024_6: 1–4 Sep approved leave, but they punched on each day.
  const earned = { start_date: '2026-09-01', end_date: '2026-09-03', leave_type: 'Earned Leave' };
  const unpaid = { start_date: '2026-09-04', end_date: '2026-09-04', leave_type: 'Unpaid Leave' };
  const r = sept({
    attByDate: worked(9, { '2026-09-01': 'Present', '2026-09-02': 'Half Day', '2026-09-03': 'Absent', '2026-09-04': 'Half Day' }),
    leaves: [earned, unpaid],
    unpaidLeaveTypes: ['Unpaid Leave'],
  });
  // Only the unpaid leave's missing half is lost.
  assert.equal(r.unpaidDays, 0.5);
  assert.equal(r.paidDays, 29.5);
});

test('Earned Leave beyond the balance: its last unpaid_days are unpaid', () => {
  // 5 days, 15–19 Sep (Tue–Sat), balance covered 3: 18 and 19 Sep are Loss of Pay.
  const leave = { start_date: '2026-09-15', end_date: '2026-09-19', leave_type: 'Earned Leave', unpaid_days: 2 };
  const leaveRows = Object.fromEntries([15, 16, 17, 18, 19].map((day) => [`2026-09-${day}`, 'Leave']));
  const r = sept({ attByDate: worked(9, leaveRows), leaves: [leave], unpaidLeaveTypes: ['Unpaid Leave'] });
  assert.equal(r.unpaidDays, 2);
  assert.equal(r.paidDays, 28);
  assert.equal(sept({ attByDate: worked(9, leaveRows), leaves: [{ ...leave, unpaid_days: 0 }] }).paidDays, 30);
});

test('half-day leave: paid half + worked half is a full day; what is missing is unpaid', () => {
  const half = (date, half_day, leave_type = 'Earned Leave') => ({ start_date: date, end_date: date, leave_type, half_day });
  const r = sept({
    attByDate: worked(9, {
      '2026-09-01': 'Half Day',   // worked the other half: paid in full
      '2026-09-02': null,         // never came: half unpaid
      '2026-09-03': 'Half Day',   // unpaid half day: half unpaid
      '2026-09-04': 'Leave',      // both halves approved: whole day of leave
      '2026-09-05': 'Absent',     // came but not long enough: half unpaid
    }),
    leaves: [
      half('2026-09-01', 'first_half'), half('2026-09-02', 'second_half'),
      half('2026-09-03', 'first_half', 'Unpaid Leave'),
      half('2026-09-04', 'first_half'), half('2026-09-04', 'second_half'),
      half('2026-09-05', 'second_half'),
    ],
    unpaidLeaveTypes: ['Unpaid Leave'],
  });
  assert.equal(r.unpaidDays, 1.5);
  assert.equal(r.paidDays, 28.5);
});

test('half-day leave marked Present (20261031_1) is the worked half only, unless a full day was put in', () => {
  const half = (date, leave_type = 'Earned Leave') => ({ start_date: date, end_date: date, leave_type, half_day: 'second_half' });
  const att = worked(9);
  att['2026-09-01'] = { status: 'Present', total_hours: 4.3 };   // paid half day: paid in full
  att['2026-09-02'] = { status: 'Present', total_hours: 4.3 };   // unpaid half day: half unpaid
  att['2026-09-03'] = { status: 'Present', total_hours: 8.6 };   // unpaid half day, full day worked: paid
  const r = sept({
    attByDate: att,
    leaves: [half('2026-09-01'), half('2026-09-02', 'Unpaid Leave'), half('2026-09-03', 'Unpaid Leave')],
    unpaidLeaveTypes: ['Unpaid Leave'],
  });
  assert.equal(r.unpaidDays, 0.5);
  assert.equal(r.paidDays, 29.5);
  assert.equal(r.presentDays, 25);  // 23 full days + 0.5 + 0.5 + 1
});

test('days before joining are unpaid, including weekly offs', () => {
  // Joined Mon 21 Sep: 21–30 Sep is 10 calendar days.
  const r = sept({ emp: emp({ join_date: '2026-09-21' }) });
  assert.equal(r.unpaidDays, 20);
  assert.equal(r.paidDays, 10);
});

test('days after the offboarding exit date are unpaid, including weekly offs', () => {
  // Last day Wed 16 Sep: 1–16 Sep is 16 calendar days; the punches after it don't count.
  const r = sept({ emp: emp({ exit_date: '2026-09-16' }) });
  assert.deepEqual([r.paidDays, r.unpaidDays, r.daysCounted], [16, 14, 30]);
  // Split month: all of part 1, nothing of part 2.
  assert.equal(sept({ emp: emp({ exit_date: '2026-09-16' }), fromDay: 1, toDay: 16 }).paidDays, 16);
  assert.equal(sept({ emp: emp({ exit_date: '2026-09-16' }), fromDay: 17, toDay: 30 }).paidDays, 0);
  // Exit on the month's last day: the full month.
  assert.equal(sept({ emp: emp({ exit_date: '2026-09-30' }) }).paidDays, 30);
});

test('a running month is paid only up to today', () => {
  const att = {};
  for (let day = 1; day <= 9; day++) {
    if (new Date(2026, 9, day).getDay() !== 0) att[`2026-10-${pad(day)}`] = { status: 'Present' };
  }
  att['2026-10-13'] = { status: 'Leave' }; // future leave is not counted yet
  const oct = (today, over = {}) => calendarPaidDays({
    year: 2026, month: 9, emp: emp(), tenant, outlet: office, attByDate: { ...att, ...over }, today,
  });
  // 1–9 Oct: 8 working days present + Sunday the 4th.
  assert.deepEqual([oct('2026-10-09').paidDays, oct('2026-10-09').daysCounted], [9, 9]);
  // Fri 9th not punched yet: still in progress, neither paid nor counted.
  const att8 = oct('2026-10-09', { '2026-10-09': undefined });
  assert.deepEqual([att8.paidDays, att8.daysCounted, att8.unpaidDays], [8, 8, 0]);
  // Thu 8th Absent: counted and unpaid.
  const absent = oct('2026-10-09', { '2026-10-08': { status: 'Absent' } });
  assert.deepEqual([absent.paidDays, absent.daysCounted], [8, 9]);
  // Sun 11th is a weekly off, so it counts with no punch; Sat 10th unpunched is unpaid.
  const sun = oct('2026-10-11');
  assert.deepEqual([sun.paidDays, sun.daysCounted], [10, 11]);
  // Joined 6 Oct: 1–5 Oct are counted and unpaid.
  const joined = calendarPaidDays({ year: 2026, month: 9, emp: emp({ join_date: '2026-10-06' }), tenant, outlet: office, attByDate: att, today: '2026-10-09' });
  assert.deepEqual([joined.paidDays, joined.daysCounted], [4, 9]);
});

test('late-coming ladder comes off the paid days, except in a month settled from the HR sheet', () => {
  const ladder = { ...tenant, late_deduction_enabled: true };
  const lates = (m) => worked(m, Object.fromEntries([1, 2, 3, 5].map((day) => [`2026-${pad(m)}-${pad(day)}`, 'Late'])));
  const oct = calendarPaidDays({
    year: 2026, month: 9, emp: emp(), tenant: ladder, outlet: office, attByDate: lates(10), today: '2026-11-05',
  });
  assert.equal(oct.lateCount, 4);
  assert.equal(oct.lateDeduction, 0.5);
  assert.equal(oct.paidDays, 30.5);

  const sep = sept({ tenant: ladder, attByDate: lates(9) });
  assert.equal(sep.lateCount, 4);
  assert.equal(sep.lateDeduction, 0);
  assert.equal(sep.paidDays, 30);
});

test('a month paid in two runs counts each part on its own days, adding up to the month', () => {
  const absentIn = worked(9, { '2026-09-10': 'Absent', '2026-09-22': 'Absent', '2026-09-23': 'Half Day' });
  const p1 = sept({ attByDate: absentIn, fromDay: 1, toDay: 16 });
  const p2 = sept({ attByDate: absentIn, fromDay: 17, toDay: 30 });
  assert.deepEqual([p1.daysCounted, p1.paidDays], [16, 15]);
  assert.deepEqual([p2.daysCounted, p2.paidDays], [14, 12.5]);
  assert.equal(p1.paidDays + p2.paidDays, sept({ attByDate: absentIn }).paidDays);
  // Joining inside the second part: nothing in the first, the rest of the second.
  const late = calendarPaidDays({ year: 2026, month: 8, emp: emp({ join_date: '2026-09-20' }), tenant, outlet: office, attByDate: worked(9), today: '2026-10-10', fromDay: 1, toDay: 16 });
  assert.equal(late.paidDays, 0);
});

// ── Sandwich rule (20261020_1) ──────────────────────────────────────────────
// October 2026: Thu 1, holiday Fri 2 (Gandhi Jayanti), Sat 3, Sun 4 … Sun 11,
// Mon 12, Tue 13. November 2026 starts on a Sunday.
const sandwichTenant = { weekly_off_days: [0], sandwich_rule_enabled: true, sandwich_rule_from: '2026-10-01' };
const delhi = { id: 'delhi', weekly_off_days: [1], holidays_enabled: false };
const gandhi = [{ date: '2026-10-02', outlet_id: null }];

/** Present on every day of 2026 month `m` that isn't `offWeekday` or a holiday, then `over` on top (null = no row). */
const workedOn = (m, offWeekday, over = {}, holidayDates = ['2026-10-02']) => {
  const att = {};
  const days = new Date(2026, m, 0).getDate();
  for (let day = 1; day <= days; day++) {
    const date = `2026-${pad(m)}-${pad(day)}`;
    if (new Date(2026, m - 1, day).getDay() !== offWeekday && !holidayDates.includes(date)) att[date] = { status: 'Present' };
  }
  for (const [date, status] of Object.entries(over)) {
    if (status === null) delete att[date];
    else att[date] = typeof status === 'string' ? { status } : status;
  }
  return att;
};
const oct = (over = {}) => calendarPaidDays({
  year: 2026, month: 9, emp: emp(), tenant: sandwichTenant, outlet: office, holidays: gandhi,
  attByDate: workedOn(10, 0), today: '2026-11-10', ...over,
});

test('sandwich: absent on both sides of the weekly off makes it unpaid too', () => {
  // Absent Sat 10 (no row) and Mon 12 ('Absent'): Sun 11 is lost as well.
  const r = oct({ attByDate: workedOn(10, 0, { '2026-10-10': null, '2026-10-12': 'Absent' }) });
  assert.equal(r.paidDays, 28);
  assert.deepEqual(r.sandwichDates, ['2026-10-11']);
  // Absent on one side only: the weekly off stays paid.
  assert.equal(oct({ attByDate: workedOn(10, 0, { '2026-10-10': null }) }).paidDays, 30);
});

test('sandwich (user 3 Nov): a holiday between two absences is lost too — 3 absent, not 2', () => {
  const r = oct({ attByDate: workedOn(10, 0, { '2026-10-01': null, '2026-10-03': null }) });
  assert.equal(r.paidDays, 28);
  assert.deepEqual(r.sandwichDates, ['2026-10-02']);
  // A punch on one side keeps the holiday paid.
  assert.equal(oct({ attByDate: workedOn(10, 0, { '2026-10-01': null, '2026-10-03': 'Mispunch' }) }).sandwichDates.length, 0);
});

test('sandwich: the weekly off follows the outlet — Delhi is off Monday', () => {
  // Jaspreet's case: absent Sunday 11 and Tuesday 13, so Monday 12 is unpaid.
  const att = workedOn(10, 1, { '2026-10-11': null, '2026-10-13': null }, []);
  const r = calendarPaidDays({
    year: 2026, month: 9, emp: emp({ outlet_id: 'delhi' }), tenant: sandwichTenant, outlet: delhi,
    holidays: gandhi, attByDate: att, today: '2026-11-10',
  });
  assert.deepEqual(r.sandwichDates, ['2026-10-12']);
  assert.equal(r.paidDays, 28);
});

test('sandwich (user 3 Nov): weekly offs and holidays in one run — both are lost', () => {
  // Holiday on Mon 12 for this outlet: absent Sat 10 + Tue 13 → Sun 11 and Mon 12 unpaid.
  const r = oct({
    holidays: [...gandhi, { date: '2026-10-12', outlet_id: 'office' }],
    attByDate: workedOn(10, 0, { '2026-10-10': null, '2026-10-12': null, '2026-10-13': null }),
  });
  assert.deepEqual(r.sandwichDates, ['2026-10-11', '2026-10-12']);
  assert.equal(r.paidDays, 27);
});

test('no present day in the month (user 3 Nov): weekly offs and holidays are not paid either', () => {
  // Nothing at all in October: 0 paid, not the 5 off days.
  const none = oct({ attByDate: {} });
  assert.equal(none.paidDays, 0);
  assert.equal(none.presentDays, 0);
  assert.equal(none.neverPresent, true);
  // Only approved paid leave Mon 5 – Fri 9: those 5 days are paid, nothing else.
  const leaves = [{ start_date: '2026-10-05', end_date: '2026-10-09', leave_type: 'Earned Leave' }];
  const onLeave = oct({ attByDate: {}, leaves });
  assert.equal(onLeave.paidDays, 5);
  // A weekly off the DB charged as leave (sandwich row, paid) stays paid.
  const leaves2 = [...leaves, { start_date: '2026-10-12', end_date: '2026-10-12', leave_type: 'Earned Leave' }];
  const charged = oct({ attByDate: { '2026-10-11': { status: 'Leave' } }, leaves: leaves2, sandwichDays: [{ date: '2026-10-11', paid: true }] });
  assert.equal(charged.paidDays, 7);
  // Absent rows only (marked by hand / the sweep): still never came in.
  assert.equal(oct({ attByDate: { '2026-10-05': { status: 'Absent' }, '2026-10-06': { status: 'Absent' } } }).paidDays, 0);
  // One punch (a Mispunch on Mon 26): the normal sandwich rule — Sun 25 is
  // next to it, so paid; every other off day has no punch on both sides.
  const once = oct({ attByDate: { '2026-10-26': { status: 'Mispunch' } } });
  assert.equal(once.neverPresent, false);
  assert.equal(once.paidDays, 1);
  // Rule switched off or before its start: weekly offs / holidays stay paid.
  assert.equal(oct({ attByDate: {}, tenant: { ...sandwichTenant, sandwich_rule_enabled: false } }).paidDays, 5);
});

test('sandwich (HR 31 Oct): leave on one side, no punch on the other — the weekly off is absent', () => {
  const att = workedOn(10, 0, { '2026-10-10': 'Leave', '2026-10-12': null });
  const leaves = (type) => [{ start_date: '2026-10-10', end_date: '2026-10-10', leave_type: type }];
  const unpaid = oct({ attByDate: att, leaves: leaves('Unpaid Leave'), unpaidLeaveTypes: ['Unpaid Leave'] });
  assert.deepEqual(unpaid.sandwichDates, ['2026-10-11']);
  assert.equal(unpaid.paidDays, 28);
  // Paid leave Sat, no punch Mon: Sat stays paid leave, Sun + Mon are lost.
  const paid = oct({ attByDate: att, leaves: leaves('Earned Leave'), unpaidLeaveTypes: ['Unpaid Leave'] });
  assert.deepEqual(paid.sandwichDates, ['2026-10-11']);
  assert.equal(paid.paidDays, 29);
});

test('sandwich (HR 31 Oct): any punch on either side keeps the weekly off paid', () => {
  // Half Day / Mispunch / Late: they came in, so no sandwich.
  for (const s of ['Half Day', 'Mispunch', 'Late', { status: 'Absent', total_hours: 2 }]) {
    assert.equal(oct({ attByDate: workedOn(10, 0, { '2026-10-10': s, '2026-10-12': null }) }).sandwichDates.length, 0);
  }
  // Leave Sat but they punched in on the leave day: not a sandwich.
  const leaves = [{ start_date: '2026-10-10', end_date: '2026-10-10', leave_type: 'Earned Leave' }];
  const r = oct({ attByDate: workedOn(10, 0, { '2026-10-10': { status: 'Present', total_hours: 8 }, '2026-10-12': null }), leaves });
  assert.deepEqual(r.sandwichDates, []);
});

test('sandwich: leave on both sides is the DB row — unpaid only when no balance paid it', () => {
  const att = workedOn(10, 0, { '2026-10-10': 'Leave', '2026-10-11': 'Leave', '2026-10-12': 'Leave' });
  const leaves = [
    { start_date: '2026-10-10', end_date: '2026-10-10', leave_type: 'Earned Leave' },
    { start_date: '2026-10-12', end_date: '2026-10-12', leave_type: 'Earned Leave' },
  ];
  assert.equal(oct({ attByDate: att, leaves, sandwichDays: [{ date: '2026-10-11', paid: true }] }).paidDays, 31);
  const lop = oct({ attByDate: att, leaves, sandwichDays: [{ date: '2026-10-11', paid: false }] });
  assert.equal(lop.paidDays, 30);
  assert.deepEqual(lop.sandwichDates, ['2026-10-11']);
});

test('sandwich: not when worked, switched off, before the start date or in a sheet-settled month', () => {
  const absentAround = workedOn(10, 0, { '2026-10-10': null, '2026-10-11': { status: 'Present', total_hours: 6 }, '2026-10-12': null });
  assert.equal(oct({ attByDate: absentAround }).paidDays, 29);
  const both = workedOn(10, 0, { '2026-10-10': null, '2026-10-12': null });
  assert.equal(oct({ attByDate: both, tenant: { ...sandwichTenant, sandwich_rule_enabled: false } }).paidDays, 29);
  assert.equal(oct({ attByDate: both, tenant: { ...sandwichTenant, sandwich_rule_from: '2026-10-15' } }).paidDays, 29);
  // September is closed from HR's sheet.
  const sep = sept({ tenant: { ...sandwichTenant, sandwich_rule_from: null }, attByDate: worked(9, { '2026-09-12': null, '2026-09-14': null }) });
  assert.equal(sep.paidDays, 28);
});

test('sandwich: across the month edge only with the next days loaded, and not before they happen', () => {
  // Sun 1 Nov between absent Sat 31 Oct and absent Mon 2 Nov.
  const att = { ...workedOn(10, 0, { '2026-10-31': null }), ...workedOn(11, 0, { '2026-11-02': null }, []) };
  const nov = (over) => calendarPaidDays({
    year: 2026, month: 10, emp: emp(), tenant: sandwichTenant, outlet: office, attByDate: att, today: '2026-12-05', ...over,
  });
  assert.deepEqual(nov({ edgeDays: 3 }).sandwichDates, ['2026-11-01']);
  assert.deepEqual(nov({}).sandwichDates, []);
  // October run on 2 Nov: Sun 25 between absent Sat 24 and today's Mon 26 —
  // a day not yet over is unknown, so Sunday stays paid for now.
  const running = oct({ attByDate: workedOn(10, 0, { '2026-10-24': null, '2026-10-26': null }), today: '2026-10-26' });
  assert.deepEqual(running.sandwichDates, []);
});

test('Present days count days attended; paidBeforeLate is before the late ladder', () => {
  const late = { late_deduction_enabled: true, late_deduction_tier2_min: 4, late_deduction_tier2_days: 0.5 };
  const r = calendarPaidDays({
    year: 2026, month: 9, emp: emp(), tenant: { ...tenant, ...late }, outlet: office, today: '2026-11-05',
    attByDate: worked(10, { '2026-10-01': 'Late', '2026-10-02': 'Late', '2026-10-03': 'Late', '2026-10-05': 'Late', '2026-10-06': 'Half Day', '2026-10-07': 'Comp Off', '2026-10-08': null }),
  });
  // 27 working days: 1 missing, 1 comp off, 1 half day -> 24.5 present.
  assert.equal(r.presentDays, 24.5);
  assert.equal(r.paidBeforeLate, 29.5);
  assert.equal(r.lateDeduction, 0.5);
  assert.equal(r.paidDays, 29);
});

test('presentDates / unpaidDates list the days behind presentDays / unpaidDays, with the reason', () => {
  const r = oct({ attByDate: workedOn(10, 0, { '2026-10-10': null, '2026-10-12': 'Absent', '2026-10-14': 'Half Day', '2026-10-15': 'Mispunch' }) });
  const sum = (list) => list.reduce((n, x) => n + x.days, 0);
  assert.equal(sum(r.presentDates), r.presentDays);
  assert.equal(sum(r.unpaidDates), r.unpaidDays);
  const why = Object.fromEntries(r.unpaidDates.map((x) => [x.date, x.why]));
  assert.equal(why['2026-10-10'], 'No punch (absent)');
  assert.equal(why['2026-10-11'], 'Weekly off – sandwich rule');
  assert.equal(why['2026-10-12'], 'Absent');
  assert.equal(why['2026-10-14'], 'Half Day (other half)');
  assert.equal(why['2026-10-15'], 'Mispunch');
  // No present day: every off day is listed with that reason.
  const none = oct({ attByDate: {} });
  assert.equal(sum(none.unpaidDates), none.unpaidDays);
  assert.equal(none.presentDates.length, 0);
});

test('sandwich (user 13 Nov): a date HR took out of the rule stays paid — Sunday 8 Nov 2026', () => {
  // Absent Sat 7 and Mon 9 Nov, Sunday 8 between them.
  const run = (t) => calendarPaidDays({
    year: 2026, month: 10, emp: emp(), tenant: t, outlet: office, today: '2026-12-05',
    attByDate: worked(11, { '2026-11-07': null, '2026-11-09': null }),
  });
  const ruled = run(sandwichTenant);
  assert.deepEqual(ruled.sandwichDates, ['2026-11-08']);
  assert.equal(ruled.paidDays, 27);
  const exempt = run({ ...sandwichTenant, sandwich_exempt_dates: ['2026-11-08'] });
  assert.deepEqual(exempt.sandwichDates, []);
  assert.equal(exempt.paidDays, 28);
  // Only that date: Sunday 15 between two absences is still lost.
  const other = calendarPaidDays({
    year: 2026, month: 10, emp: emp(), tenant: { ...sandwichTenant, sandwich_exempt_dates: ['2026-11-08'] }, outlet: office,
    today: '2026-12-05', attByDate: worked(11, { '2026-11-14': null, '2026-11-16': null }),
  });
  assert.deepEqual(other.sandwichDates, ['2026-11-15']);
});

// Master Report's Attendance Register (Raniwala): paid days over any range.
const both = () => ({ ...worked(9), ...worked(10) });
const range = (fromDate, toDate, over = {}) => rangePaidDays({
  fromDate, toDate, emp: emp(), tenant, outlet: office, attByDate: both(), today: '2026-11-10', ...over,
});

test('rangePaidDays: whole months sum to the calendar days, a part month to its own days', () => {
  assert.equal(range('2026-09-01', '2026-10-31'), 61);
  assert.equal(range('2026-09-07', '2026-09-13'), 7); // Mon–Sun, Sunday paid
  assert.equal(range('2026-09-28', '2026-10-04'), 7); // across the month end
});

test('rangePaidDays: an absent day and half of a Half Day come off, as on Run Payroll', () => {
  const att = { ...both(), '2026-09-08': { status: 'Absent' }, '2026-09-09': { status: 'Half Day' } };
  assert.equal(range('2026-09-07', '2026-09-13', { attByDate: att }), 5.5);
  const sep = calendarPaidDays({ year: 2026, month: 8, emp: emp(), tenant, outlet: office, attByDate: att, today: '2026-11-10' });
  assert.equal(range('2026-09-01', '2026-09-30', { attByDate: att }), sep.paidBeforeLate);
});

test('rangePaidDays: stops at today; an empty or reversed range is 0', () => {
  // Sun 1 Nov paid, Mon 2 Nov absent, today (3 Nov, not punched yet) not counted.
  assert.equal(range('2026-11-01', '2026-11-30', { attByDate: {}, today: '2026-11-03' }), 1);
  assert.equal(range('2026-10-05', '2026-10-01'), 0);
  assert.equal(range('', '2026-10-01'), 0);
});

test('rangePaidDaysSpan: the whole months plus the edge days', () => {
  assert.deepEqual(rangePaidDaysSpan('2026-09-07', '2026-10-15', 3), { from: '2026-08-29', to: '2026-11-03' });
});

test('HR weekly off (20261126_6): a weekday HR set as weekly off is paid, not absent, not present', () => {
  // Wed 14 Oct: no punch would be absent; HR's Weekly Off makes it a paid off day.
  const absent = oct({ attByDate: workedOn(10, 0, { '2026-10-14': null }) });
  const off = oct({ attByDate: workedOn(10, 0, { '2026-10-14': 'Weekly Off' }) });
  assert.equal(absent.paidDays, 30);
  assert.equal(off.paidDays, 31);
  assert.equal(off.presentDays, absent.presentDays);
  assert.equal(off.unpaidDates.length, 0);
});

test('HR weekly off is never sandwiched, and counts as an off day for its neighbours', () => {
  // Absent Tue 13 and Thu 15 around HR's Weekly Off on Wed 14: only 13 and 15 are lost.
  const r = oct({ attByDate: workedOn(10, 0, { '2026-10-13': 'Absent', '2026-10-14': 'Weekly Off', '2026-10-15': 'Absent' }) });
  assert.equal(r.paidDays, 29);
  assert.deepEqual(r.sandwichDates, []);
  // Absent Fri 9, HR Weekly Off Sat 10, usual Sunday 11, absent Mon 12: the
  // Sunday's neighbours step over Saturday, so the Sunday is sandwiched.
  const s = oct({ attByDate: workedOn(10, 0, { '2026-10-09': 'Absent', '2026-10-10': 'Weekly Off', '2026-10-12': 'Absent' }) });
  assert.deepEqual(s.sandwichDates, ['2026-10-11']);
  assert.equal(s.paidDays, 28);
});

test('HR holiday (20261128_4): paid like an HR weekly off, never sandwiched, reads as Holiday', () => {
  const absent = oct({ attByDate: workedOn(10, 0, { '2026-10-14': null }) });
  const hol = oct({ attByDate: workedOn(10, 0, { '2026-10-14': 'Holiday' }) });
  assert.equal(absent.paidDays, 30);
  assert.equal(hol.paidDays, 31);
  assert.equal(hol.presentDays, absent.presentDays);
  // Absent on both sides: the HR holiday stays paid.
  const r = oct({ attByDate: workedOn(10, 0, { '2026-10-13': 'Absent', '2026-10-14': 'Holiday', '2026-10-15': 'Absent' }) });
  assert.equal(r.paidDays, 29);
  assert.deepEqual(r.sandwichDates, []);
});

test('rangePaidSummary: never present in the month -> 0 paid, every weekly off / holiday unpaid (exempt dates too)', () => {
  // Abhijit Dutta, Nov 2026: no attendance at all. Sundays 1/8/15/22, Diwali
  // holiday Mon 9 Nov, 8-11 Nov exempt from the sandwich rule.
  const sandwichTenant = {
    weekly_off_days: [0], sandwich_rule_enabled: true, sandwich_rule_from: '2026-10-01',
    sandwich_exempt_dates: ['2026-11-08', '2026-11-09', '2026-11-10', '2026-11-11'],
  };
  const r = rangePaidSummary({
    fromDate: '2026-11-01', toDate: '2026-11-26', emp: emp(), tenant: sandwichTenant, outlet: office,
    attByDate: {}, holidays: [{ date: '2026-11-09', outlet_id: null }], today: '2026-11-27', edgeDays: 3,
  });
  assert.equal(r.paidDays, 0);
  assert.deepEqual(r.sandwichDates, ['2026-11-01', '2026-11-08', '2026-11-09', '2026-11-15', '2026-11-22']);
});

test('from Nov 2026 a half-day leave date with no punch or Absent is a Half Day: other half present, paid in full', () => {
  // November 2026: 30 days, Sundays on 1/8/15/22/29. Thu 12 Nov = Jaishri Dhir (409).
  const half = (date, half_day = 'first_half', leave_type = 'Earned Leave') => ({ start_date: date, end_date: date, leave_type, half_day });
  const att = worked(11, { '2026-11-12': null, '2026-11-13': null, '2026-11-16': null });
  att['2026-11-11'] = { status: 'Absent', total_hours: 0 };
  const r = calendarPaidDays({
    year: 2026, month: 10, emp: emp(), tenant, outlet: office, attByDate: att, today: '2026-12-05',
    leaves: [
      half('2026-11-11', 'second_half'),             // scored Absent: half present
      half('2026-11-12'),                            // no punch: half present
      half('2026-11-13', 'first_half', 'Unpaid Leave'), // unpaid half: the leave half is still lost
      half('2026-11-16'), half('2026-11-16', 'second_half'), // both halves: a day of leave, not present
    ],
    unpaidLeaveTypes: ['Unpaid Leave'],
  });
  assert.equal(r.unpaidDays, 0.5);
  assert.equal(r.paidDays, 29.5);
  assert.equal(r.presentDays, 21 + 1.5);  // 21 full days + three half days
  assert.ok(r.presentDates.some((d) => d.date === '2026-11-12' && d.days === 0.5));
});

test('before Nov 2026 a half-day leave date with no punch keeps its missing half unpaid', () => {
  const r = sept({
    attByDate: worked(9, { '2026-09-02': null }),
    leaves: [{ start_date: '2026-09-02', end_date: '2026-09-02', leave_type: 'Earned Leave', half_day: 'first_half' }],
  });
  assert.equal(r.unpaidDays, 0.5);
});

test('Own Marriage / Misfortune Leave (incl. an Earned Leave HR switched to one): named on its days, paid in full', () => {
  // HR edited an Earned Leave of Tue 17 - Wed 18 Nov to Own Marriage Leave, and Fri 20 Nov to
  // Misfortune Leave: unpaid_days is 0 again (trg_leave_unpaid_days) and the EL went back.
  // 18 Nov's row was left Absent, 20 Nov has no row at all: still paid, never absent.
  const att = worked(11, { '2026-11-17': 'Leave', '2026-11-18': 'Absent', '2026-11-20': null });
  const leaves = [
    { start_date: '2026-11-17', end_date: '2026-11-18', leave_type: 'Own Marriage Leave', half_day: null, unpaid_days: 0 },
    { start_date: '2026-11-20', end_date: '2026-11-20', leave_type: 'Misfortune Leave', half_day: null, unpaid_days: 0 },
  ];
  const r = calendarPaidDays({
    year: 2026, month: 10, emp: emp(), tenant, outlet: office, attByDate: att, today: '2026-12-05',
    leaves, unpaidLeaveTypes: ['Unpaid Leave'],
  });
  assert.equal(r.unpaidDays, 0);
  assert.equal(r.paidDays, 30);

  const byDate = namedLeaveByDate(leaves, '2026-11-01', '2026-11-30', ['Unpaid Leave']);
  assert.deepEqual(byDate, { '2026-11-17': 'Own Marriage Leave', '2026-11-18': 'Own Marriage Leave', '2026-11-20': 'Misfortune Leave' });
  assert.ok(showsNamedLeave(byDate['2026-11-18'], { status: 'Absent', total_hours: 0 }));
  assert.ok(showsNamedLeave(byDate['2026-11-20'], undefined));
  assert.ok(!showsNamedLeave(byDate['2026-11-17'], { status: 'Present', total_hours: 8 })); // came in: punches stand
  assert.deepEqual(namedLeaveByDate([{ ...leaves[0], leave_type: 'Earned Leave' }], '2026-11-01', '2026-11-30'), {});
});

test('Unpaid Leave days (unpaid type, or Earned Leave past its balance) are named "Unpaid Leave" and not paid', () => {
  const ul = { start_date: '2026-11-17', end_date: '2026-11-17', leave_type: 'Unpaid Leave', half_day: null };
  const el = { start_date: '2026-11-19', end_date: '2026-11-21', leave_type: 'Earned Leave', half_day: null, unpaid_days: 2 };
  assert.equal(leaveDayLabel(ul, '2026-11-17', ['Unpaid Leave']), 'Unpaid Leave');
  assert.equal(leaveDayLabel(el, '2026-11-19', ['Unpaid Leave']), null);           // covered by the balance
  assert.equal(leaveDayLabel(el, '2026-11-20', ['Unpaid Leave']), 'Unpaid Leave'); // LOP tail
  const att = worked(11, { '2026-11-17': 'Leave', '2026-11-19': 'Leave', '2026-11-20': 'Leave', '2026-11-21': 'Leave' });
  const r = calendarPaidDays({
    year: 2026, month: 10, emp: emp(), tenant, outlet: office, attByDate: att, today: '2026-12-05',
    leaves: [ul, el], unpaidLeaveTypes: ['Unpaid Leave'],
  });
  assert.equal(r.unpaidDays, 3);
  assert.equal(r.paidDays, 27);
});

test('sandwich: a weekly off inside an Unpaid Leave, or between two unpaid leaves, is unpaid and shown Absent', () => {
  const sandwichTenant = { ...tenant, sandwich_rule_enabled: true, sandwich_rule_from: '2026-10-20' };
  // Unpaid Leave Sat 14 - Mon 16 Nov: the DB marks Sun 15 'Leave' too.
  const ul = { start_date: '2026-11-14', end_date: '2026-11-16', leave_type: 'Unpaid Leave', half_day: null };
  const att = worked(11, { '2026-11-14': 'Leave', '2026-11-15': 'Leave', '2026-11-16': 'Leave' });
  const r = calendarPaidDays({
    year: 2026, month: 10, emp: emp(), tenant: sandwichTenant, outlet: office, attByDate: att, today: '2026-12-05',
    leaves: [ul], unpaidLeaveTypes: ['Unpaid Leave'], edgeDays: 3,
  });
  assert.equal(r.unpaidDays, 3);
  assert.deepEqual(r.sandwichDates, ['2026-11-15']);
  assert.ok(showsSandwichAbsent(new Set(r.sandwichDates), '2026-11-15', att['2026-11-15']));
  // Earned Leave over the same days: the Sunday is leave, paid.
  const paid = calendarPaidDays({
    year: 2026, month: 10, emp: emp(), tenant: sandwichTenant, outlet: office, attByDate: att, today: '2026-12-05',
    leaves: [{ ...ul, leave_type: 'Earned Leave' }], unpaidLeaveTypes: ['Unpaid Leave'], edgeDays: 3,
  });
  assert.equal(paid.unpaidDays, 0);
  // Came in on the Saturday: the Sunday is paid (punches first).
  const cameIn = calendarPaidDays({
    year: 2026, month: 10, emp: emp(), tenant: sandwichTenant, outlet: office,
    attByDate: { ...att, '2026-11-14': { status: 'Present', total_hours: 9 } }, today: '2026-12-05',
    leaves: [{ ...ul, start_date: '2026-11-15' }], unpaidLeaveTypes: ['Unpaid Leave'], edgeDays: 3,
  });
  assert.deepEqual(cameIn.sandwichDates, []);
});
