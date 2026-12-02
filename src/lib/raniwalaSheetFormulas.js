// Raniwala salary sheet: column names, the line for one employee, and how
// each worked-out column is calculated, as Excel formulas over the line's
// other columns (lib/salarySheetExport writes them into the cells). The same
// rules as calcRaniwalaPay; a line whose figure the formula does not give (a
// two-run month, PF off, an ESIC Yes set by HR…) keeps the figure.
import { RANIWALA_RULES as R, RANIWALA_LABELS, RANIWALA_PF_RULES } from './raniwalaPayroll.js';

// Column names, in the payslip's wording. The actual-gross deduction is
// "Adj", as on the payslip (HR, 24 Oct 2026).
export const TOTAL_EARNINGS_COL = RANIWALA_LABELS.totalEarnings.toUpperCase();
export const ADJUSTMENT_COL = 'ADJ (GROSS - ACTUAL GROSS)';
export const CTC_COL = 'CTC';
export const EARNED_CTC_COL = 'EARNED CTC (THIS MONTH)';
export const EARNED_GROSS_COL = 'EARNED GROSS (THIS MONTH)';
// Arrears are split (user, 26 Nov 2026: "make all calculations tied up"):
// the + entries are earnings, the − entries deductions, so Total Earnings and
// Total Deductions each add up from their own columns.
export const ARREAR_PLUS_COL = 'ARREAR / INCENTIVE (+)';
export const ARREAR_MINUS_COL = 'ARREAR DEDUCTION';
// PF and ESIC, the month's main deductions: whether each is on and why, the
// account number, and the wage it is worked out on.
export const PF_COLS = ['PF (Y/N)', 'PF REASON', 'UAN', 'PF WAGE'];
export const ESIC_COLS = ['ESIC (Y/N)', 'ESIC REASON', 'ESIC NO', 'ESIC WAGE'];

const num = (v) => Number(v) || 0;
const pfShare = (wage, rate) => Math.round((wage * rate) / 100);

/**
 * The wage PF and ESIC were worked out on, from a slip's breakdown.raniwala
 * (draft or processed): PF on the Basic earned up to the rule's ceiling
 * (₹25,000; ₹15,000 under the old rule), ESIC on the whole Basic earned. 0
 * when it is off. A two-run month adds its parts, each on its own rule.
 * A slip that does not say which ceiling it used takes the one that gives
 * its PF.
 */
export function statutoryWages(d = {}) {
  const parts = (d.parts || []).length ? d.parts : null;
  const pieces = parts
    ? parts.map((p) => ({
      basic: num(p.basic), pfEmployee: num(p.pfEmployee),
      pfOn: p.pfOn !== false && (p.pfOn === true || num(p.pfEmployee) > 0),
      ceilings: [(RANIWALA_PF_RULES[p.pfRule] || RANIWALA_PF_RULES.new).basicCeiling],
      esicOn: !!p.esicApplicable,
    }))
    : [{
      basic: num(d.basic), pfEmployee: num(d.pfEmployee),
      pfOn: d.pfOn ?? num(d.pfEmployee) > 0,
      ceilings: [RANIWALA_PF_RULES.new.basicCeiling, RANIWALA_PF_RULES.old.basicCeiling],
      esicOn: !!d.esicApplicable,
    }];
  let pfWage = 0;
  let esicWage = 0;
  pieces.forEach((p) => {
    if (p.pfOn) {
      const wages = p.ceilings.map((c) => Math.min(Math.max(0, p.basic), c));
      pfWage += wages.find((w) => pfShare(w, R.pfEmployeeRate) === p.pfEmployee) ?? wages[0];
    }
    if (p.esicOn) esicWage += Math.max(0, p.basic);
  });
  return { pfOn: pieces.some((p) => p.pfOn), esicOn: pieces.some((p) => p.esicOn), pfWage, esicWage, parts: pieces.length };
}

/** The month's arrear / incentive entries: what is added to pay, what is taken off. */
export function arrearSplit(d = {}) {
  if (!Array.isArray(d.arrears)) {
    const net = num(d.arrearNet);
    return { plus: Math.max(0, net), minus: Math.max(0, -net) };
  }
  return d.arrears.reduce((t, a) => {
    if (a.category === 'deduction') t.minus += num(a.amount); else t.plus += num(a.amount);
    return t;
  }, { plus: 0, minus: 0 });
}

const arrearRemark = (d) => (d.arrears || []).map((a) => (a.remark ? `${a.name}: ${a.remark}` : a.name)).join('; ');

/** The month's cost to the company: everything earned plus the employer's PF and ESIC. */
export const earnedCtcOf = (v) => num(v.totalEarnings) + num(v.d.pfEmployer) + num(v.d.esicEmployer);

