// The salary sheet's Excel formulas give the same figures as the payroll
// (calcRaniwalaPay), every line adds up (SHEET_TIES), PF / ESIC are shown on
// their wage, and a line worked out another way keeps its figure.
// Run: node --test tests/unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { calcRaniwalaPay, raniwalaSlipDetails, raniwalaPartPay } from '../../src/lib/raniwalaPayroll.js';
import { calcRaniwalaOtPay } from '../../src/lib/helpers.js';
import { evalFormula, readableFormula, buildSalaryWorkbook } from '../../src/lib/salarySheetExport.js';
import {
  SHEET_FORMULAS, SHEET_TIES, OT_SHEET_FORMULAS, ARREAR_PLUS_COL, ARREAR_MINUS_COL, TOTAL_EARNINGS_COL,
  salarySheetRecord, statutoryWages,
} from '../../src/lib/raniwalaSheetFormulas.js';

// The sheet's line for one employee, exactly as Run Payroll builds it.
function line(input, emp = {}) {
  const pay = calcRaniwalaPay({ year: 2026, month: 9, monthDays: 31, ...input });
  const d = raniwalaSlipDetails(pay, { emp, settings: input.settings || null });
  return salarySheetRecord(
    { name: 'A', d, totalEarnings: pay.totalEarnings, totalDeductions: pay.totalDeductions + pay.advanceDeduction, net: pay.netPay },
    { emp, outlet: 'Office' },
  );
}
const get = (rec) => (k) => Number(rec[k]) || 0;
const ties = (rec, slack = 0) => SHEET_TIES.forEach((t) => {
  const worked = evalFormula(SHEET_FORMULAS[t.key], get(rec));
  assert.ok(Math.abs(worked - rec[t.key]) <= (t.perPart ? slack : 0), `${t.key}: ${worked} vs ${rec[t.key]}`);
});

const CASES = {
  'full month, ESIC': { gross: 20000, paidDays: 31 },
  'gross 60,000 (50/50, PF capped)': { gross: 60000, paidDays: 31 },
  'gross 50,000 exactly': { gross: 50000, paidDays: 30 },
  'half days': { gross: 23457, paidDays: 27.5 },
  'actual gross + late days': { gross: 20000, actualGross: 15000, paidDays: 30, lateDays: 2 },
  'late days, no actual gross': { gross: 31111, paidDays: 29, lateDays: 1.5 },
  'overtime + arrear + advance + TDS': {
    gross: 42000, paidDays: 31, otPay: 1234, otHours: 10,
    additions: [{ id: 'x', component_name: 'Arrear', category: 'earning', amount: 1546 }],
    advances: [{ id: 'a', emi: 3000, balance: 9000 }], settings: { tds_monthly: 500 },
  },
  'nothing paid': { gross: 18000, paidDays: 0 },
};

test('every formula gives the payroll figure', () => {
  for (const [name, input] of Object.entries(CASES)) {
    const rec = line(input);
    for (const [col, formula] of Object.entries(SHEET_FORMULAS)) {
      assert.equal(evalFormula(formula, get(rec)), rec[col], `${name}: ${col}`);
    }
  }
});

test('every line adds up — arrear deductions and PF switched off included', () => {
  for (const input of Object.values(CASES)) ties(line(input));
  const deduction = line({
    gross: 20000, paidDays: 31,
    additions: [
      { id: 'x', component_name: 'Previous month deduction', category: 'deduction', amount: 700 },
      { id: 'y', component_name: 'Incentive', category: 'earning', amount: 1000 },
    ],
  });
  assert.equal(deduction[ARREAR_PLUS_COL], 1000);
  assert.equal(deduction[ARREAR_MINUS_COL], 700);
  ties(deduction);
  // PF can only be off above a Basic of 25,000 (gross 40,000 -> Basic 30,000).
  const off = line({ gross: 40000, paidDays: 31, settings: { pf_applicable: false } });
  assert.equal(off['PF (Y/N)'], 'N');
  assert.equal(off['PF WAGE'], 0);
  assert.equal(off['PF EMPLOYEE'], 0);
  ties(off);
  // The PF wage figure stays (the rule's MIN(Basic, 25,000) does not give 0).
  assert.notEqual(evalFormula(SHEET_FORMULAS['PF WAGE'], get(off)), off['PF WAGE']);
});

test('PF and ESIC show on / off, why, the account numbers and the wage', () => {
  const rec = line({ gross: 20000, paidDays: 31 }, { pf_number: '100200300400', esic_number: 'E-77' });
  assert.equal(rec['PF (Y/N)'], 'Y');
  assert.match(rec['PF REASON'], /Compulsory/);
  assert.equal(rec.UAN, '100200300400');
  assert.equal(rec['PF WAGE'], 15000); // Basic 75% of 20,000
  assert.equal(rec['PF EMPLOYEE'], 1800);
  assert.equal(rec['PF EMPLOYER'], 1950);
  assert.equal(rec['ESIC (Y/N)'], 'Y');
  assert.equal(rec['ESIC NO'], 'E-77');
  assert.equal(rec['ESIC WAGE'], 15000);
  assert.equal(rec['ESIC EMPLOYEE'], 113);
  assert.equal(rec['ESIC EMPLOYER'], 488);

  const big = line({ gross: 60000, paidDays: 31 });
  assert.equal(big['PF WAGE'], 25000); // capped
  assert.equal(big['ESIC (Y/N)'], 'N');
  assert.equal(big['ESIC WAGE'], 0);
});

