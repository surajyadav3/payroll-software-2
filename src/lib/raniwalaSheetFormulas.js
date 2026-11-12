// Raniwala salary sheet: column names and how each worked-out column is
// calculated, as Excel formulas over the line's other columns
// (lib/salarySheetExport writes them into the cells). The same rules as
// calcRaniwalaPay; a line whose figure the formula does not give (a two-run
// month, PF off, the old PF rule, an arrear deduction…) keeps the figure.
import { RANIWALA_RULES as R, RANIWALA_LABELS } from './raniwalaPayroll.js';

// Column names, in the payslip's wording. The actual-gross deduction is
// "Adj", as on the payslip (HR, 24 Oct 2026).
export const TOTAL_EARNINGS_COL = RANIWALA_LABELS.totalEarnings.toUpperCase();
export const ADJUSTMENT_COL = 'ADJ (GROSS - ACTUAL GROSS)';
export const CTC_COL = 'CTC';
export const EARNED_CTC_COL = 'EARNED CTC (THIS MONTH)';
export const EARNED_GROSS_COL = 'EARNED GROSS (THIS MONTH)';

const BASIC_PCT = `IF({GROSS SALARY}<${R.splitThreshold},${R.belowSplit.basic},${R.atOrAboveSplit.basic})`;
const PAY_RATIO = 'MIN(1,({PAID DAYS}+{LATE DEDUCTION DAYS})/{MONTH DAYS})';
const ESIC_ON = `AND({BASIC (FULL MONTH)}>0,{BASIC (FULL MONTH)}<${R.esicBasicLimit})`;
export const SHEET_FORMULAS = {
  'BASIC (FULL MONTH)': `ROUND({GROSS SALARY}*${BASIC_PCT}/100,0)`,
  'HRA (FULL MONTH)': '{GROSS SALARY}-{BASIC (FULL MONTH)}',
  [EARNED_GROSS_COL]: `ROUND({GROSS SALARY}*${PAY_RATIO},0)`,
  'BASIC': `ROUND({${EARNED_GROSS_COL}}*${BASIC_PCT}/100,0)`,
  'HRA': `{${EARNED_GROSS_COL}}-{BASIC}`,
  [TOTAL_EARNINGS_COL]: '{BASIC}+{HRA}+{OVERTIME}+{ARREAR / INCENTIVE (+/-)}',
  'PF EMPLOYEE': `ROUND(MIN({BASIC},${R.pfBasicCeiling})*${R.pfEmployeeRate}/100,0)`,
  'ESIC EMPLOYEE': `IF(${ESIC_ON},ROUND({BASIC}*${Math.round(R.esicEmployeeRate * 100)}/10000,0),0)`,
  [ADJUSTMENT_COL]: `IF(AND({ACTUAL GROSS}>0,{ACTUAL GROSS}<{GROSS SALARY}),{${EARNED_GROSS_COL}}-ROUND({ACTUAL GROSS}*${PAY_RATIO},0),0)`,
  'LATE DEDUCTION': `MIN(ROUND(IF({ACTUAL GROSS}>0,{ACTUAL GROSS},{GROSS SALARY})*{LATE DEDUCTION DAYS}/{MONTH DAYS},0),MAX(0,{${EARNED_GROSS_COL}}-{${ADJUSTMENT_COL}}))`,
  'TOTAL DEDUCTIONS': `{PF EMPLOYEE}+{ESIC EMPLOYEE}+{ADVANCE DEDUCTED}+{TDS}+{LATE DEDUCTION}+{${ADJUSTMENT_COL}}+{RETENTION}`,
  'NET PAY': `{${TOTAL_EARNINGS_COL}}-{TOTAL DEDUCTIONS}`,
  'PF EMPLOYER': `ROUND(MIN({BASIC},${R.pfBasicCeiling})*${R.pfEmployerRate}/100,0)`,
  'ESIC EMPLOYER': `IF(${ESIC_ON},ROUND({BASIC}*${Math.round(R.esicEmployerRate * 100)}/10000,0),0)`,
  [EARNED_CTC_COL]: `{${TOTAL_EARNINGS_COL}}+{PF EMPLOYER}+{ESIC EMPLOYER}`,
  'ADVANCE BALANCE': '{ADVANCE OPENING}-{ADVANCE DEDUCTED}',
};

// Factory OT sheet: OT on the actual gross where set, else the gross.
export const OT_SHEET_FORMULAS = {
  'OT ON': 'IF({ACTUAL GROSS}>0,{ACTUAL GROSS},{GROSS SALARY})',
  'PER HOUR': 'ROUND({OT ON}/{MONTH DAYS}/8,2)',
  'OT AMOUNT': 'ROUND({OT ON}/{MONTH DAYS}/8*{OT HOURS},0)',
};
