// Raniwala Jewellers' salary structure. Pure — no Supabase, no React — so the
// rules are unit tested (tests/unit/raniwala-payroll.test.mjs) and the same
// numbers drive Salary Structure, Run Payroll and the payslip.
//
// Everything starts from one figure per employee, the monthly GROSS salary
// (employee_salaries.gross, read into emp.ctc). Nothing here is configured per
// component: the rules below are the structure.
//
// Some staff are paid on a lower ACTUAL gross (employee_salaries.actual_gross)
// than their structure gross: PF, ESIC and the slip are on the structure gross,
// and the difference for the days paid is deducted as the Gross Advance (HR's
// salary sheet: "DIFF" / "Cash Ad"; employee_salaries.gross_advance stores the
// full-month difference).

export const RANIWALA_RULES = {
  // Gross below this splits 75/25 into Basic/HRA, gross at or above it 50/50.
  splitThreshold: 50000,
  belowSplit:   { basic: 75, hra: 25 },
  atOrAboveSplit: { basic: 50, hra: 50 },
  // PF is on Basic, and Basic above the ceiling is ignored — which is what
  // caps the two contributions at Rs.3,000 and Rs.3,250.
  pfBasicCeiling: 25000,
  pfEmployeeRate: 12,
  pfEmployerRate: 13,
  // ESIC only exists for a Basic up to this limit (the limit itself included).
  esicBasicLimit: 21000,
  esicEmployeeRate: 0.75,
  esicEmployerRate: 3.25,
  // Retention is a share of gross held back during probation.
  retentionOptions: [0, 5, 10],
  // Probation is mandatory and at least this long (user, 12 Nov 2026). HR
  // can extend it (a later probation end date); once it is over, retention
  // stops on its own.
  probationMonths: 6,
  // An advance can be given once the employee has completed this many months.
  advanceMinServiceMonths: 12,
};

// Wording on Raniwala's payslips, salary sheet and payroll screens (HR,
// 17 Oct 2026). The actual-gross deduction is the "Gross Advance" (HR,
// 19 Oct 2026; was "Salary Adjustment") — not "Advance", which is the loan
// recovery line.
/**
 * HR, 1 Nov 2026: the Factory outlet's overtime is paid on its own OT sheet,
 * not in the monthly salary — from October 2026 the Factory staff's monthly
 * pay (salary sheet + payslip) has no overtime at all. OT is worked out on the
 * monthly gross, the actual gross where one is set (calcRaniwalaOtPay).
 */
export const isRaniwalaFactoryOutlet = (outletName) => /factory/i.test(outletName || '');
export const factoryOtSeparate = (year, month) => year * 12 + month >= 2026 * 12 + 9;

/**
 * Compulsory PF and ESIC (HR, 9, 12 and 13 Nov 2026: "this is must", for
 * September and October 2026 too), on the full-month Basic of the structure
 * gross (employee_salaries.gross), in every month:
 *   PF    Basic of Rs.25,000 or less — every such employee, HR's "PF
 *         applies" tick (and a part's PF tick) cannot switch it off. Above
 *         Rs.25,000 the tick still decides.
 *   ESIC  Basic of Rs.21,000 or less — always on, no tick can switch it
 *         off. Above Rs.21,000 there is no ESIC at all.
 */
const fullBasicOf = (gross) => raniwalaStructure(gross).basic;
export const raniwalaPfMandatory = (gross) => {
  const basic = fullBasicOf(gross);
  return basic > 0 && basic <= RANIWALA_RULES.pfBasicCeiling;
};
export const raniwalaEsicCovered = (fullBasic) => Number(fullBasic) > 0 && Number(fullBasic) <= RANIWALA_RULES.esicBasicLimit;
export const raniwalaEsicMandatory = (gross) => raniwalaEsicCovered(fullBasicOf(gross));

/**
 * HR filled the monthly CTC equal to the monthly gross (user, 30 Nov 2026):
 * CTC = gross + the employer's PF / ESIC, so nothing on top means the
 * employee is not in PF — unless PF is compulsory (Basic of Rs.25,000 or
 * less). ESIC needs nothing extra: it follows the Basic alone anyway.
 */
export const raniwalaCtcIsGross = (ctc, gross) =>
  Number(ctc) > 0 && Number(gross) > 0 && Math.round(Number(ctc)) === Math.round(Number(gross));

/** A UAN is on file for the employee (profiles.pf_number). */
export const hasUan = (emp) => String(emp?.pf_number ?? '').trim() !== '';
/** 'YYYY-MM' for a 0-indexed month: the key of employee_payroll_settings.pf_off_months. */
export const pfMonthKey = (year, month) => `${year}-${String(month + 1).padStart(2, '0')}`;

/**
 * HR's standing PF / ESIC decision from a Master Report import
 * (employee_payroll_settings.pf_switches / esic_switches, 20261123_2):
 * [{ from: 'YYYY-MM', on }]. The entry in force for a month is the latest
 * one from that month or earlier; it carries on to every later month until
 * HR imports another value (user, 23 Nov 2026: "the sheet wins"). Without a
 * month, the one in force this month. null = no decision: the salary rules.
 */
export function statutorySwitchAt(list, year = null, month = null) {
  const items = Array.isArray(list) ? list.filter((e) => e && /^\d{4}-\d{2}$/.test(e.from)) : [];
  if (!items.length) return null;
  const now = new Date();
  const key = year != null && month != null ? pfMonthKey(year, month) : pfMonthKey(now.getFullYear(), now.getMonth());
  return items.filter((e) => e.from <= key).sort((a, b) => (a.from < b.from ? 1 : -1))[0] || null;
}

/** `list` with HR's decision `on` from month `from` ('YYYY-MM') on: later entries give way to it. */
export function withStatutorySwitch(list, from, on) {
  const items = (Array.isArray(list) ? list : []).filter((e) => e && e.from < from);
  return [...items, { from, on: !!on }].sort((a, b) => (a.from < b.from ? -1 : 1));
}

const monthText = (key) => {
  const [y, m] = String(key || '').split('-').map(Number);
  // MONTHS is declared further down; only read when called.
  return y && m ? `${MONTHS[m - 1]} ${y}` : '';
};

/** Why PF / ESIC is on or off, with the month a sheet decision started. */
export const statutoryReasonText = (status, texts) => {
  const t = texts[status?.reason] || '';
  return status?.from ? `${t} from ${monthText(status.from)}` : t;
};

