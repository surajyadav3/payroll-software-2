// Unit tests for Master Report › Import.
// Run: node --test tests/unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDate, parseValue, readSheets, planImport, writesFor, addMonthsYmd } from '../../src/lib/reportImport.js';

test('dates in every shape a sheet gives back', () => {
  assert.equal(parseDate('2026-09-17'), '2026-09-17');
  assert.equal(parseDate('17/09/2026'), '2026-09-17');
  assert.equal(parseDate('01-Sep-26'), '2026-09-01');
  assert.equal(parseDate('1 Sep 2026'), '2026-09-01');
  assert.equal(parseDate(new Date(Date.UTC(2026, 8, 17))), '2026-09-17');
  assert.equal(parseDate(46282), '2026-09-17'); // Excel serial
  assert.equal(parseDate('31/02/2026'), null);
  assert.equal(parseDate('soon'), null);
});

test('values: blank changes nothing, bad values are errors, not guesses', () => {
  assert.equal(parseValue('text', ''), null);
  assert.equal(parseValue('text', '   '), null);
  assert.deepEqual(parseValue('retention', '10%'), { value: 10 });
  assert.deepEqual(parseValue('retention', 0.05), { value: 5 });
  assert.deepEqual(parseValue('retention', 'None'), { value: 0 });
  assert.equal(parseValue('retention', 'NOT FILLED'), null);
  assert.ok(parseValue('retention', '7%').error);
  assert.deepEqual(parseValue('money', '₹ 31,000'), { value: 31000 });
  assert.deepEqual(parseValue('pan', 'abcde1234f'), { value: 'ABCDE1234F' });
  assert.ok(parseValue('pan', 'ABC123').error);
  assert.deepEqual(parseValue('ifsc', 'hdfc0001234'), { value: 'HDFC0001234' });
  assert.deepEqual(parseValue('account', '50100123456789'), { value: '50100123456789' });
  assert.ok(parseValue('account', 5.01001234567891e15).error);
  assert.deepEqual(parseValue('yesno', 'yes'), { value: true });
  assert.deepEqual(parseValue('aadhaar', '1234 5678 9012'), { value: '123456789012' });
});

const employees = [
  { id: 'a', employee_id: '71', first_name: 'SHREEJA', last_name: 'MAHASANI', join_date: '2024-05-10' },
  { id: 'b', employee_id: '286', first_name: 'SEEMA', last_name: 'JANGID', join_date: '2025-11-03' },
  { id: 'c', employee_id: '900', first_name: 'NEW', last_name: 'JOINER', join_date: '2026-11-01' },
];
const current = {
  a: { designation: 'MANAGER', bankAcc: '111', retention: 0, probationMonths: 6, _hasDetails: true, gender: 'Female' },
  b: { designation: 'SALES', retention: 0, probationMonths: 0, _hasDetails: false },
  c: { probationMonths: 6, probationEnd: '2027-05-01', _hasDetails: true },
};

test('a retention sheet fills retention by EMP CODE; same values are not changes', () => {
  const { records, sheets } = readSheets([{ name: 'Retention & Probation', rows: [
    ['EMP CODE', 'EMPLOYEE NAME', 'PROBATION (MONTHS)', 'RETENTION SET', 'HELD SO FAR (₹)'],
    [71, 'SHREEJA MAHASANI', 6, '10%', 0],
    ['286', 'SEEMA JANGID', '', '5%', 0],
    ['555', 'NOBODY', 6, '5%', 0],
    ['', 'TOTAL', '', '', 0],
  ] }]);
  assert.deepEqual(sheets[0].fields, ['Probation (Months)', 'Retention']);
  assert.equal(sheets[0].ignored[0].header, 'HELD SO FAR (₹)');
  const plan = planImport({ records, employees, current, opts: { payroll: true, salaryPrivate: true } });
  const a = plan.rows.find((r) => r.emp.id === 'a');
  assert.deepEqual(a.items.map((i) => [i.field.key, i.from, i.to]), [['retention', 0, 10]]);
  // 286 has no probation period: retention refused with a reason.
  const b = plan.rows.find((r) => r.emp.id === 'b');
  assert.equal(b.items.length, 0);
  assert.match(b.errors[0], /probation/);
  assert.deepEqual(plan.unmatched.map((u) => u.code), ['555']);
});