test('a two-run month: wage per part on its own PF rule, totals add up', () => {
  const part = (p, days, pfRule) => ({ ...raniwalaPartPay({ gross: 40000, monthDays: 30, paidDays: days, pfRule }), part: p, label: `P${p}` });
  const pay = calcRaniwalaPay({ gross: 40000, monthDays: 30, year: 2026, month: 8, parts: [part(1, 16, 'old'), part(2, 14, 'new')] });
  const d = raniwalaSlipDetails(pay, { emp: {}, settings: null });
  const w = statutoryWages(d);
  // Part 1 Basic 16,000 -> old ceiling 15,000; part 2 Basic 14,000 (under 25,000).
  assert.equal(w.pfWage, 15000 + 14000);
  assert.equal(w.parts, 2);
  const rec = salarySheetRecord({ name: 'A', d, totalEarnings: pay.totalEarnings, totalDeductions: pay.totalDeductions + pay.advanceDeduction, net: pay.netPay });
  assert.equal(rec['PF REASON'], 'Ticked per part (two-run month)');
  ties(rec, 1);
});

test('an old slip without the ceiling: the wage that gives its PF', () => {
  // Basic 20,000 under the old rule took 1,800 (15,000 × 12%).
  assert.equal(statutoryWages({ basic: 20000, pfEmployee: 1800, pfOn: true }).pfWage, 15000);
  assert.equal(statutoryWages({ basic: 20000, pfEmployee: 2400, pfOn: true }).pfWage, 20000);
  assert.equal(statutoryWages({ basic: 20000, pfEmployee: 0 }).pfWage, 0);
});

test('the Factory OT sheet formulas give the OT pay', () => {
  for (const [gross, actual, hours] of [[18000, 0, 13], [25000, 21000, 7], [19999, 0, 2]]) {
    const base = actual || gross;
    const rec = {
      'GROSS SALARY': gross, 'ACTUAL GROSS': actual || '', 'OT ON': base, 'MONTH DAYS': 31,
      'PER HOUR': Math.round((base / 31 / 8) * 100) / 100, 'OT HOURS': hours, 'OT AMOUNT': calcRaniwalaOtPay(base, 31, hours),
    };
    for (const [col, formula] of Object.entries(OT_SHEET_FORMULAS)) assert.equal(evalFormula(formula, get(rec)), rec[col], `${gross}: ${col}`);
  }
});

test('the workbook gets Excel formulas, header notes and the formula column', () => {
  const ok = line({ gross: 20000, paidDays: 31 });
  const pfOff = { ...line({ gross: 40000, paidDays: 31, settings: { pf_applicable: false } }), 'EMP CODE': '2' };
  const keys = Object.keys(ok);
  const wb = buildSalaryWorkbook(ExcelJS, {
    groups: [{ outlet: 'Office', records: [ok, pfOff] }],
    title: 'T', subtitle: 'S',
    sections: [{ title: 'ALL', color: 'FF000000', tint: 'FFFFFFFF', keys }],
    summaryKeys: [],
    notes: [['NET PAY', 'Paid to the employee.']],
    formulas: SHEET_FORMULAS,
  });
  const ws = wb.getWorksheet('Office');
  const col = (k) => keys.indexOf(k) + 1;
  const net = ws.getRow(5).getCell(col('NET PAY')).value;
  assert.equal(typeof net, 'object');
  assert.match(net.formula, /^N\([A-Z]+5\)-N\([A-Z]+5\)$/);
  assert.equal(net.result, ok['NET PAY']);
  // PF on its wage is a formula on every line, PF switched off too…
  assert.match(ws.getRow(5).getCell(col('PF EMPLOYEE')).value.formula, /^ROUND\(N\([A-Z]+5\)\*12\/100,0\)$/);
  assert.equal(typeof ws.getRow(6).getCell(col('PF EMPLOYEE')).value, 'object');
  // …and the off line's PF wage is the figure 0, not the rule.
  assert.equal(ws.getRow(6).getCell(col('PF WAGE')).value, 0);
  // Total earnings and total deductions are formulas.
  assert.equal(typeof ws.getRow(5).getCell(col(TOTAL_EARNINGS_COL)).value, 'object');
  assert.equal(typeof ws.getRow(5).getCell(col('TOTAL DEDUCTIONS')).value, 'object');
  // Header note: meaning + formula.
  assert.match(String(ws.getRow(4).getCell(col('NET PAY')).note), /Paid to the employee\.[\s\S]*Formula: = \[TOTAL EARNINGS BEFORE DEDUCTIONS\] − \[TOTAL DEDUCTIONS\]/);
  const how = wb.getWorksheet('How to read');
  assert.equal(how.getRow(3).getCell(4).value, 'FORMULA IN THE SHEET');
  assert.match(String(how.getRow(4).getCell(4).value), /^= \[/);
});

test('readable formula', () => {
  assert.equal(readableFormula('{A}-{B}'), '[A] − [B]');
  assert.equal(readableFormula('ROUND({ARREAR / INCENTIVE (+)}*75/100,0)'), 'ROUND([ARREAR / INCENTIVE (+)] × 75 ÷ 100, 0)');
});
