// Unit tests for the Salary Sheet review checks (lib/salarySheetReview).
// Run: node --test tests/unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { reviewAnomalies, anomalyCounts, worstLevel } from '../../src/lib/salarySheetReview.js';

const record = (over = {}) => ({
  'EMP CODE': 'R001', 'EMPLOYEE NAME': 'A', 'BANK NAME': 'HDFC', 'BANK ACCOUNT NO': '111',
  'GROSS SALARY': 20000, 'MONTH DAYS': 30, 'PRESENT DAYS': 26, 'PAID DAYS': 30, 'LATE DEDUCTION DAYS': 0,
  'PF EMPLOYEE': 0, 'ESIC EMPLOYEE': 0, 'NET PAY': 18000, ...over,
});
const line = (id, over = {}, extra = {}) => ({
  id, name: id, leaver: false, record: record({ 'BANK ACCOUNT NO': `ACC-${id}`, ...over }), emp: { ifsc_code: 'HDFC0001', pf_number: 'UAN1', esic_number: 'E1' }, pay: null, ...extra,
});
const codes = (out, id) => (out[id] || []).map((f) => f.code).sort();

test('a clean line has no findings', () => {
  assert.deepEqual(reviewAnomalies([line('a')]), {});
});

test('errors: no gross, negative net, paid days over month days', () => {
  const out = reviewAnomalies([line('a', { 'GROSS SALARY': 1, 'NET PAY': -50, 'PAID DAYS': 31 })]);
  assert.deepEqual(codes(out, 'a'), ['days-over', 'negative-net', 'no-gross']);
  assert.equal(worstLevel(out.a), 'error');
});

test('bank: missing account, missing IFSC, shared account', () => {
  const out = reviewAnomalies([
    line('a', { 'BANK ACCOUNT NO': '' }),
    line('b', {}, { emp: { ifsc_code: '', pf_number: 'x', esic_number: 'y' } }),
    line('c', { 'BANK ACCOUNT NO': '22 2' }),
    line('d', { 'BANK ACCOUNT NO': '222' }),
  ]);
  assert.deepEqual(codes(out, 'a'), ['no-bank']);
  assert.deepEqual(codes(out, 'b'), ['no-ifsc']);
  assert.deepEqual(codes(out, 'c'), ['dup-bank']);
  assert.match(out.d[0].text, /c/);
});

test('days: none paid (not for a leaver), paid with no attendance', () => {
  const out = reviewAnomalies([
    line('a', { 'PAID DAYS': 0, 'NET PAY': 0 }),
    line('b', { 'PAID DAYS': 0, 'NET PAY': 0 }, { leaver: true }),
    line('c', { 'PRESENT DAYS': 0 }),
    line('d', { 'PRESENT DAYS': '' }),
  ]);
  assert.deepEqual(codes(out, 'a'), ['no-days']);
  assert.equal(out.b, undefined);
  assert.deepEqual(codes(out, 'c'), ['no-attendance']);
  assert.equal(out.d, undefined);
});

test('statutory: PF without UAN, ESIC without number', () => {
  const out = reviewAnomalies([line('a', { 'PF EMPLOYEE': 1200, 'ESIC EMPLOYEE': 90 }, { emp: { ifsc_code: 'X', pf_number: '', esic_number: ' ' } })]);
  assert.deepEqual(codes(out, 'a'), ['no-esic-no', 'no-uan']);
});

test('net pay far from last month is a warning; within 25% is not', () => {
  const out = reviewAnomalies([line('a', { 'NET PAY': 12000 }), line('b', { 'NET PAY': 17000, 'BANK ACCOUNT NO': '999' })], { prevNet: { a: 18000, b: 18000 } });
  assert.deepEqual(codes(out, 'a'), ['net-jump']);
  assert.match(out.a[0].text, /-33%/);
  assert.equal(out.b, undefined);
});

test('draft only: shortfall, retention without date; notes for HR days and late days', () => {
  const out = reviewAnomalies([line('a', { 'LATE DEDUCTION DAYS': 1.5 }, {
    pay: { shortfall: { tds: 100, advance: 0 }, retention: { state: 'no-date' } }, autoDays: 28, hrDays: 30,
  })]);
  assert.deepEqual(codes(out, 'a'), ['hr-days', 'late', 'retention-date', 'shortfall']);
  const counts = anomalyCounts(out);
  assert.equal(counts.warn, 1);
  assert.equal(counts.info, 1);
  assert.equal(counts.error, 0);
});

test('salary changed after processing is an error', () => {
  const out = reviewAnomalies([line('a')], { stale: [{ id: 'a', slipGross: 20000, gross: 22000 }] });
  assert.deepEqual(codes(out, 'a'), ['stale']);
});

test('a line that does not add up is an error; a real sheet line adds up', async () => {
  const { SHEET_FORMULAS, SHEET_TIES, salarySheetRecord } = await import('../../src/lib/raniwalaSheetFormulas.js');
  const { calcRaniwalaPay, raniwalaSlipDetails } = await import('../../src/lib/raniwalaPayroll.js');
  const pay = calcRaniwalaPay({ gross: 20000, paidDays: 30, monthDays: 30, year: 2026, month: 10 });
  const d = raniwalaSlipDetails(pay, { emp: {}, settings: null });
  const rec = salarySheetRecord({ name: 'A', d, totalEarnings: pay.totalEarnings, totalDeductions: pay.totalDeductions, net: pay.netPay },
    { bank: { bankAcc: '1' } });
  const opts = { ties: SHEET_TIES, formulas: SHEET_FORMULAS };
  const mk = (record) => ({ id: 'a', name: 'A', leaver: false, record, emp: { ifsc_code: 'X', pf_number: 'U', esic_number: 'E' } });
  assert.equal(reviewAnomalies([mk(rec)], opts).a, undefined);
  const broken = reviewAnomalies([mk({ ...rec, 'NET PAY': rec['NET PAY'] + 100, 'PF EMPLOYER': 1 })], opts);
  assert.deepEqual(broken.a.filter((f) => f.code === 'mismatch').map((f) => f.key).sort(), [
    'EARNED CTC (THIS MONTH)', 'NET PAY', 'PF EMPLOYER',
  ]);
});

test('PF off though compulsory, ESIC off though covered: warnings with the reason; ESIC Yes above the limit: a note', () => {
  const out = reviewAnomalies([
    line('a', { 'BASIC (FULL MONTH)': 15000, 'PF (Y/N)': 'N', 'PF REASON': 'No — set by HR (Master Report import)', 'ESIC (Y/N)': 'N' }),
    line('b', { 'BASIC (FULL MONTH)': 30000, 'PF (Y/N)': 'N', 'ESIC (Y/N)': 'Y' }),
  ]);
  assert.deepEqual(codes(out, 'a'), ['esic-off-covered', 'pf-off-compulsory']);
  assert.match(out.a.find((f) => f.code === 'pf-off-compulsory').text, /Master Report/);
  assert.deepEqual(codes(out, 'b'), ['esic-forced']);
});