export const PF_STATUS_TEXT = {
  'sheet-on': 'Yes — set by HR',
  'sheet-off': 'No — set by HR',
  compulsory: 'Compulsory — Basic ₹25,000 or less',
  uan: 'UAN on file',
  on: 'PF applies (HR)',
  'off-month': 'Switched off for this month (HR)',
  off: 'Switched off (HR)',
  'ctc-gross': 'No — CTC = Gross (no PF on top)',
};

/**
 * Whether PF is deducted for one employee in one month (0-indexed), and why:
 *   compulsory  full-month Basic of Rs.25,000 or less — always on; neither
 *               HR's tick nor a month switch can take it off
 *   ctc-gross   the month's CTC equals the gross (raniwalaCtcIsGross) — off,
 *               above the compulsory Basic only (user, 30 Nov 2026)
 *   off-month   HR switched PF off for this month only (pf_off_months)
 *   uan         a UAN is on file — on for good (user, 23 Nov 2026: "if UAN
 *               no is filled his PF is on for forever, HR can turn off
 *               particularly for a month"); the DB keeps pf_applicable true
 *   on / off    HR's "PF applies" tick (pf_applicable, on by default)
 * `canSwitchMonth`: HR may switch this month off (or back on) — any month
 * PF is not compulsory and not switched off for good.
 * Without year/month only the standing rule is looked at (no month switch).
 * `ctc`: the month's CTC (employee_salaries.ctc, as of the month); left out,
 * the CTC = Gross rule is not looked at.
 */
export function raniwalaPfStatus({ gross, uan = false, settings = null, year = null, month = null, ctc = null }) {
  const offMonth = year != null && month != null && (settings?.pf_off_months || []).includes(pfMonthKey(year, month));
  // HR's Yes / No from a Master Report import wins over every rule below,
  // the compulsory one included; a single month can still be switched off.
  const sheet = statutorySwitchAt(settings?.pf_switches, year, month);
  if (sheet) {
    if (sheet.on && offMonth) return { on: false, reason: 'off-month', canSwitchMonth: true };
    return { on: sheet.on, reason: sheet.on ? 'sheet-on' : 'sheet-off', canSwitchMonth: sheet.on, from: sheet.from };
  }
  if (raniwalaPfMandatory(gross)) return { on: true, reason: 'compulsory', canSwitchMonth: false };
  if (raniwalaCtcIsGross(ctc, gross)) return { on: false, reason: 'ctc-gross', canSwitchMonth: false };
  const standing = uan || settings?.pf_applicable !== false;
  if (standing && offMonth) return { on: false, reason: 'off-month', canSwitchMonth: true };
  if (uan) return { on: true, reason: 'uan', canSwitchMonth: true };
  return standing
    ? { on: true, reason: 'on', canSwitchMonth: true }
    : { on: false, reason: 'off', canSwitchMonth: false };
}

export const ESIC_STATUS_TEXT = {
  'sheet-on': 'Yes — set by HR',
  'sheet-off': 'No — set by HR',
  compulsory: 'Compulsory — Basic ₹21,000 or less',
  'above-limit': 'Not covered — Basic above ₹21,000',
};

/**
 * Whether ESIC is taken for one employee in one month (0-indexed): HR's Yes /
 * No from a Master Report import (esic_switches) where there is one — a Yes
 * takes ESIC even on a Basic above Rs.21,000 (`force`) — else the Basic
 * alone (Rs.21,000 or less = on).
 */
export function raniwalaEsicStatus({ gross, settings = null, year = null, month = null }) {
  const sheet = statutorySwitchAt(settings?.esic_switches, year, month);
  if (sheet) {
    return { on: sheet.on, reason: sheet.on ? 'sheet-on' : 'sheet-off', force: sheet.on, from: sheet.from };
  }
  return raniwalaEsicMandatory(gross)
    ? { on: true, reason: 'compulsory', force: false }
    : { on: false, reason: 'above-limit', force: false };
}

export const RANIWALA_LABELS = {
  totalEarnings: 'Total Earnings Before Deductions',
  adjustment: 'Gross Advance',
};

// The PF ceiling in force for a pay period. 'new' is the government rule from
// 17 Sep 2026 (RANIWALA_RULES above); 'old' is the rule before it: the same
// 12% / 13% of Basic, but only on Basic up to Rs.15,000 — Rs.1,800 / Rs.1,950.
export const RANIWALA_PF_RULES = {
  new: { key: 'new', label: 'New PF rule', basicCeiling: RANIWALA_RULES.pfBasicCeiling, period: 'From 17 Sep 2026' },
  old: { key: 'old', label: 'Old PF rule', basicCeiling: 15000, period: 'Up to 16 Sep 2026' },
};

// Months HR paid in two runs, as 'YYYY-MM' -> the two parts. Each part is run
// on its own (its own paid days, PF rule and PF tick per employee); the final
// payslip adds them up. `toDay` null is the last day of the month.
//   2026-09: the new PF rule started on 17 Sep, so HR paid 1–16 and 17–30.
export const RANIWALA_SPLIT_MONTHS = {
  '2026-09': [
    { part: 1, fromDay: 1, toDay: 16, pfRule: 'old' },
    { part: 2, fromDay: 17, toDay: null, pfRule: 'new' },
  ],
};

const pad = (n) => String(n).padStart(2, '0');

/**
 * The CTC a slip / salary sheet shows for a month. User, 12 Nov 2026: in Sept
 * and Oct 2026 an employee with neither PF nor ESIC on the month's slip has
 * CTC = their gross (no employer contribution on top), whatever CTC was
 * filled. Every other case: the CTC HR filled. `d` is the slip's
 * breakdown.raniwala (or a draft's), `month` 0-indexed.
 */
const CTC_IS_GROSS_MONTHS = ['2026-09', '2026-10'];
export const raniwalaSlipHasPfOrEsic = (d) => {
  if (!d) return false;
  const pf = d.pfOn ?? (num(d.pfEmployee) > 0 || num(d.pfEmployer) > 0);
  const esic = (d.esicOn ?? d.esicApplicable) || num(d.esicEmployer) > 0;
  return !!(pf || esic || (d.parts || []).some((p) => p.pfOn || p.esicApplicable));
};
/**
 * The increment a slip with none stored on it shows (HR pages read it from
 * the salary history): only from Nov 2026, the first month slips carry their
 * increment (user, 2 Dec 2026), so the released Sept / Oct slips stay as they
 * were. `month` 0-indexed.
 */
