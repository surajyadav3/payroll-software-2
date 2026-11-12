// The salary sheet's Excel formulas give the same figures as the payroll
// (calcRaniwalaPay), and a line worked out another way keeps its figure.
// Run: node --test tests/unit
import { test } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { calcRaniwalaPay, raniwalaSlipDetails } from '../../src/lib/raniwalaPayroll.js';
import { calcRaniwalaOtPay } from '../../src/lib/helpers.js';
import { evalFormula, readableFormula, buildSalaryWorkbook } from '../../src/lib/salarySheetExport.js';
import {
  SHEET_FORMULAS, OT_SHEET_FORMULAS, TOTAL_EARNINGS_COL, ADJUSTMENT_COL, EARNED_CTC_COL, EARNED_GROSS_COL,
} from '../../src/lib/raniwalaSheetFormulas.js';

// The sheet's line for one employee, as RaniwalaPayrollSection's registerLine builds it.
function line(input) {
  const pay = calcRaniwalaPay({ year: 2026, month: 9, monthDays: 31, ...input });
  const d = raniwalaSlipDetails(pay, { emp: {}, settings: input.settings || null });
  const totalDeductions = pay.totalDeductions + pay.advanceDeduction;
  return {
    'GROSS SALARY': d.grossSalary || 0,
    'ACTUAL GROSS': d.actualGross || '',
    'BASIC (FULL MONTH)': d.fullBasic,
    'HRA (FULL MONTH)': d.fullHra,
    [EARNED_CTC_COL]: pay.totalEarnings + d.pfEmployer + d.esicEmployer,
    [EARNED_GROSS_COL]: d.earnedGross,
    'MONTH DAYS': d.monthDays,
    'LATE DEDUCTION DAYS': d.lateDays || 0,
    'PAID DAYS': d.paidDays,
    'BASIC': d.basic,
    'HRA': d.hra,
    'OVERTIME': d.overtime || 0,
    'ARREAR / INCENTIVE (+/-)': d.arrearNet || 0,
    [TOTAL_EARNINGS_COL]: pay.totalEarnings,
    'PF EMPLOYEE': d.pfEmployee,
    'ESIC EMPLOYEE': d.esicEmployee,
    'ADVANCE DEDUCTED': d.advanceDeducted || 0,
    'TDS': d.tds || 0,
    'LATE DEDUCTION': d.lateDeduction || 0,
    [ADJUSTMENT_COL]: d.actualGrossDiff || 0,
    'RETENTION': d.retentionAmount || 0,
    'TOTAL DEDUCTIONS': totalDeductions,
    'NET PAY': pay.netPay,
    'PF EMPLOYER': d.pfEmployer,
    'ESIC EMPLOYER': d.esicEmployer,
    'ADVANCE OPENING': d.advanceOpening || 0,
    'ADVANCE BALANCE': d.advanceBalance || 0,
  };
}
const get = (rec) => (k) => Number(rec[k]) || 0;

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

test('an arrear deduction or PF switched off keeps the figure (formula does not match)', () => {
  const rec = line({ gross: 20000, paidDays: 31, additions: [{ id: 'x', component_name: 'Previous month deduction', category: 'deduction', amount: 700 }] });
  assert.notEqual(evalFormula(SHEET_FORMULAS['TOTAL DEDUCTIONS'], get(rec)), rec['TOTAL DEDUCTIONS']);
  // PF can only be off above a Basic of 25,000 (gross 40,000 -> Basic 30,000).
  const off = line({ gross: 40000, paidDays: 31, settings: { pf_applicable: false } });
  assert.notEqual(evalFormula(SHEET_FORMULAS['PF EMPLOYEE'], get(off)), off['PF EMPLOYEE']);
  // The rest of those lines still work out.
  assert.equal(evalFormula(SHEET_FORMULAS['NET PAY'], get(rec)), rec['NET PAY']);
  assert.equal(evalFormula(SHEET_FORMULAS['NET PAY'], get(off)), off['NET PAY']);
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
  const ok = { 'EMP CODE': '1', 'EMPLOYEE NAME': 'A', ...line({ gross: 20000, paidDays: 31 }) };
  const pfOff = { 'EMP CODE': '2', 'EMPLOYEE NAME': 'B', ...line({ gross: 40000, paidDays: 31, settings: { pf_applicable: false } }) };
  const keys = ['EMP CODE', 'EMPLOYEE NAME', ...Object.keys(ok).filter((k) => !['EMP CODE', 'EMPLOYEE NAME'].includes(k))];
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
  // PF switched off: the figure, not the formula.
  assert.equal(ws.getRow(6).getCell(col('PF EMPLOYEE')).value, 0);
  assert.equal(typeof ws.getRow(5).getCell(col('PF EMPLOYEE')).value, 'object');
  // Header note: meaning + formula.
  assert.match(String(ws.getRow(4).getCell(col('NET PAY')).note), /Paid to the employee\.[\s\S]*Formula: = \[TOTAL EARNINGS BEFORE DEDUCTIONS\] − \[TOTAL DEDUCTIONS\]/);
  const how = wb.getWorksheet('How to read');
  assert.equal(how.getRow(3).getCell(4).value, 'FORMULA IN THE SHEET');
  assert.match(String(how.getRow(4).getCell(4).value), /^= \[/);
});

test('readable formula', () => {
  assert.equal(readableFormula('{A}-{B}'), '[A] − [B]');
  assert.equal(readableFormula('ROUND({ARREAR / INCENTIVE (+/-)}*75/100,0)'), 'ROUND([ARREAR / INCENTIVE (+/-)] × 75 ÷ 100, 0)');
});
