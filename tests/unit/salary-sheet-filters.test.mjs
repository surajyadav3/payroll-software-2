// Unit tests for the Salary Sheet review filters (lib/salarySheetFilters).
// Run: node --test tests/unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseColumnFilter, applySheetFilters, toggleQuickFilter, quickFilterMatches, numericColumns, filterLabel,
} from '../../src/lib/salarySheetFilters.js';

const L = (id, rec = {}, extra = {}) => ({
  id, name: id, leaver: false, emp: { ifsc_code: 'HDFC0001', join_date: '2025-01-01' },
  record: {
    'MONTH DAYS': 30, 'PAID DAYS': 30, 'PRESENT DAYS': 26, 'LATE DEDUCTION DAYS': 0, 'BANK NAME': 'HDFC Bank', 'BANK ACCOUNT NO': `A-${id}`,
    'PF (Y/N)': 'Y', 'ESIC (Y/N)': 'Y', 'PF WAGE': 15000, UAN: 'U', 'ESIC NO': 'E', 'PF REASON': 'Compulsory — Basic ₹25,000 or less',
    'ARREAR / INCENTIVE (+)': 0, 'ARREAR DEDUCTION': 0, 'ADVANCE DEDUCTED': 0, TDS: 0, RETENTION: 0, 'NET PAY': 18000, CTC: '',
    ...rec,
  },
  ...extra,
});
const ctx = { lowPaid: 20, lowPresent: 15, monthStart: '2026-11-01', monthEnd: '2026-11-30' };
const ids = (list) => list.map((l) => l.id);

test('number boxes: <, >, =, !=, ranges, blank; unreadable text is false', () => {
  const t = (e) => parseColumnFilter(e, true);
  assert.equal(t(''), null);
  assert.equal(t('<20')(19.5), true);
  assert.equal(t('<20')(20), false);
  assert.equal(t('>=5')(5), true);
  assert.equal(t('0')(0), true);
  assert.equal(t('=0')(1), false);
  assert.equal(t('!=0')(3), true);
  assert.equal(t('10-20')(15), true);
  assert.equal(t('20-10')(21), false);
  assert.equal(t('₹15,000')(15000), true);
  assert.equal(t('<20')(''), false); // a blank cell is not a number
  assert.equal(t('blank')(''), true);
  assert.equal(t('!blank')(0), true);
  assert.equal(t('abc'), false);
});

test('text boxes: contains, =exact, !not, any case', () => {
  const t = (e) => parseColumnFilter(e, false);
  assert.equal(t('hdfc')('HDFC Bank'), true);
  assert.equal(t('=y')('Y'), true);
  assert.equal(t('=y')('Yes'), false);
  assert.equal(t('!hdfc')('SBI'), true);
  assert.equal(t('!hdfc')('HDFC'), false);
});

test('quick filters: days, PF / ESIC combinations, arrear, bank, inactive', () => {
  const lines = [
    L('full'),
    L('low', { 'PAID DAYS': 12, 'PRESENT DAYS': 10 }),
    L('pfonly', { 'ESIC (Y/N)': 'N' }),
    L('esiconly', { 'PF (Y/N)': 'N', 'PF WAGE': 0 }),
    L('none', { 'PF (Y/N)': 'N', 'ESIC (Y/N)': 'N', 'BANK NAME': 'SBI', 'PF WAGE': 0 }, { emp: { ifsc_code: 'SBIN0001' } }),
    L('arrear', { 'ARREAR / INCENTIVE (+)': 500, 'BANK ACCOUNT NO': '' }),
    L('left', { 'PAID DAYS': 18 }, { leaver: true }),
  ];
  const only = (id) => ids(lines.filter((l) => quickFilterMatches(l, id, ctx)));
  assert.deepEqual(only('low-paid'), ['low', 'left']);
  assert.deepEqual(only('low-present'), ['low']);
  assert.deepEqual(only('pf-esic'), ['full', 'low', 'arrear', 'left']);
  assert.deepEqual(only('pf-only'), ['pfonly']);
  assert.deepEqual(only('esic-only'), ['esiconly']);
  assert.deepEqual(only('neither'), ['none']);
  assert.deepEqual(only('arrear'), ['arrear']);
  assert.deepEqual(only('other-bank'), ['none']);
  assert.deepEqual(only('no-bank'), ['arrear']);
  assert.deepEqual(only('inactive'), ['left']);
  assert.equal(filterLabel('low-paid', ctx), 'Paid days below 20');
  // Filters together: AND.
  assert.deepEqual(ids(applySheetFilters(lines, { quick: ['active', 'low-paid'], ctx })), ['low']);
});

test('one filter at a time in an exclusive group; any number elsewhere', () => {
  let q = toggleQuickFilter([], 'active');
  q = toggleQuickFilter(q, 'inactive');
  assert.deepEqual(q, ['inactive']);
  q = toggleQuickFilter(q, 'arrear');
  q = toggleQuickFilter(q, 'tds');
  assert.deepEqual(q, ['inactive', 'arrear', 'tds']);
  assert.deepEqual(toggleQuickFilter(q, 'arrear'), ['inactive', 'tds']);
});

test('column boxes with quick filters, and sorting (blanks last)', () => {
  const lines = [L('a', { 'NET PAY': 900 }), L('b', { 'NET PAY': 300 }), L('c', { 'NET PAY': 600, CTC: 25000 })];
  const numeric = numericColumns(lines, ['NET PAY', 'CTC', 'PF (Y/N)', 'UAN']);
  assert.deepEqual([...numeric].sort(), ['CTC', 'NET PAY']);
  assert.deepEqual(ids(applySheetFilters(lines, { columns: { 'NET PAY': '>500' }, numeric })), ['a', 'c']);
  assert.deepEqual(ids(applySheetFilters(lines, { sort: { key: 'NET PAY', dir: 1 } })), ['b', 'c', 'a']);
  assert.deepEqual(ids(applySheetFilters(lines, { sort: { key: 'NET PAY', dir: -1 } })), ['a', 'c', 'b']);
  assert.deepEqual(ids(applySheetFilters(lines, { sort: { key: 'CTC', dir: -1 } })), ['c', 'a', 'b']);
  // A box that cannot be read hides nothing.
  assert.equal(applySheetFilters(lines, { columns: { 'NET PAY': 'abc' }, numeric }).length, 3);
});

test('every check view names real salary sheet columns', async () => {
  const { CHECK_VIEWS } = await import('../../src/lib/salarySheetFilters.js');
  const { salarySheetRecord } = await import('../../src/lib/raniwalaSheetFormulas.js');
  const sheetCols = new Set(Object.keys(salarySheetRecord({ name: 'A', d: {} }, {})));
  for (const v of CHECK_VIEWS) {
    for (const k of v.keys || []) assert.ok(sheetCols.has(k), `${v.id}: ${k}`);
  }
  assert.equal(CHECK_VIEWS[0].keys, null);
});
