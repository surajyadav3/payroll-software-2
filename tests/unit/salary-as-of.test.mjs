// Unit tests for the salary in force for a payroll month (Raniwala).
// Run: node --test tests/unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { salaryAsOf, salaryMapAsOf } from '../../src/lib/salaryAsOf.js';

const rev = (over) => ({ gross: 0, ctc: null, actual_gross: null, prev_gross: null, prev_ctc: null, prev_actual_gross: null, effective_from: null, ...over });
const OCT_END = '2026-10-31';
const SEP_END = '2026-09-30';
const NOV_END = '2026-11-30';

// EMP 71 on the live DB: Sept sheet import (eff 1 Sep), then on 31 Oct an
// increment effective from 1 Oct.
const emp71 = [
  rev({ gross: 104000, ctc: 104000, effective_from: '2026-09-01', changed_at: '2026-10-14T06:00:00Z' }),
  rev({ gross: 122500, ctc: 122500, prev_gross: 104000, prev_ctc: 104000, effective_from: '2026-10-01', changed_at: '2026-10-31T08:37:31Z' }),
];
const current71 = { gross: 122500, ctc: 122500, actual_gross: null };

test('increment entered today effective from 1 Oct pays October at the new salary', () => {
  assert.deepEqual(salaryAsOf(emp71, current71, OCT_END), { gross: 122500, ctc: 122500, actual_gross: null });
});

test('the month before the increment keeps the old salary', () => {
  assert.deepEqual(salaryAsOf(emp71, current71, SEP_END), { gross: 104000, ctc: 104000, actual_gross: null });
});

test('an increment effective from next month does not touch this month', () => {
  const revs = [
    rev({ gross: 20000, ctc: 22438, effective_from: '2026-09-01', changed_at: '2026-10-14T06:00:00Z' }),
    rev({ gross: 25000, ctc: 28000, prev_gross: 20000, prev_ctc: 22438, effective_from: '2026-11-01', changed_at: '2026-10-25T06:00:00Z' }),
  ];
  const current = { gross: 25000, ctc: 28000, actual_gross: null };
  assert.equal(salaryAsOf(revs, current, OCT_END).gross, 20000);
  assert.equal(salaryAsOf(revs, current, NOV_END).gross, 25000);
});

test('the effective date decides, not the day it was entered', () => {
  // Saved 25 Oct: increment from 1 Dec. Saved 28 Oct: increment from 1 Nov.
  const revs = [
    rev({ gross: 20000, effective_from: '2026-09-01', changed_at: '2026-10-14T06:00:00Z' }),
    rev({ gross: 26000, prev_gross: 20000, effective_from: '2026-12-01', changed_at: '2026-10-25T06:00:00Z' }),
    rev({ gross: 23000, prev_gross: 26000, effective_from: '2026-11-01', changed_at: '2026-10-28T06:00:00Z' }),
  ];
  assert.equal(salaryAsOf(revs, null, OCT_END).gross, 20000);
  assert.equal(salaryAsOf(revs, null, NOV_END).gross, 23000);
  assert.equal(salaryAsOf(revs, null, '2026-12-31').gross, 26000);
});

test('same effective date: the one saved last wins', () => {
  const revs = [
    rev({ gross: 30000, effective_from: '2026-10-01', changed_at: '2026-10-20T06:00:00Z' }),
    rev({ gross: 35000, effective_from: '2026-10-01', changed_at: '2026-10-31T06:00:00Z' }),
  ];
  assert.equal(salaryAsOf(revs, null, OCT_END).gross, 35000);
});

test('an edit without a date corrects the salary on record, from its effective date', () => {
  // EMP 286 on the live DB: Sept sheet, two undated edits on 24 Oct, then an
  // increment effective 1 Oct (CTC 25,000 -> 26,000).
  const revs = [
    rev({ gross: 22284, ctc: 25000, effective_from: '2026-09-17', changed_at: '2026-10-14T06:00:00Z' }),
    rev({ gross: 26000, ctc: 25000, prev_gross: 22284, changed_at: '2026-10-24T09:05:41Z' }),
    rev({ gross: 22284, ctc: 25000, prev_gross: 26000, changed_at: '2026-10-24T09:36:57Z' }),
    rev({ gross: 22284, ctc: 26000, prev_gross: 22284, effective_from: '2026-10-01', changed_at: '2026-10-24T09:37:25Z' }),
  ];
  assert.deepEqual(salaryAsOf(revs, null, OCT_END), { gross: 22284, ctc: 26000, actual_gross: null });
  assert.deepEqual(salaryAsOf(revs, null, SEP_END), { gross: 22284, ctc: 25000, actual_gross: null });
  // An undated edit after a future increment corrects that increment only.
  const later = [
    rev({ gross: 20000, effective_from: '2026-09-01', changed_at: '2026-10-14T06:00:00Z' }),
    rev({ gross: 25000, prev_gross: 20000, effective_from: '2026-11-01', changed_at: '2026-10-25T06:00:00Z' }),
    rev({ gross: 24000, prev_gross: 25000, changed_at: '2026-10-28T06:00:00Z' }),
  ];
  assert.equal(salaryAsOf(later, null, OCT_END).gross, 20000);
  assert.equal(salaryAsOf(later, null, NOV_END).gross, 24000);
});