export const raniwalaFallbackIncrement = (emp, year, month) => (
  `${year}-${pad(month + 1)}` >= '2026-11' ? emp?.salary_increment || null : null
);

export function raniwalaShownCtc(filledCtc, d, year, month) {
  // The CTC of the slip's own month, stored on it when it was worked out
  // (30 Nov 2026), wins over the CTC on the employee record today: a salary
  // changed later never changes an old slip.
  if (d?.ctc != null) filledCtc = num(d.ctc);
  const gross = num(d?.grossSalary);
  if (CTC_IS_GROSS_MONTHS.includes(`${year}-${pad(month + 1)}`) && gross > 0 && !raniwalaSlipHasPfOrEsic(d)) return gross;
  return filledCtc;
}

const toYmd =(d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const num = (v) => Number(v) || 0;

/** `months` after a 'YYYY-MM-DD' date, as 'YYYY-MM-DD'. */
export function addMonths(date, months) {
  const [y, m, d] = date.split('-').map(Number);
  return toYmd(new Date(y, m - 1 + months, d));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** '2026-10-05' -> '05 Oct 2026', '—' when there is no date. */
export const fmtYmd = (date) => {
  if (!date) return '—';
  const [y, m, d] = date.split('-').map(Number);
  return `${pad(d)} ${MONTHS[m - 1]} ${y}`;
};

/** Last day of a 0-indexed month, as 'YYYY-MM-DD'. */
export const monthEndDate = (year, month) =>
  `${year}-${pad(month + 1)}-${pad(new Date(year, month + 1, 0).getDate())}`;

/**
 * The two parts of a month HR pays in two runs (RANIWALA_SPLIT_MONTHS), with
 * their dates filled in, or null for a month paid in one run. `month` is
 * 0-indexed.
 */
export function raniwalaSplitFor(year, month) {
  const parts = RANIWALA_SPLIT_MONTHS[`${year}-${pad(month + 1)}`];
  if (!parts) return null;
  const lastDay = new Date(year, month + 1, 0).getDate();
  return parts.map((p) => {
    const toDay = p.toDay || lastDay;
    return {
      ...p,
      toDay,
      days: toDay - p.fromDay + 1,
      fromDate: `${year}-${pad(month + 1)}-${pad(p.fromDay)}`,
      toDate: `${year}-${pad(month + 1)}-${pad(toDay)}`,
      label: `${p.fromDay}–${toDay} ${MONTHS[month]}`,
      rule: RANIWALA_PF_RULES[p.pfRule],
    };
  });
}

/** Basic/HRA share for a monthly gross: 75/25 below Rs.50,000, 50/50 from Rs.50,000. */
export function raniwalaSplit(gross) {
  return num(gross) < RANIWALA_RULES.splitThreshold ? RANIWALA_RULES.belowSplit : RANIWALA_RULES.atOrAboveSplit;
}

/**
 * PF on the Basic actually earned in the month. Basic of Rs.25,000 or more
 * pays the capped Rs.3,000 (employee) / Rs.3,250 (employer); below it, 12% and
 * 13% of the Basic. `months` scales the ceiling for a per-annum figure;
 * `basicCeiling` is Rs.15,000 under the old PF rule (Rs.1,800 / Rs.1,950).
 */
export function raniwalaPf(earnedBasic, months = 1, basicCeiling = RANIWALA_RULES.pfBasicCeiling) {
  const ceiling = basicCeiling * months;
  const wage = Math.min(Math.max(0, num(earnedBasic)), ceiling);
  return {
    capped: num(earnedBasic) >= ceiling,
    employee: Math.round((wage * RANIWALA_RULES.pfEmployeeRate) / 100),
    employer: Math.round((wage * RANIWALA_RULES.pfEmployerRate) / 100),
  };
}

/**
 * ESIC. Whether the employee is covered is decided on their full-month Basic
 * (Rs.21,000 or less), so a month with absences never moves anyone in or out of
 * ESIC; the contribution itself is 0.75% / 3.25% of the Basic earned, to the
 * nearest rupee — as on HR's "New Structure" salary breakup sheet (Basic
 * 15,617 gives 117 and 508).
 */
export function raniwalaEsic(fullBasic, earnedBasic, force = false) {
  // `force`: HR set ESIC to Yes on a Master Report import (raniwalaEsicStatus).
  const applicable = force || raniwalaEsicCovered(fullBasic);
  if (!applicable) return { applicable: false, employee: 0, employer: 0 };
  const earned = Math.max(0, num(earnedBasic));
  // Rates are in hundredths of a percent so the maths stays in whole numbers.
  const share = (rate) => Math.round((earned * Math.round(rate * 100)) / 10000);
  return {
    applicable: true,
    employee: share(RANIWALA_RULES.esicEmployeeRate),
    employer: share(RANIWALA_RULES.esicEmployerRate),
  };
}

/**
 * The full-month structure for a gross salary — what Salary Structure shows
 * and what a month with every day paid comes out to.
 */
export function raniwalaStructure(gross) {
  const g = Math.max(0, num(gross));
  const split = raniwalaSplit(g);
  const basic = Math.round((g * split.basic) / 100);
  const hra = g - basic;
  return {
    gross: g,
    basicPercent: split.basic,
    hraPercent: split.hra,
    basic,
    hra,
    pf: raniwalaPf(basic),
    esic: raniwalaEsic(basic, basic),
  };
}

/**
 * The salary breakup as HR's "New Structure" sheet lays it out: the gross
 * split into Basic and HRA, the deductions, what is payable during and after
 * probation, then the company's contribution and the CTC — per month and per
 * annum. A full month, no absences.
 *
 * Per annum is the same rules on twelve months of gross, which is how the
 * sheet gets it (so it can differ from 12 x the rounded monthly rupee).
 * Retention only runs during probation, so it has no per-annum figure.
 * `pfRule` 'old' is the structure before 17 Sep 2026 (PF ceiling Rs.15,000).
 */
export function raniwalaBreakup(gross, retentionPercent = 0, pfRule = 'new') {
  const g = Math.max(0, num(gross));
  const split = raniwalaSplit(g);
  const fullBasic = Math.round((g * split.basic) / 100);
  const ceiling = (RANIWALA_PF_RULES[pfRule] || RANIWALA_PF_RULES.new).basicCeiling;
  const column = (months) => {
    const total = g * months;
    const basic = Math.round((total * split.basic) / 100);
    const pf = raniwalaPf(basic, months, ceiling);
    const esic = raniwalaEsic(fullBasic, basic);
    const retention = months === 1 ? Math.round((total * num(retentionPercent)) / 100) : 0;
    const payableAfterProbation = total - pf.employee - esic.employee;
    return {
      gross: total,
      basic,
      hra: total - basic,
      pfEmployee: pf.employee,
      esicEmployee: esic.employee,
      retention,
      payableInProbation: payableAfterProbation - retention,
      payableAfterProbation,
      pfEmployer: pf.employer,
      esicEmployer: esic.employer,
      ctc: total + pf.employer + esic.employer,
    };
  };
  return {
    basicPercent: split.basic,
    hraPercent: split.hra,
    retentionPercent: num(retentionPercent),
    pfRule: (RANIWALA_PF_RULES[pfRule] || RANIWALA_PF_RULES.new).key,
    pfCeiling: ceiling,
    pfCapped: fullBasic >= ceiling,
    esicApplicable: raniwalaEsicCovered(fullBasic),
    month: column(1),
    annum: column(12),
  };
}

/**
 * The date probation completes: the date HR set for payroll (an extension, or
 * any date HR typed), else date of joining + the employee's probation months,
 * else joining + the mandatory 6 months. Null only without a joining date.
 */
export function probationEndDate(emp, settings) {
  if (settings?.probation_end_date) return settings.probation_end_date;
  if (!emp?.join_date) return null;
  const months = num(emp?.probation_months) > 0 ? num(emp.probation_months) : RANIWALA_RULES.probationMonths;
  return addMonths(emp.join_date, months);
}

/** Whether HR has ever decided this employee's retention (None counts). */
export const retentionDecided = (settings) => !!settings?.retention_set_at;

/**
 * Where one employee stands on probation + retention today, for the Master
 * Report and the employee form:
 *   probationEnd  probationEndDate()
 *   onProbation   probation is not over today
 *   extended      the end date is later than joining + the employee's months
 *                 (or the mandatory 6) — HR extended it
 *   percent       the rate HR chose (0 = None)
 *   decided       HR has chosen (retentionDecided)
 *   status        'taken' (on probation, rate set), 'not-filled' (on
 *                 probation, never decided), 'none' (on probation, HR chose
 *                 None), 'ended' (rate set, probation over → nothing taken),
 *                 'completed' (probation over, no rate)
 */
export function retentionStatusToday({ emp, settings, today }) {
  const probationEnd = probationEndDate(emp, settings);
  const onProbation = !!probationEnd && probationEnd > today;
  const standardEnd = emp?.join_date
    ? addMonths(emp.join_date, num(emp?.probation_months) > 0 ? num(emp.probation_months) : RANIWALA_RULES.probationMonths)
    : null;
  const extended = !!(settings?.probation_end_date && standardEnd && settings.probation_end_date > standardEnd);
  const percent = RANIWALA_RULES.retentionOptions.includes(num(settings?.retention_percent)) ? num(settings?.retention_percent) : 0;
  const decided = retentionDecided(settings) || percent > 0;
  let status;
  if (onProbation) status = percent > 0 ? 'taken' : decided ? 'none' : 'not-filled';
  else status = percent > 0 ? 'ended' : 'completed';
  return { probationEnd, onProbation, extended, percent, decided, status };
}

/**
 * Retention for one payroll month. HR picks None / 5% / 10%, but it is only
 * taken while the employee is on probation for the whole month: from the
 * month probation completes in, it is 0 again without anyone switching it off.
 *
 * `state` says why: 'none' (HR chose None), 'no-date' (a rate is chosen but no
 * probation completion date is known), 'closed' (probation is over) or 'active'.
 */
export function retentionFor({ percent, probationEnd, year, month }) {
  const chosen = RANIWALA_RULES.retentionOptions.includes(num(percent)) ? num(percent) : 0;
  if (!chosen) return { percent: 0, chosen: 0, state: 'none' };
  if (!probationEnd) return { percent: 0, chosen, state: 'no-date' };
  if (probationEnd <= monthEndDate(year, month)) return { percent: 0, chosen, state: 'closed' };
  return { percent: chosen, chosen, state: 'active' };
}

/**
 * The last payroll month retention is taken in: the month before the one
 * probation completes in (retentionFor closes it from that month). `month`
 * is 0-indexed; null when there is no probation end date.
 */
export function retentionLastMonth(probationEnd) {
  if (!probationEnd) return null;
  const [y, m] = probationEnd.split('-').map(Number);
  return m === 1 ? { year: y - 1, month: 11 } : { year: y, month: m - 2 };
}

/** Payroll months from (year, month) through `last`, both counted; 0 when last is earlier. */
export const monthsThrough = (year, month, last) =>
  (last ? Math.max(0, (last.year - year) * 12 + (last.month - month) + 1) : 0);

/**
 * Where one employee stands on retention for a payroll month, for the
 * Retention panel on Run Payroll:
 *   'taken'  retention is taken this month
 *   'needs'  HR has to act for an employee who JOINED IN THIS payroll month
 *            (user, 13 Nov 2026: November payroll asks about November's
 *            joiners, October about October's, September about
 *            September's): retention never chosen, or a rate set without a
 *            probation date
 *   'ended'  a rate is set but probation is over, so nothing is taken
 *   null     nothing to show (earlier joiners never decided are asked in
 *            their own joining month and flagged NOT FILLED in the Master
 *            Report's Retention & Probation sheet)
 * `retention` is retentionFor's result plus probationEnd; `prev` is last
 * month's payslip retention { amount, percent } or null — only a hint now.
 */
export function retentionReview({ emp, retention, prev = null, year, month, decided = false }) {
  const { state, probationEnd } = retention;
  if (state === 'active') return { group: 'taken' };
  if (state === 'closed') {
    return { group: 'ended', reason: `Probation completed ${fmtYmd(probationEnd)}` };
  }
  // Needs: only this payroll month's joiners.
  const join = emp?.join_date;
  if (!join || join < `${year}-${pad(month + 1)}-01` || join > monthEndDate(year, month)) return null;
  if (state === 'no-date') return { group: 'needs', reason: 'Rate set but no probation end date — nothing is taken until the date is filled' };
  // HR chose None on purpose (retention_set_at) — nothing to ask.
  if (decided) return null;
  const hint = prev && num(prev.amount) > 0
    ? ` (${num(prev.percent) ? `${num(prev.percent)}%, ` : ''}₹${Math.round(num(prev.amount)).toLocaleString('en-IN')} taken last month)`
    : '';
  return {
    group: 'needs',
    reason: `Joined ${fmtYmd(join)}${probationEnd ? `, on probation till ${fmtYmd(probationEnd)}` : ''} — retention not filled, pick None / 5% / 10%${hint}`,
    ...(hint ? { prevPercent: num(prev.percent) } : {}),
  };
}

/** Whether an advance may be given: the employee must have completed one year. */
export function advanceEligibility(joinDate, today) {
  if (!joinDate) return { eligible: false, eligibleOn: null };
  const eligibleOn = addMonths(joinDate, RANIWALA_RULES.advanceMinServiceMonths);
  return { eligible: eligibleOn <= today, eligibleOn };
}

/** 'YYYY-MM' of a payroll month (`month` 0-indexed), as advances.skip_months holds it. */
export const advanceMonthKey = (year, month) => `${year}-${pad(month + 1)}`;

/** Whether HR skipped this advance's instalment in the payroll month (0-indexed). */
export const advanceSkipped = (adv, year, month) => (adv?.skip_months || []).includes(advanceMonthKey(year, month));

/**
 * The payroll month that takes an advance's last instalment, as { year, month }
 * (0-indexed), counting from `year`/`month` — the first month not processed
 * yet, when `balance` is still all owed. One month per instalment of
 * balance / monthly deduction, and every skipped month on the way adds one
 * (HR, 1 Nov 2026: skip October and October's instalment is taken in
 * November, and so on). null when nothing is owed.
 */
export function advanceLastMonth(adv, year, month) {
  const emi = num(adv?.emi);
  const balance = num(adv?.balance);
  if (!(emi > 0) || !(balance > 0)) return null;
  let left = Math.ceil(balance / emi - 1e-9);
  let y = year;
  let m = month;
  for (let guard = 0; guard < 600; guard += 1) {
    if (!advanceSkipped(adv, y, m)) {
      left -= 1;
      if (left <= 0) return { year: y, month: m };
    }
    m += 1;
    if (m > 11) { m = 0; y += 1; }
  }
  return null;
}

/**
 * The deduction that brings pay down to the actual gross: structure gross
 * earned minus actual gross earned for the same days. 0 when there is no
 * actual gross, or it is not below the structure gross.
 */
export function actualGrossDiff(gross, actualGross, ratio) {
  const g = Math.max(0, num(gross));
  const a = num(actualGross);
  if (!(a > 0 && a < g)) return 0;
  return Math.round(g * ratio) - Math.round(a * ratio);
}

/**
 * What one stretch of days earns, before any monthly deduction: the earned
 * gross split into Basic and HRA, overtime, and PF and ESIC on that Basic.
 * A whole month is one part; a month HR pays in two runs (raniwalaSplitFor)
 * has one per run. `paidDays` is out of the whole month's `monthDays`, so the
 * two parts of a month add up to what one run would pay.
 *
 * PF is ticked per part (`pfOn`), and its ceiling is the part's rule
 * ('new' Rs.25,000, 'old' Rs.15,000 of Basic), applied to the Basic earned in
 * the part. ESIC follows the Basic — covered when the full-month Basic is
 * below Rs.21,000, on the Basic earned; always on (`esicOn` is only there
 * for part lines stored before 12 Nov 2026).
 */
export function raniwalaPartPay({
  gross, paidDays, monthDays, pfOn = true, esicOn = true, esicForce = false, pfRule = 'new', otPay = 0, otHours = 0, actualGross = 0,
}) {
  const structure = raniwalaStructure(gross);
  const days = Math.max(0, num(paidDays));
  const ratio = monthDays ? Math.min(1, days / monthDays) : 0;

  // Earned gross first, then split it, so Basic + HRA always add up to it.
  const earnedGross = Math.round(structure.gross * ratio);
  const basic = Math.round((earnedGross * structure.basicPercent) / 100);
  const rule = RANIWALA_PF_RULES[pfRule] || RANIWALA_PF_RULES.new;
  return {
    paidDays: days,
    gross: structure.gross,
    earnedGross,
    basic,
    hra: earnedGross - basic,
    otPay: Math.round(num(otPay)),
    otHours: num(otHours),
    pfOn,
    esicOn,
    pfRule: rule.key,
    pf: pfOn ? raniwalaPf(basic, 1, rule.basicCeiling) : { capped: false, employee: 0, employer: 0 },
    esic: esicOn ? raniwalaEsic(structure.basic, basic, esicForce) : { applicable: false, employee: 0, employer: 0 },
    actualGross: actualGrossDiff(structure.gross, actualGross, ratio) ? num(actualGross) : 0,
    diff: actualGrossDiff(structure.gross, actualGross, ratio),
  };
}

/**
 * A monthly_incentives row (Payroll › Incentive) is paid in `month`
 * (0-indexed) of `year`: from its start month until the last month HR left
 * on it when removing it (to_year / to_month), or for good.
 */
export function incentiveActiveIn(row, year, month) {
  const ym = year * 12 + month;
  if (ym < num(row.from_year) * 12 + num(row.from_month) - 1) return false;
  return row.to_year == null || ym <= num(row.to_year) * 12 + num(row.to_month) - 1;
}

/**
 * One employee's pay for one month.
 *
 *   gross         monthly gross salary (employee_salaries.gross)
 *   actualGross   the lower gross actually paid, if any (employee_salaries.actual_gross)
 *   paidDays      days paid this month before the late cut (see calendarPaidDays), may be x.5
 *   monthDays     days in the month (28–31)
 *   year, month   payroll month, `month` 0-indexed
 *   settings      the employee's employee_payroll_settings row (may be missing)
 *   probationEnd  probationEndDate(emp, settings)
 *   otPay/otHours approved overtime for the month
 *   additions     this month's salary_additions rows (arrear, incentive, dues…)
 *   incentives    the employee's monthly_incentives rows paid this month
 *                 (incentiveActiveIn). Each is an "Incentive" arrear of
 *                 amount × paid days ÷ month days — the paid days after HR's
 *                 late deduction, like the salary (HR, 26 Nov 2026). Its `id`
 *                 is null (no salary_additions row) and `incentiveId` points
 *                 at the monthly_incentives row.
 *   advances      the employee's Active advances; one whose skip_months has
 *                 this month takes no instalment (its balance moves on a month)
 *   parts         a month paid in two runs: each run's raniwalaPartPay result,
 *                 with its `label` ('1–16 Sep'). Paid days, Basic, HRA,
 *                 overtime, PF and ESIC are then the parts added up, and
 *                 paidDays / otPay / otHours are not used.
 *   lateDays      HR's late deduction, in days (HR, 30 Oct 2026). They come
 *                 off the paid days; the earnings stay on the days before the
 *                 cut and the slip shows the days' pay as "Late Deduction"
 *                 (actual gross per day where one is set). Not in a two-run month.
 *   presentDays   days actually attended, stored for the slip / Run Payroll only
 *   uan           a UAN is on file (hasUan(emp)) — PF stays on except in a
 *                 month HR switched off (raniwalaPfStatus)
 *
 * Order of deductions: PF, ESIC and Retention come off first, then HR's own
 * deduction entries, then TDS, then the advance instalment. TDS and the
 * advance are fixed rupee amounts, so they are limited to the pay that is
 * left — an advance balance is never reduced by money that was not actually
 * recovered. `shortfall` reports what could not be taken. Retention, arrears,
 * TDS and the advance are monthly: in a two-run month they are taken once,
 * here, never per part.
 *
 * A part filled from HR's own salary sheet carries `sheet`: { retention,
 * arrear, tds, advance, advanceBalance } in rupees, as the sheet has them.
 * Then those amounts are used as they are (added over the parts) and the
 * employee's settings, salary_additions and advances are not looked at — so
 * nothing outside the payslip is touched by such a run.
 */
export function calcRaniwalaPay({
  gross, paidDays, monthDays, year, month, actualGross = 0,
  settings = null, probationEnd = null,
  otPay = 0, otHours = 0, additions = [], incentives = [], advances = [], parts = null,
  lateDays = 0, presentDays = null, uan = false, ctc = null,
}) {
  const structure = raniwalaStructure(gross);
  const pfStatus = raniwalaPfStatus({ gross, uan, settings, year, month, ctc });
  const pfOn = pfStatus.on;
  // ESIC follows the Basic alone (Rs.21,000 or less = on), unless HR set a
  // Yes / No on a Master Report import (raniwalaEsicStatus).
  const esicStatus = raniwalaEsicStatus({ gross, settings, year, month });
  const esicSheet = esicStatus.reason === 'sheet-on' || esicStatus.reason === 'sheet-off';
  const esicOn = esicSheet ? esicStatus.on : true;
  const pieces = parts || [raniwalaPartPay({ gross, paidDays, monthDays, pfOn, esicOn, esicForce: esicStatus.force, otPay, otHours, actualGross })];
  const total = (pick) => pieces.reduce((s, p) => s + pick(p), 0);
  const split = !!parts;

  const days = total((p) => p.paidDays);
  const earnedGross = total((p) => p.earnedGross);
  const basic = total((p) => p.basic);
  const hra = total((p) => p.hra);
  const ot = total((p) => p.otPay);
  const otH = total((p) => p.otHours);
  const diff = total((p) => num(p.diff));
  const paidOnActual = pieces.map((p) => num(p.actualGross)).find((a) => a > 0) || 0;
  const pf = {
    capped: pieces.some((p) => p.pf.capped),
    employee: total((p) => p.pf.employee),
    employer: total((p) => p.pf.employer),
  };
  const esic = {
    applicable: pieces.some((p) => p.esic.applicable),
    employee: total((p) => p.esic.employee),
    employer: total((p) => p.esic.employer),
  };
  // '1–16 Sep 1,800 + 17–30 Sep 1,680', so the slip shows where a sum came from.
  const byPart = (pick) => pieces.map((p) => `${p.label} ${pick(p).toLocaleString('en-IN')}`).join(' + ');

  const earnings = [
    { name: 'Basic Pay', amount: basic, note: split ? byPart((p) => p.basic) : `${structure.basicPercent}% of gross` },
    { name: 'HRA', amount: hra, note: split ? byPart((p) => p.hra) : `${structure.hraPercent}% of gross` },
  ];
  if (ot > 0) earnings.push({ name: 'Overtime', amount: ot, note: otH ? `${otH} h` : '' });

  const fromSheet = pieces.some((p) => p.sheet);
  const sheetSum = (key) => Math.round(pieces.reduce((t, p) => t + num(p.sheet?.[key]), 0));

  const arrears = fromSheet
    ? (sheetSum('arrear') > 0 ? [{ id: null, name: 'Arrear', category: 'earning', amount: sheetSum('arrear'), remark: 'as per HR salary sheet' }] : [])
    : additions.map((a) => ({
      id: a.id,
      name: a.component_name,
      category: a.category === 'deduction' ? 'deduction' : 'earning',
      amount: Math.round(num(a.amount)),
      remark: a.reason || '',
    }));
  // HR's late deduction days come off the paid days (taken further down).
  const lateCut = split ? 0 : Math.min(Math.max(0, num(lateDays)), days);
  if (!fromSheet) {
    const incentiveDays = Math.max(0, days - lateCut);
    incentives.forEach((i) => {
      const full = Math.round(num(i.amount));
      const amount = monthDays ? Math.round((full * incentiveDays) / monthDays) : 0;
      if (amount <= 0) return;
      const span = incentiveDays === monthDays ? 'full month' : `${incentiveDays} of ${monthDays} days`;
      arrears.push({
        id: null,
        incentiveId: i.id,
        name: 'Incentive',
        category: 'earning',
        amount,
        remark: `${i.remark ? `${i.remark}, ` : ''}${full.toLocaleString('en-IN')}/month, ${span}`,
      });
    });
  }
  arrears.filter((a) => a.category === 'earning').forEach((a) => {
    earnings.push({ name: a.name, amount: a.amount, remark: a.remark });
  });

  let retention = retentionFor({ percent: settings?.retention_percent, probationEnd, year, month });
  let retentionAmount = Math.round((earnedGross * retention.percent) / 100);
  if (fromSheet) {
    retentionAmount = sheetSum('retention');
    const pct = earnedGross ? Math.round((retentionAmount * 100) / earnedGross) : 0;
    retention = { percent: retentionAmount ? pct : 0, chosen: retentionAmount ? pct : 0, state: retentionAmount ? 'sheet' : 'none' };
  }

  const deductions = [];
  if (pf.employee > 0) {
    deductions.push({ name: 'PF (Employee)', amount: pf.employee, note: split ? byPart((p) => p.pf.employee) : pf.capped ? 'capped' : `${RANIWALA_RULES.pfEmployeeRate}% of Basic` });
  }
  if (esic.employee > 0) {
    deductions.push({ name: 'ESIC (Employee)', amount: esic.employee, note: split ? byPart((p) => p.esic.employee) : `${RANIWALA_RULES.esicEmployeeRate}% of Basic` });
  }
  if (retentionAmount > 0) {
    deductions.push({
      name: `Retention (${retention.percent}%)`, amount: retentionAmount,
      note: fromSheet ? 'as per HR salary sheet' : `${retention.percent}% of gross, probation till ${fmtYmd(probationEnd)}`,
    });
  }
  if (diff > 0) {
    deductions.push({
      name: RANIWALA_LABELS.adjustment, amount: diff,
      note: split ? byPart((p) => num(p.diff)) : '',
    });
  }
  // A day's pay is what the employee is paid for a day: the actual gross
  // where one is set, never more than the Basic + HRA earned (less the Adj).
  const lateAmount = lateCut > 0
    ? Math.min(Math.round(((paidOnActual || structure.gross) * lateCut) / monthDays), Math.max(0, earnedGross - diff))
    : 0;
  if (lateAmount > 0) {
    deductions.push({ name: 'Late Deduction', amount: lateAmount, note: `${lateCut} day${lateCut === 1 ? '' : 's'}` });
  }
  arrears.filter((a) => a.category === 'deduction').forEach((a) => {
    deductions.push({ name: a.name, amount: a.amount, remark: a.remark });
  });

  const totalEarnings = earnings.reduce((s, e) => s + e.amount, 0);
  let left = totalEarnings - deductions.reduce((s, d) => s + d.amount, 0);

  const tdsSet = fromSheet ? Math.max(0, sheetSum('tds')) : Math.max(0, Math.round(num(settings?.tds_monthly)));
  const tds = Math.min(tdsSet, Math.max(0, left));
  if (tds > 0) deductions.push({ name: 'TDS', amount: tds, note: fromSheet ? 'as per HR salary sheet' : 'set by HR' });
  left -= tds;

  // The sheet's "Advance Balance" is what is still owed AFTER that sheet's
  // deduction (HR, 14 Oct 2026); in a two-run month the last part that has
  // one is the month's closing balance. No advances row behind it (id null),
  // so none is changed.
  const sheetAdvance = sheetSum('advance');
  const advancePieces = pieces.filter((p) => num(p.sheet?.advance) > 0 || num(p.sheet?.advanceBalance) > 0);
  const sheetClosing = advancePieces.length ? num(advancePieces[advancePieces.length - 1].sheet.advanceBalance) : 0;
  const openAdvances = fromSheet
    ? (sheetAdvance + sheetClosing > 0 ? [{ id: null, emi: sheetAdvance, balance: sheetClosing + sheetAdvance }] : [])
    : advances.filter((a) => num(a.balance) > 0);
  const advanceOpening = openAdvances.reduce((s, a) => s + num(a.balance), 0);
  let advanceDue = 0;
  const advanceLines = [];
  let advanceSkips = 0;
  openAdvances.forEach((a) => {
    // HR skipped this month's instalment: nothing taken, the balance stays.
    if (!fromSheet && advanceSkipped(a, year, month)) { advanceSkips += 1; return; }
    const due = Math.min(num(a.emi), num(a.balance));
    advanceDue += due;
    const take = Math.min(due, Math.max(0, left));
    if (take > 0) advanceLines.push({ id: a.id, amount: take });
    left -= take;
  });
  const advanceDeduction = advanceLines.reduce((s, a) => s + a.amount, 0);

  const totalDeductions = deductions.reduce((s, d) => s + d.amount, 0);

  return {
    paidDays: days - lateCut,
    paidBeforeLate: days,
    presentDays,
    lateDays: lateCut,
    lateDeduction: lateAmount,
    monthDays,
    structure,
    earnedGross,
    basic,
    hra,
    otPay: ot,
    otHours: otH,
    actualGross: paidOnActual,
    diff,
    parts: split ? pieces : null,
    arrears,
    arrearNet: arrears.reduce((s, a) => s + (a.category === 'earning' ? a.amount : -a.amount), 0),
    earnings,
    deductions,
    pf,
    esic,
    pfApplicable: pieces.some((p) => p.pfOn),
    // The month's PF rule (a two-run month's parts carry their own ticks).
    pfStatus,
    esicApplicable: pieces.some((p) => p.esicOn),
    esicStatus,
    retention: { ...retention, amount: retentionAmount, probationEnd },
    tds,
    advanceLines,
    advanceDeduction,
    advanceOpening,
    advanceBalance: advanceOpening - advanceDeduction,
    advanceSkipped: advanceSkips > 0,
    shortfall: { tds: tdsSet - tds, advance: advanceDue - advanceDeduction },
    totalEarnings,
    totalDeductions,
    netPay: totalEarnings - totalDeductions - advanceDeduction,
  };
}

/** A payslip's breakdown column, whether it arrived as JSON text or an object. */
export function parseBreakdown(slip) {
  try {
    return (typeof slip?.breakdown === 'string' ? JSON.parse(slip.breakdown) : slip?.breakdown) || { earnings: [], deductions: [] };
  } catch {
    return { earnings: [], deductions: [] };
  }
}

/**
 * Bank, PF and ESIC account details as the payslip shows them. The UAN only
 * when PF is deducted this month, the ESIC number (profiles.esic_number) only
 * when ESIC is (`pfOn` / `esicOn` null = no line at all).
 */
export function slipBankDetails(emp, pfOn, esicOn = false) {
  return {
    bankName: (emp?.bank_name || '').trim(),
    bankAcc: (emp?.bank_acc || '').trim(),
    ifsc: (emp?.ifsc_code || '').trim().toUpperCase(),
    pfOn: !!pfOn,
    uan: pfOn ? (emp?.pf_number || '').trim() : '',
    esicOn: !!esicOn,
    esicNo: esicOn ? (emp?.esic_number || '').trim() : '',
  };
}

/**
 * What a payslip stores under breakdown.raniwala — every figure the slip, the
 * Run Payroll table and the salary register show, frozen at the time payroll
 * was processed so later edits to the employee never rewrite a past slip.
 */
export function raniwalaSlipDetails(pay, { emp, settings }) {
  return {
    empCode: emp?.employee_id || '',
    fatherName: settings?.father_name || '',
    joinDate: emp?.join_date || null,
    // The month's CTC (emp is loaded as of the payroll month, withSalariesAsOf),
    // kept on the slip so a later salary change never alters it. slip_ctc is
    // the same CTC, never blanked by a revision saved without one (2 Dec 2026).
    ...((emp?.slip_ctc ?? emp?.salary_ctc) != null ? { ctc: num(emp.slip_ctc ?? emp.salary_ctc) } : {}),
    // An increment taking effect this month, shown on the slip (2 Dec 2026).
    ...(emp?.salary_increment ? { increment: emp.salary_increment } : {}),
    ...slipBankDetails(emp, pay.pfApplicable, pay.esic.applicable),
    // Why PF / ESIC is on or off this month, for the salary sheet (26 Nov 2026).
    ...(pay.pfStatus ? { pfReason: pay.parts ? 'Ticked per part (two-run month)' : statutoryReasonText(pay.pfStatus, PF_STATUS_TEXT) } : {}),
    ...(pay.esicStatus ? { esicReason: statutoryReasonText(pay.esicStatus, ESIC_STATUS_TEXT) } : {}),
    paidDays: pay.paidDays,
    monthDays: pay.monthDays,
    ...(pay.presentDays != null ? { presentDays: pay.presentDays } : {}),
    ...(pay.lateDays > 0 ? { paidBeforeLate: pay.paidBeforeLate, lateDays: pay.lateDays, lateDeduction: pay.lateDeduction } : {}),
    grossSalary: pay.structure.gross,
    basicPercent: pay.structure.basicPercent,
    hraPercent: pay.structure.hraPercent,
    fullBasic: pay.structure.basic,
    fullHra: pay.structure.hra,
    earnedGross: pay.earnedGross,
    basic: pay.basic,
    hra: pay.hra,
    overtime: pay.otPay,
    overtimeHours: pay.otHours,
    arrears: pay.arrears.map(({ name, category, amount, remark }) => ({ name, category, amount, remark })),
    arrearNet: pay.arrearNet,
    pfEmployee: pay.pf.employee,
    pfEmployer: pay.pf.employer,
    pfCapped: pay.pf.capped,
    actualGross: pay.actualGross,
    actualGrossDiff: pay.diff,
    esicApplicable: pay.esic.applicable,
    esicEmployee: pay.esic.employee,
    esicEmployer: pay.esic.employer,
    retentionPercent: pay.retention.percent,
    retentionAmount: pay.retention.amount,
    probationEndDate: pay.retention.probationEnd,
    tds: pay.tds,
    advanceOpening: pay.advanceOpening,
    advanceDeducted: pay.advanceDeduction,
    advanceBalance: pay.advanceBalance,
    ...(pay.advanceSkipped ? { advanceSkipped: true } : {}),
    // A month paid in two runs: what each run paid.
    ...(pay.parts ? { parts: pay.parts.map(partSlipDetails) } : {}),
  };
}

/** One part of a two-run month, as the slip and the part runs store it. */
export function partSlipDetails(p) {
  return {
    part: p.part,
    label: p.label,
    pfRule: p.pfRule,
    paidDays: p.paidDays,
    gross: p.gross,
    earnedGross: p.earnedGross,
    basic: p.basic,
    hra: p.hra,
    overtime: p.otPay,
    overtimeHours: p.otHours,
    pfOn: p.pfOn,
    pfEmployee: p.pf.employee,
    pfEmployer: p.pf.employer,
    pfCapped: p.pf.capped,
    esicOn: p.esicOn,
    esicApplicable: p.esic.applicable,
    esicEmployee: p.esic.employee,
    esicEmployer: p.esic.employer,
    ...(num(p.diff) > 0 ? { actualGross: num(p.actualGross), diff: num(p.diff) } : {}),
    ...(p.sheet ? { sheet: p.sheet } : {}),
  };
}

/**
 * What a month paid in parts took in PF above the new rule's monthly cap
 * (Rs.3,000 employee / Rs.3,250 employer, RANIWALA_RULES). Sept 2026's two
 * runs each applied their own ceiling, so 1–16 (old rule, up to Rs.1,800) plus
 * 17–30 can add up to more than a whole month under the new rule; HR returns
 * the employee's excess in the next month's pay (Difference page). `parts` are
 * the slip's breakdown.raniwala.parts; a part with PF off counts 0.
 */
export function raniwalaPfDifference(parts) {
  const cap = raniwalaPf(RANIWALA_RULES.pfBasicCeiling);
  const side = (key, capped) => {
    const byPart = (parts || []).map((p) => (p.pfOn === false ? 0 : num(p[key])));
    const total = byPart.reduce((t, v) => t + v, 0);
    return { byPart, total, cap: capped, diff: Math.max(0, total - capped) };
  };
  return { employee: side('pfEmployee', cap.employee), employer: side('pfEmployer', cap.employer) };
}

/** The reverse: a stored part line back into the shape calcRaniwalaPay adds up. */
export function partFromLine(line, part) {
  return {
    part: part.part,
    label: part.label,
    pfRule: line.pfRule,
    paidDays: num(line.paidDays),
    gross: num(line.gross),
    earnedGross: num(line.earnedGross),
    basic: num(line.basic),
    hra: num(line.hra),
    otPay: num(line.overtime),
    otHours: num(line.overtimeHours),
    pfOn: line.pfOn !== false,
    esicOn: line.esicOn !== false,
    pf: { capped: !!line.pfCapped, employee: num(line.pfEmployee), employer: num(line.pfEmployer) },
    esic: { applicable: !!line.esicApplicable, employee: num(line.esicEmployee), employer: num(line.esicEmployer) },
    actualGross: num(line.actualGross),
    diff: num(line.diff),
    sheet: line.sheet || null,
  };
}