/** A two-run month's per-part columns for the salary sheet. */
const partColumns = (d) => Object.fromEntries((d.parts || []).flatMap((p) => [
  [`${p.label} PAID DAYS`, p.paidDays],
  [`${p.label} PF (Y/N)`, p.pfOn ? 'Y' : 'N'],
  [`${p.label} PF EMPLOYEE`, p.pfEmployee],
  [`${p.label} ESIC EMPLOYEE`, p.esicEmployee],
  [`${p.label} PF EMPLOYER`, p.pfEmployer],
  [`${p.label} ESIC EMPLOYER`, p.esicEmployer],
]));

/**
 * HR's salary sheet, one line per employee: payroll figures only. `v` is a
 * payroll view ({ name, dept, d: breakdown.raniwala, totalEarnings,
 * totalDeductions (advance included), net }). `ctc` is the employee's filled
 * CTC for the month, `bank` the account on the employee record now, `emp`
 * the employee record (UAN / ESIC no. when the slip has none). `noOt`: the
 * Factory, whose overtime is on the OT sheet.
 */
export function salarySheetRecord(v, { division, department, outlet, ctc, bank = {}, emp = null, noOt = false } = {}) {
  const d = v.d || {};
  const w = statutoryWages(d);
  const arrear = arrearSplit(d);
  const row = {
    'EMP CODE': d.empCode || '',
    'EMPLOYEE NAME': v.name,
    'DIVISION': division || '',
    'DEPARTMENT': department || '',
    'OUTLET': outlet || '',
    'BANK NAME': bank.bankName || '',
    'BANK ACCOUNT NO': bank.bankAcc || '',
    'IFSC': bank.ifsc || '',
    [CTC_COL]: Number(ctc) > 0 ? Number(ctc) : '',
    'GROSS SALARY': d.grossSalary || 0,
    'ACTUAL GROSS': d.actualGross || '',
    'BASIC (FULL MONTH)': d.fullBasic ?? '',
    'HRA (FULL MONTH)': d.fullHra ?? '',
    [EARNED_CTC_COL]: earnedCtcOf(v),
    [EARNED_GROSS_COL]: d.earnedGross ?? (num(d.basic) + num(d.hra)),
    'MONTH DAYS': d.monthDays || 0,
    'PRESENT DAYS': d.presentDays ?? '',
    'LATE DEDUCTION DAYS': d.lateDays || 0,
    'PAID DAYS': d.paidDays || 0,
    'BASIC': d.basic || 0,
    'HRA': d.hra || 0,
    'OVERTIME': d.overtime || 0,
    [ARREAR_PLUS_COL]: arrear.plus,
    'ARREAR REMARK': arrearRemark(d),
    [TOTAL_EARNINGS_COL]: v.totalEarnings || 0,
    'PF (Y/N)': w.pfOn ? 'Y' : 'N',
    'PF REASON': d.pfReason || '',
    'UAN': String(d.uan || emp?.pf_number || '').trim(),
    'PF WAGE': w.pfWage,
    'ESIC (Y/N)': w.esicOn ? 'Y' : 'N',
    'ESIC REASON': d.esicReason || '',
    'ESIC NO': String(d.esicNo || emp?.esic_number || '').trim(),
    'ESIC WAGE': w.esicWage,
    'PF EMPLOYEE': d.pfEmployee || 0,
    'ESIC EMPLOYEE': d.esicEmployee || 0,
    [ARREAR_MINUS_COL]: arrear.minus,
    'ADVANCE DEDUCTED': d.advanceDeducted || 0,
    'TDS': d.tds || 0,
    'LATE DEDUCTION': d.lateDeduction || 0,
    [ADJUSTMENT_COL]: d.actualGrossDiff || 0,
    'RETENTION': d.retentionAmount || 0,
    'TOTAL DEDUCTIONS': v.totalDeductions || 0,
    'NET PAY': v.net || 0,
    'PF EMPLOYER': d.pfEmployer || 0,
    'ESIC EMPLOYER': d.esicEmployer || 0,
    'ADVANCE OPENING': d.advanceOpening || 0,
    'ADVANCE BALANCE': d.advanceBalance || 0,
    ...partColumns(d),
  };
  // Factory (from Oct 2026): overtime is on the OT sheet — no OT column here.
  if (noOt) delete row.OVERTIME;
  return row;
}

