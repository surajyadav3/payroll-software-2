// PF / ESIC Yes / No from a Master Report import, carried on month to month
// (user, 23 Nov 2026: "the sheet wins").
// Run: node --test tests/unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  raniwalaPfStatus, raniwalaEsicStatus, calcRaniwalaPay, statutorySwitchAt, withStatutorySwitch,
} from '../../src/lib/raniwalaPayroll.js';
import { readSheets, planImport, writesFor, parseValue } from '../../src/lib/reportImport.js';

const NOV = { year: 2026, month: 10 };
const OCT = { year: 2026, month: 9 };
const JAN = { year: 2027, month: 0 };

test('a switch applies from its month to every later month, not before', () => {
  const list = [{ from: '2026-11', on: false }];
  assert.equal(statutorySwitchAt(list, OCT.year, OCT.month), null);
  assert.deepEqual(statutorySwitchAt(list, NOV.year, NOV.month), { from: '2026-11', on: false });
  assert.deepEqual(statutorySwitchAt(list, JAN.year, JAN.month), { from: '2026-11', on: false });
  const later = withStatutorySwitch(list, '2027-01', true);
  assert.equal(statutorySwitchAt(later, 2026, 11).on, false);
  assert.equal(statutorySwitchAt(later, JAN.year, JAN.month).on, true);
  // An earlier decision replaces later ones.
  assert.deepEqual(withStatutorySwitch(later, '2026-12', true), [{ from: '2026-11', on: false }, { from: '2026-12', on: true }]);
});

test('sheet No wins over compulsory PF and the UAN; Yes wins over HR\'s tick', () => {
  const gross = 20000; // Basic 15,000: PF compulsory, ESIC compulsory
  assert.equal(raniwalaPfStatus({ gross, uan: true, settings: null, ...NOV }).reason, 'compulsory');
  const off = { pf_switches: [{ from: '2026-11', on: false }] };
  assert.deepEqual(raniwalaPfStatus({ gross, uan: true, settings: off, ...NOV }).on, false);
  assert.equal(raniwalaPfStatus({ gross, uan: true, settings: off, ...JAN }).on, false);
  assert.equal(raniwalaPfStatus({ gross, uan: true, settings: off, ...OCT }).reason, 'compulsory');
  const on = { pf_applicable: false, pf_switches: [{ from: '2026-11', on: true }] };
  assert.equal(raniwalaPfStatus({ gross: 80000, settings: on, ...NOV }).on, true);
});

test('ESIC: sheet No removes it, sheet Yes takes it above the limit', () => {
  const off = { esic_switches: [{ from: '2026-11', on: false }] };
  assert.equal(raniwalaEsicStatus({ gross: 20000, settings: off, ...NOV }).on, false);
  const pay = calcRaniwalaPay({ gross: 20000, paidDays: 30, monthDays: 30, ...NOV, settings: off });
  assert.equal(pay.esic.employee, 0);
  const payOct = calcRaniwalaPay({ gross: 20000, paidDays: 30, monthDays: 30, ...OCT, settings: off });
  assert.ok(payOct.esic.employee > 0);
  const on = { esic_switches: [{ from: '2026-11', on: true }] };
  const high = calcRaniwalaPay({ gross: 40000, paidDays: 30, monthDays: 30, ...NOV, settings: on });
  assert.equal(high.esic.employee, Math.round(30000 * 0.0075));
});

test('PF off by the sheet takes no PF in payroll', () => {
  const pay = calcRaniwalaPay({ gross: 20000, paidDays: 30, monthDays: 30, ...NOV, uan: true, settings: { pf_switches: [{ from: '2026-11', on: false }] } });
  assert.equal(pay.pf.employee, 0);
  assert.equal(pay.pfApplicable, false);
});

