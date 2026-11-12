// Unit tests for the increment list + month-wise salary (Raniwala).
// Run: node --test tests/unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { salaryTimeline, salarySteps, salaryByMonth, workAnniversaries, monthsBetween } from '../../src/lib/salaryIncrements.js';
import { salaryAsOf } from '../../src/lib/salaryAsOf.js';

const rev = (over) => ({ gross: 0, ctc: null, actual_gross: null, prev_gross: null, prev_ctc: null, prev_actual_gross: null, effective_from: null, source: '', ...over });

// EMP 71: Sept sheet (eff 1 Sep), then on 31 Oct an increment effective 1 Oct.
const emp71 = [
  rev({ gross: 104000, ctc: 104000, effective_from: '2026-09-01', changed_at: '2026-10-14T06:00:00Z', source: 'HR salary sheet Sep 2026' }),
  rev({ gross: 122500, ctc: 122500, prev_gross: 104000, prev_ctc: 104000, effective_from: '2026-10-01', changed_at: '2026-10-31T08:37:31Z', source: 'increment' }),
];

test('an increment is listed with its effective date, old and new salary', () => {
  const steps = salarySteps(emp71);
  assert.equal(steps.length, 1);
  const s = steps[0];
  assert.equal(s.kind, 'increment');
  assert.equal(s.effective, '2026-10-01');
  assert.equal(s.from.gross, 104000);
  assert.equal(s.to.gross, 122500);
  assert.equal(s.amount, 18500);
  assert.equal(s.percent.toFixed(1), '17.8');
  assert.equal(s.source, 'increment');
});

test('month-wise: old salary in September, new from October, flat after', () => {
  const rows = salaryByMonth(emp71, '2026-11');
  assert.deepEqual(rows.map((r) => [r.ym, r.gross]), [['2026-09', 104000], ['2026-10', 122500], ['2026-11', 122500]]);
  assert.equal(rows[0].change, null);
  assert.equal(rows[1].change.kind, 'increment');
  assert.equal(rows[1].change.amount, 18500);
  assert.equal(rows[1].change.from.gross, 104000);
  assert.equal(rows[2].change, null);
});

test('month-wise figures are the ones payroll uses for that month', () => {
  const current = { gross: 122500, ctc: 122500, actual_gross: null };
  salaryByMonth(emp71, '2026-11').forEach((r) => {
    const end = `${r.ym}-${r.ym === '2026-10' ? '31' : '30'}`;
    assert.equal(r.gross, Number(salaryAsOf(emp71, current, end).gross));
  });
});

// EMP 286: a wrong save and its undo on the same day, then the real increment
// (CTC only). The two corrections must not show as an increment and a cut.
const emp286 = [
  rev({ gross: 22502, ctc: 25000, effective_from: '2026-09-01', changed_at: '2026-10-14T06:00:00Z' }),
  rev({ gross: 22284, ctc: 25000, prev_gross: 22502, prev_ctc: 25000, effective_from: '2026-09-17', changed_at: '2026-10-14T06:01:00Z' }),
  rev({ gross: 26000, ctc: 25000, prev_gross: 22284, prev_ctc: 25000, changed_at: '2026-10-24T05:00:00Z', source: 'employee profile' }),
  rev({ gross: 22284, ctc: 25000, prev_gross: 26000, prev_ctc: 25000, changed_at: '2026-10-24T05:10:00Z', source: 'employee form' }),
  rev({ gross: 22284, ctc: 26000, prev_gross: 22284, prev_ctc: 25000, effective_from: '2026-10-01', changed_at: '2026-10-24T05:20:00Z', source: 'increment' }),
];

test('corrections saved for the same effective date fold into one salary', () => {
  const steps = salarySteps(emp286);
  assert.deepEqual(steps.map((s) => [s.kind, s.effective]), [['decrease', '2026-09-17'], ['increment', '2026-10-01']]);
  const inc = steps[1];
  assert.equal(inc.amount, 0);
  assert.equal(inc.ctcAmount, 1000);
});

test('a raise typed on the employee form with no date counts from the salary it corrects', () => {
  const revs = [
    rev({ gross: 27632, ctc: 31000, effective_from: '2026-09-17', prev_gross: 29108, prev_ctc: 31000, changed_at: '2026-10-14T06:00:00Z' }),
    rev({ gross: 31000, ctc: 34023, prev_gross: 27632, prev_ctc: 31000, changed_at: '2026-11-03T06:00:00Z', source: 'employee form' }),
  ];
  const steps = salarySteps(revs);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].kind, 'increment');
  assert.equal(steps[0].effective, '2026-09-17');
  assert.equal(steps[0].from.gross, 29108);
  assert.equal(steps[0].to.gross, 31000);
  assert.equal(steps[0].source, 'employee form');
});