test('details sheet: changed fields only, case ignored, conflicts and wrong names flagged', () => {
  const { records } = readSheets([
    { name: 'Employee Details', rows: [
      ['Employee Code', 'Employee Name', 'Designation', 'Bank A/c No.', 'Gender', 'Email'],
      ['71', 'Shreeja Mahasani', 'manager', '50100222222', 'Female', 'x@y.com'],
      ['286', 'Ramesh Kumar', 'SR SALES', '', 'Female', ''],
    ] },
    { name: 'New Joiners - Office', rows: [
      ['Employee Code', 'Employee Name', 'Bank A/c No.'],
      ['71', 'Shreeja Mahasani', '50100333333'],
    ] },
  ]);
  const plan = planImport({ records, employees, current, opts: { payroll: true, salaryPrivate: true } });
  const a = plan.rows.find((r) => r.emp.id === 'a');
  assert.equal(a.items.length, 0); // designation same (case), gender same, bank conflict
  assert.match(a.errors[0], /different values/);
  const b = plan.rows.find((r) => r.emp.id === 'b');
  assert.equal(b.nameMismatch, 'Ramesh Kumar');
  // No My Profile row yet: HR's gender is still saved (hr_save_profile_details creates it).
  assert.deepEqual(b.items.map((i) => i.field.key).sort(), ['designation', 'gender']);
});

test('HR Support never gets payroll fields; non-private tenant puts CTC on the profile', () => {
  const { records } = readSheets([{ name: 'x', rows: [['EMP CODE', 'Bank Name', 'CTC (₹)', 'Designation'], ['71', 'HDFC', 50000, 'HEAD']] }]);
  const plan = planImport({ records, employees, current, opts: { payroll: false, salaryPrivate: true } });
  assert.deepEqual(plan.rows[0].items.map((i) => i.field.key), ['designation']);
  const plan2 = planImport({ records, employees, current, opts: { payroll: true, salaryPrivate: false } });
  const w = writesFor(plan2.rows[0].items, { salaryPrivate: false });
  assert.deepEqual(w.profile, { bank_name: 'HDFC', ctc: 50000, designation: 'HEAD' });
  const plan3 = planImport({ records, employees, current, opts: { payroll: true, salaryPrivate: true } });
  assert.deepEqual(writesFor(plan3.rows[0].items, { salaryPrivate: true }).salary, { ctc: 50000 });
});

test('new probation months move a probation end already set; join date is risky', () => {
  const { records } = readSheets([{ name: 'x', rows: [['EMP CODE', 'Probation (Months)', 'Join Date'], ['900', 12, '05/11/2026']] }]);
  const plan = planImport({ records, employees, current, opts: { payroll: true, salaryPrivate: true } });
  const items = plan.rows[0].items;
  assert.ok(items.find((i) => i.field.key === 'joinDate').risky);
  assert.deepEqual(items.find((i) => i.field.key === 'probationEnd').to, '2027-11-05');
  assert.equal(addMonthsYmd('2026-08-31', 6), '2027-02-28');
});

test('snapshot sheets are never imported; Raniwala probation 0 = the standard 6 months', () => {
  const { sheets, records } = readSheets([
    { name: 'Anniversary Nov 2026', rows: [['EMP CODE', 'CTC (₹)'], ['71', 99999]] },
    { name: 'Increment History', rows: [['EMP CODE', 'DESIGNATION'], ['71', 'OLD']] },
    { name: 'Retention & Probation', rows: [['EMP CODE', 'PROBATION (MONTHS)', 'RETENTION SET'], ['286', 6, '5%'], ['900', 3, '']] },
  ]);
  assert.match(sheets[0].skipped, /snapshot/);
  assert.match(sheets[1].skipped, /snapshot/);
  const plan = planImport({ records, employees, current, opts: { payroll: true, salaryPrivate: true, defaultProbationMonths: 6 } });
  // 286: probation 0 on record = 6, so no change, and retention now has a period.
  const b = plan.rows.find((r) => r.emp.id === 'b');
  assert.deepEqual(b.items.map((i) => [i.field.key, i.to]), [['retention', 5]]);
  const c = plan.rows.find((r) => r.emp.id === 'c');
  assert.match(c.errors[0], /at least 6 months/);
  assert.ok(!plan.rows.some((r) => r.emp.id === 'a'));
});

test('Employee Details leaver rows (Left / Inactive) are not imported; serving notice is', () => {
  const { records } = readSheets([{ name: 'Employee Details', rows: [
    ['Employee Code', 'Employee Name', 'Department', 'Employee Status', 'Exit Date', 'Last Working Day'],
    ['71', 'SHREEJA', 'SALES', 'Active', '', ''],
    ['286', 'SEEMA', 'ACCOUNTS', 'Serving Notice', '2026-12-15', '2026-12-15'],
    ['500', 'GONE', 'SALES', 'Left', '2026-10-31', '2026-10-31'],
    ['501', 'HAND', 'SALES', 'Inactive (no offboarding)', '2026-09-02', '2026-09-02'],
  ] }]);
  assert.deepEqual(Object.keys(records).sort(), ['286', '71']);
});