test('import: PF / ESIC Enabled columns are read; only changed cells, placeholders are blank', () => {
  const { records } = readSheets([{ name: 'Employee Details', rows: [
    ['EMP CODE', 'Employee Name', 'PF Enabled', 'ESIC Enabled', 'Department', 'PF Basis'],
    ['R1', 'Asha Devi', 'No', 'Yes', 'nil', 'Compulsory'],
    ['R2', 'Ravi Kumar', 'Yes', '', '-', ''],
  ] }]);
  const employees = [
    { id: 'a', employee_id: 'R1', first_name: 'Asha', last_name: 'Devi' },
    { id: 'b', employee_id: 'R2', first_name: 'Ravi', last_name: 'Kumar' },
  ];
  const current = { a: { pfOn: true, esicOn: true, department: 'Stores' }, b: { pfOn: true, esicOn: true, department: '' } };
  const { rows } = planImport({ records, employees, current, opts: { payroll: true } });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].items.map((i) => [i.field.key, i.to]), [['pfOn', false]]);
  assert.deepEqual(writesFor(rows[0].items, {}).statutory, { pf: false });
  assert.equal(parseValue('text', 'NA'), null);
  assert.equal(parseValue('retention', 'NOT FILLED'), null);
  assert.deepEqual(parseValue('retention', 'None'), { value: 0 });
  // HR Support (no payroll) cannot change PF / ESIC.
  assert.equal(planImport({ records, employees, current, opts: { payroll: false } }).rows.length, 0);
});

// CTC = Gross (user, 30 Nov 2026): no PF on top means no PF, except where it
// is compulsory (Basic of Rs.25,000 or less); ESIC follows the Basic alone.
test('CTC equal to gross: no PF above the compulsory Basic', async () => {
  const { raniwalaPfStatus: pfS, raniwalaEsicStatus: esS, calcRaniwalaPay: calc, raniwalaCtcIsGross } = await import('../../src/lib/raniwalaPayroll.js');
  const at = { year: 2026, month: 11 };
  assert.equal(raniwalaCtcIsGross(40000, 40000), true);
  assert.equal(raniwalaCtcIsGross(null, 40000), false);
  // Basic 30,000 (75% of 40,000) is above 25,000: CTC = gross switches PF off, even with a UAN.
  const off = pfS({ gross: 40000, uan: true, ctc: 40000, ...at });
  assert.deepEqual([off.on, off.reason], [false, 'ctc-gross']);
  assert.equal(pfS({ gross: 40000, uan: true, ctc: 43250, ...at }).on, true);
  assert.equal(calc({ gross: 40000, paidDays: 30, monthDays: 30, ...at, uan: true, ctc: 40000 }).netPay, 40000);
  // Basic 15,000: PF compulsory and ESIC on, whatever the CTC.
  assert.equal(pfS({ gross: 20000, ctc: 20000, ...at }).reason, 'compulsory');
  assert.equal(esS({ gross: 20000, ...at }).on, true);
  // HR's explicit Yes from a month on still wins.
  assert.equal(pfS({ gross: 40000, ctc: 40000, settings: { pf_switches: [{ from: '2026-12', on: true }] }, ...at }).on, true);
});

// A slip keeps the CTC of its own month (30 Nov 2026): the stored CTC wins
// over the employee record's CTC today.
test('payslip CTC: stored month CTC wins over today', async () => {
  const { raniwalaShownCtc, raniwalaSlipDetails, calcRaniwalaPay: calc } = await import('../../src/lib/raniwalaPayroll.js');
  const nov = { year: 2026, month: 10 };
  const pay = calc({ gross: 20000, paidDays: 30, monthDays: 30, ...nov });
  const d = raniwalaSlipDetails(pay, { emp: { salary_ctc: 23000 }, settings: null });
  assert.equal(d.ctc, 23000);
  assert.equal(raniwalaShownCtc(30000, d, 2026, 10), 23000);
  // An old slip with nothing stored: the CTC passed in, as before.
  assert.equal(raniwalaShownCtc(30000, { ...d, ctc: undefined }, 2026, 10), 30000);
});