const BASIC_PCT = `IF({GROSS SALARY}<${R.splitThreshold},${R.belowSplit.basic},${R.atOrAboveSplit.basic})`;
const PAY_RATIO = 'MIN(1,({PAID DAYS}+{LATE DEDUCTION DAYS})/{MONTH DAYS})';
const ESIC_ON = `AND({BASIC (FULL MONTH)}>0,{BASIC (FULL MONTH)}<=${R.esicBasicLimit})`;
const pct100 = (rate) => Math.round(rate * 100);
export const SHEET_FORMULAS = {
  'BASIC (FULL MONTH)': `ROUND({GROSS SALARY}*${BASIC_PCT}/100,0)`,
  'HRA (FULL MONTH)': '{GROSS SALARY}-{BASIC (FULL MONTH)}',
  [EARNED_GROSS_COL]: `ROUND({GROSS SALARY}*${PAY_RATIO},0)`,
  'BASIC': `ROUND({${EARNED_GROSS_COL}}*${BASIC_PCT}/100,0)`,
  'HRA': `{${EARNED_GROSS_COL}}-{BASIC}`,
  [TOTAL_EARNINGS_COL]: `{BASIC}+{HRA}+{OVERTIME}+{${ARREAR_PLUS_COL}}`,
  // PF wage: the Basic earned up to the ceiling. A line with PF off has 0
  // (and keeps that figure); PF itself is then always the rate on the wage.
  'PF WAGE': `MIN({BASIC},${R.pfBasicCeiling})`,
  'ESIC WAGE': `IF(${ESIC_ON},{BASIC},0)`,
  'PF EMPLOYEE': `ROUND({PF WAGE}*${R.pfEmployeeRate}/100,0)`,
  'ESIC EMPLOYEE': `ROUND({ESIC WAGE}*${pct100(R.esicEmployeeRate)}/10000,0)`,
  [ADJUSTMENT_COL]: `IF(AND({ACTUAL GROSS}>0,{ACTUAL GROSS}<{GROSS SALARY}),{${EARNED_GROSS_COL}}-ROUND({ACTUAL GROSS}*${PAY_RATIO},0),0)`,
  'LATE DEDUCTION': `MIN(ROUND(IF({ACTUAL GROSS}>0,{ACTUAL GROSS},{GROSS SALARY})*{LATE DEDUCTION DAYS}/{MONTH DAYS},0),MAX(0,{${EARNED_GROSS_COL}}-{${ADJUSTMENT_COL}}))`,
  'TOTAL DEDUCTIONS': `{PF EMPLOYEE}+{ESIC EMPLOYEE}+{${ARREAR_MINUS_COL}}+{ADVANCE DEDUCTED}+{TDS}+{LATE DEDUCTION}+{${ADJUSTMENT_COL}}+{RETENTION}`,
  'NET PAY': `{${TOTAL_EARNINGS_COL}}-{TOTAL DEDUCTIONS}`,
  'PF EMPLOYER': `ROUND({PF WAGE}*${R.pfEmployerRate}/100,0)`,
  'ESIC EMPLOYER': `ROUND({ESIC WAGE}*${pct100(R.esicEmployerRate)}/10000,0)`,
  [EARNED_CTC_COL]: `{${TOTAL_EARNINGS_COL}}+{PF EMPLOYER}+{ESIC EMPLOYER}`,
  'ADVANCE BALANCE': '{ADVANCE OPENING}-{ADVANCE DEDUCTED}',
};

/**
 * The columns that must ALWAYS add up from the line's other columns, whatever
 * the employee's case — the salary sheet review flags any line where one does
 * not. (The rest of SHEET_FORMULAS are the salary rules, which a two-run
 * month or HR's PF / ESIC decision can rightly differ from.) PF and ESIC are
 * worked out per part in a two-run month, so they may be ₹1 off per part.
 */
export const SHEET_TIES = [
  { key: 'HRA', label: 'Basic + HRA = earned gross' },
  { key: TOTAL_EARNINGS_COL, label: 'Basic + HRA + overtime + arrear (+)' },
  { key: 'PF EMPLOYEE', label: `PF employee = ${R.pfEmployeeRate}% of PF wage`, perPart: true },
  { key: 'PF EMPLOYER', label: `PF employer = ${R.pfEmployerRate}% of PF wage`, perPart: true },
  { key: 'ESIC EMPLOYEE', label: `ESIC employee = ${R.esicEmployeeRate}% of ESIC wage`, perPart: true },
  { key: 'ESIC EMPLOYER', label: `ESIC employer = ${R.esicEmployerRate}% of ESIC wage`, perPart: true },
  { key: 'TOTAL DEDUCTIONS', label: 'PF + ESIC + arrear deduction + advance + TDS + late + adj + retention' },
  { key: 'NET PAY', label: 'Total earnings − total deductions' },
  { key: EARNED_CTC_COL, label: 'Total earnings + PF employer + ESIC employer' },
  { key: 'ADVANCE BALANCE', label: 'Advance opening − advance deducted' },
];

// Factory OT sheet: OT on the actual gross where set, else the gross.
export const OT_SHEET_FORMULAS = {
  'OT ON': 'IF({ACTUAL GROSS}>0,{ACTUAL GROSS},{GROSS SALARY})',
  'PER HOUR': 'ROUND({OT ON}/{MONTH DAYS}/8,2)',
  'OT AMOUNT': 'ROUND({OT ON}/{MONTH DAYS}/8*{OT HOURS},0)',
};