test('an increment saved for next month waits: this month and edits made meanwhile stay on the current salary', () => {
  // 12 Nov: increment from 1 Dec (pending, employee_salaries untouched).
  // 20 Nov: HR corrects the CTC on the employee form (no date).
  const current = { gross: 20000, ctc: 22000, actual_gross: null };
  const revs = [
    rev({ gross: 20000, ctc: 21000, effective_from: '2026-09-01', changed_at: '2026-10-14T06:00:00Z' }),
    rev({ gross: 25000, ctc: 28000, prev_gross: 20000, prev_ctc: 21000, effective_from: '2026-12-01', changed_at: '2026-11-12T06:00:00Z', pending: true }),
    rev({ gross: 20000, ctc: 22000, prev_gross: 20000, prev_ctc: 21000, changed_at: '2026-11-20T06:00:00Z' }),
  ];
  assert.deepEqual(salaryAsOf(revs, current, NOV_END), { gross: 20000, ctc: 22000, actual_gross: null });
  assert.deepEqual(salaryAsOf(revs, current, '2026-12-31'), { gross: 25000, ctc: 28000, actual_gross: null });
  // The same once December has started and the change has been applied.
  const applied = revs.map((r) => (r.pending ? { ...r, pending: false, applied_at: '2026-11-30T18:35:00Z' } : r));
  assert.equal(salaryAsOf(applied, { gross: 25000, ctc: 28000 }, NOV_END).ctc, 22000);
  assert.equal(salaryAsOf(applied, { gross: 25000, ctc: 28000 }, '2026-12-31').gross, 25000);
  // An undated edit after it is applied corrects the new salary.
  const after = [...applied, rev({ gross: 25500, ctc: 28000, prev_gross: 25000, changed_at: '2026-12-05T06:00:00Z' })];
  assert.equal(salaryAsOf(after, null, NOV_END).gross, 20000);
  assert.equal(salaryAsOf(after, null, '2026-12-31').gross, 25500);
});

test('before every change: the figures from before the first change, else the current row', () => {
  const revs = [rev({ gross: 26000, ctc: 28000, prev_gross: 22000, prev_ctc: 25000, effective_from: '2026-11-01', changed_at: '2026-10-25T06:00:00Z' })];
  assert.deepEqual(salaryAsOf(revs, { gross: 26000 }, OCT_END), { gross: 22000, ctc: 25000, actual_gross: null });
  assert.deepEqual(salaryAsOf([], { gross: 18000, ctc: 20000, actual_gross: 15000 }, OCT_END), { gross: 18000, ctc: 20000, actual_gross: 15000 });
});

test('salaryMapAsOf sets gross, CTC, actual gross and the Gross Advance for the month', () => {
  const map = { e1: { profile_id: 'e1', gross: 40000, ctc: 45000, actual_gross: 30000, gross_advance: 10000 } };
  const hist = [
    rev({ profile_id: 'e1', gross: 33500, ctc: 30800, actual_gross: 30800, effective_from: '2026-09-01', changed_at: '2026-10-14T06:00:00Z' }),
    rev({ profile_id: 'e1', gross: 40000, ctc: 45000, actual_gross: 30000, effective_from: '2026-11-01', changed_at: '2026-10-30T06:00:00Z' }),
  ];
  const oct = salaryMapAsOf(map, hist, OCT_END).e1;
  assert.equal(oct.gross, 33500);
  assert.equal(oct.ctc, 30800);
  assert.equal(oct.actual_gross, 30800);
  assert.equal(oct.gross_advance, 2700);
  assert.equal(salaryMapAsOf(map, hist, NOV_END).e1.gross, 40000);
});