test('EMP 778: sheet rows saved together, then a form raise — it corrects the 17 Sep salary', () => {
  const revs = [
    rev({ gross: 27632, ctc: 31000, prev_gross: 29108, prev_ctc: 31000, effective_from: '2026-09-17', changed_at: '2026-10-14T10:54:00Z', id: 'b' }),
    rev({ gross: 29108, ctc: 31000, effective_from: '2026-09-01', changed_at: '2026-10-14T10:54:00Z', id: 'a' }),
    rev({ gross: 31000, ctc: 34023, prev_gross: 27632, prev_ctc: 31000, changed_at: '2026-11-03T04:27:00Z', source: 'employee form' }),
  ];
  assert.equal(salaryAsOf(revs, null, '2026-10-31').gross, 31000);
  assert.equal(salaryAsOf(revs, null, '2026-11-30').gross, 31000);
  const steps = salarySteps(revs);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].effective, '2026-09-17');
  assert.equal(steps[0].from.gross, 29108);
  assert.equal(steps[0].to.gross, 31000);
});

test('the figures before the first change are the opening salary', () => {
  const revs = [rev({ gross: 43200, ctc: 43200, prev_gross: 36000, prev_ctc: 36000, effective_from: '2026-10-01', changed_at: '2026-10-31T06:00:00Z', source: 'increment' })];
  assert.equal(salaryTimeline(revs).length, 2);
  const rows = salaryByMonth(revs, '2026-11');
  assert.deepEqual(rows.map((r) => [r.ym, r.gross]), [['2026-09', 36000], ['2026-10', 43200], ['2026-11', 43200]]);
});

test('a first salary entry is not an increment, nor is a rupee of rounding', () => {
  assert.equal(salarySteps([rev({ gross: 30000, ctc: 33000, effective_from: '2026-10-23', changed_at: '2026-10-23T06:00:00Z', source: 'new employee' })]).length, 0);
  assert.equal(salarySteps([
    rev({ gross: 50000, ctc: 50000, effective_from: '2026-09-01', changed_at: '2026-10-14T06:00:00Z' }),
    rev({ gross: 50001, ctc: 50000, prev_gross: 50000, prev_ctc: 50000, effective_from: '2026-09-17', changed_at: '2026-10-14T06:01:00Z' }),
  ]).length, 0);
});

test('actual-gross staff are compared on the actual gross, not the structure gross', () => {
  // Moved onto the 33,500 structure with the same 30,000 actually paid.
  const moved = [
    rev({ gross: 30000, effective_from: '2026-09-01', changed_at: '2026-10-14T06:00:00Z' }),
    rev({ gross: 33500, ctc: 30000, actual_gross: 30000, prev_gross: 30000, effective_from: '2026-09-17', changed_at: '2026-10-14T06:01:00Z' }),
  ];
  assert.equal(salarySteps(moved).length, 0);
  const raised = [...moved, rev({ gross: 33500, ctc: 32000, actual_gross: 32000, prev_gross: 33500, prev_ctc: 30000, prev_actual_gross: 30000, effective_from: '2026-11-01', changed_at: '2026-11-05T06:00:00Z', source: 'increment' })];
  const steps = salarySteps(raised);
  assert.equal(steps.length, 1);
  assert.equal(steps[0].amount, 2000);
});

test('a change effective mid-month shows on that month', () => {
  const rows = salaryByMonth(emp286, '2026-10');
  assert.deepEqual(rows.map((r) => [r.ym, r.gross, r.ctc]), [['2026-09', 22284, 25000], ['2026-10', 22284, 26000]]);
  assert.equal(rows[1].change.ctcAmount, 1000);
});

test('work anniversaries: joined in that month of an earlier year, with years completed', () => {
  const people = [
    { id: 1, first_name: 'B', join_date: '2020-11-20' },
    { id: 2, first_name: 'A', join_date: '2024-11-03' },
    { id: 3, first_name: 'C', join_date: '2026-11-01' }, // joined this year: no anniversary
    { id: 4, first_name: 'D', join_date: '2023-10-31' },
    { id: 5, first_name: 'E', join_date: null },
    { id: 6, first_name: 'F', join_date: '2024-02-29' },
  ];
  assert.deepEqual(workAnniversaries(people, '2026-11').map((a) => [a.emp.id, a.date, a.years]), [[2, '2026-11-03', 2], [1, '2026-11-20', 6]]);
  assert.deepEqual(workAnniversaries(people, '2027-02').map((a) => [a.emp.id, a.date]), [[6, '2027-02-28']]);
  assert.equal(monthsBetween('2026-10-01', '2026-11-12'), 1);
  assert.equal(monthsBetween('2025-11-01', '2026-11-30'), 12);
});

test('month-wise does not go back to the join date of a new employee', () => {
  const joinedLongAgo = [rev({ gross: 30000, ctc: 33000, effective_from: '2000-04-01', changed_at: '2026-10-23T06:00:00Z', source: 'new employee' })];
  assert.deepEqual(salaryByMonth(joinedLongAgo, '2026-11').map((r) => r.ym), ['2026-09', '2026-10', '2026-11']);
  const thenRaised = [...joinedLongAgo, rev({ gross: 33000, ctc: 36000, prev_gross: 30000, prev_ctc: 33000, effective_from: '2026-11-01', changed_at: '2026-11-05T06:00:00Z', source: 'increment' })];
  assert.deepEqual(salaryByMonth(thenRaised, '2026-11').map((r) => [r.ym, r.gross]), [['2026-10', 30000], ['2026-11', 33000]]);
});

test('no history → nothing', () => {
  assert.deepEqual(salarySteps([]), []);
  assert.deepEqual(salaryByMonth(null, '2026-11'), []);
});
