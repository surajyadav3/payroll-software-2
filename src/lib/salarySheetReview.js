// Salary sheet review (Raniwala Run Payroll › Salary Sheet): the checks run
// over every line of the sheet before HR finalizes the month. Each finding
// points at a sheet column so the review grid can colour that cell.
//
// Levels: 'error' stops Finalize (the pay would be wrong), 'warn' is shown and
// HR confirms past it, 'info' is only a note (e.g. HR changed the paid days).
//
// A line is { id, name, leaver, record, emp, pay, autoDays, hrDays }:
//   record   the salary sheet row (column name → value), the same object the
//            Excel download is built from, so what is checked is what downloads
//   emp      the employee record now (UAN, ESIC no., IFSC)
//   pay      the draft calculation (calcRaniwalaPay) — null once processed
//   autoDays paid days worked out from attendance; hrDays what HR typed (or undefined)

import { evalFormula } from './salarySheetExport.js';
import { RANIWALA_RULES } from './raniwalaPayroll.js';

export const LEVEL_RANK = { error: 3, warn: 2, info: 1 };

/** Every kind of finding, in the order the filter chips show them. */
export const ANOMALY_TYPES = {
  'no-gross': { level: 'error', label: 'No gross salary' },
  'negative-net': { level: 'error', label: 'Negative net pay' },
  'days-over': { level: 'error', label: 'Paid days over month days' },
  stale: { level: 'error', label: 'Salary changed after processing' },
  mismatch: { level: 'error', label: 'Does not add up' },
  'pf-off-compulsory': { level: 'warn', label: 'PF off though compulsory' },
  'esic-off-covered': { level: 'warn', label: 'ESIC off though covered' },
  'no-bank': { level: 'warn', label: 'No bank account' },
  'no-ifsc': { level: 'warn', label: 'No IFSC' },
  'dup-bank': { level: 'warn', label: 'Bank account shared' },
  'no-days': { level: 'warn', label: 'No paid days' },
  'zero-net': { level: 'warn', label: 'Net pay ₹0' },
  'no-attendance': { level: 'warn', label: 'Paid without attendance' },
  shortfall: { level: 'warn', label: 'TDS / advance not fully taken' },
  'retention-date': { level: 'warn', label: 'Retention without probation date' },
  'no-uan': { level: 'warn', label: 'PF without UAN' },
  'no-esic-no': { level: 'warn', label: 'ESIC without ESIC no.' },
  'net-jump': { level: 'warn', label: 'Net pay far from last month' },
  'esic-forced': { level: 'info', label: 'ESIC set Yes by HR' },
  'hr-days': { level: 'info', label: 'Paid days set by HR' },
  late: { level: 'info', label: 'Late deduction' },
};

/** Net pay this far off last month's (either way) is flagged. */
export const NET_JUMP_RATIO = 0.25;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const blank = (v) => String(v ?? '').trim() === '';
const rupees = (n) => `₹${Math.round(num(n)).toLocaleString('en-IN')}`;

/**
 * `{ [lineId]: [{ code, level, key, text }] }` for every line with a finding.
 * `prevNet` is last month's net pay per employee id, `stale` the employees
 * whose salary changed after the month was processed ({ id, slipGross, gross }).
 * `ties` (lib/raniwalaSheetFormulas SHEET_TIES) are columns that must add up
 * from the line's other columns by `formulas`; a line's `parts` (two-run
 * month) allows ₹1 per extra part on the ones worked out per part.
 */
export function reviewAnomalies(lines, { prevNet = {}, stale = [], ties = [], formulas = {} } = {}) {
  const out = {};
  const add = (id, code, key, text) => {
    (out[id] || (out[id] = [])).push({ code, level: ANOMALY_TYPES[code].level, key, text });
  };

  // Accounts used by more than one employee on this sheet.
  const byAccount = {};
  lines.forEach((l) => {
    const acc = String(l.record['BANK ACCOUNT NO'] ?? '').replace(/\s+/g, '');
    if (acc) (byAccount[acc] || (byAccount[acc] = [])).push(l);
  });
  const staleById = Object.fromEntries(stale.map((s) => [s.id, s]));

  lines.forEach((l) => {
    const r = l.record;
    const gross = num(r['GROSS SALARY']);
    const net = num(r['NET PAY']);
    const paid = num(r['PAID DAYS']);
    const monthDays = num(r['MONTH DAYS']);
    const present = r['PRESENT DAYS'];

    if (gross <= 1) add(l.id, 'no-gross', 'GROSS SALARY', 'No gross salary on the employee record (₹0 or the ₹1 placeholder)');
    if (net < 0) add(l.id, 'negative-net', 'NET PAY', `Deductions are more than the pay by ${rupees(-net)}`);
    if (monthDays && paid > monthDays) add(l.id, 'days-over', 'PAID DAYS', `${paid} paid days in a ${monthDays}-day month`);
    if (staleById[l.id]) {
      const s = staleById[l.id];
      add(l.id, 'stale', 'GROSS SALARY', `Salary changed after processing: payslip has ${rupees(s.slipGross)}, record now ${rupees(s.gross)}`);
    }

    if (blank(r['BANK ACCOUNT NO'])) add(l.id, 'no-bank', 'BANK ACCOUNT NO', 'No bank account on the employee record');
    else if (l.emp && blank(l.emp.ifsc_code)) add(l.id, 'no-ifsc', 'IFSC', 'Bank account has no IFSC code');
    const acc = String(r['BANK ACCOUNT NO'] ?? '').replace(/\s+/g, '');
    const sharing = acc ? (byAccount[acc] || []).filter((o) => o.id !== l.id) : [];
    if (sharing.length) add(l.id, 'dup-bank', 'BANK ACCOUNT NO', `Same account as ${sharing.map((o) => o.name).join(', ')}`);

    if (paid <= 0 && !l.leaver && gross > 1) add(l.id, 'no-days', 'PAID DAYS', 'No paid days this month');
    if (net === 0 && paid > 0) add(l.id, 'zero-net', 'NET PAY', 'Paid days but nothing to pay');
    if (present !== '' && present != null && num(present) === 0 && paid > 0) {
      add(l.id, 'no-attendance', 'PRESENT DAYS', `${paid} days paid with no day attended`);
    }

    if (l.pay?.shortfall?.tds > 0) add(l.id, 'shortfall', 'TDS', `Pay too low: TDS short by ${rupees(l.pay.shortfall.tds)}`);
    if (l.pay?.shortfall?.advance > 0) add(l.id, 'shortfall', 'ADVANCE DEDUCTED', `Pay too low: advance short by ${rupees(l.pay.shortfall.advance)} (stays in the balance)`);
    if (l.pay?.retention?.state === 'no-date') add(l.id, 'retention-date', 'RETENTION', 'Retention picked but no probation completion date — nothing is held back');

    if (num(r['PF EMPLOYEE']) > 0 && l.emp && blank(l.emp.pf_number)) add(l.id, 'no-uan', 'PF EMPLOYEE', 'PF deducted but no UAN on the employee record');
    if (num(r['ESIC EMPLOYEE']) > 0 && l.emp && blank(l.emp.esic_number)) add(l.id, 'no-esic-no', 'ESIC EMPLOYEE', 'ESIC deducted but no ESIC number on the employee record');

    const prev = prevNet[l.id];
    if (prev != null && num(prev) > 0 && net > 0 && Math.abs(net - num(prev)) / num(prev) > NET_JUMP_RATIO) {
      const pct = Math.round(((net - num(prev)) / num(prev)) * 100);
      add(l.id, 'net-jump', 'NET PAY', `Last month ${rupees(prev)} (${pct > 0 ? '+' : ''}${pct}%)`);
    }

    // Every total on the line adds up from its own columns.
    const get = (k) => num(r[k]);
    ties.forEach((t) => {
      if (!formulas[t.key] || !(t.key in r)) return;
      let expected;
      try { expected = evalFormula(formulas[t.key], get); } catch { return; }
      const slack = (t.perPart && num(l.parts) > 1 ? num(l.parts) - 1 : 0) + 0.005;
      if (typeof expected === 'number' && Math.abs(expected - num(r[t.key])) > slack) {
        add(l.id, 'mismatch', t.key, `Does not add up: ${t.label} = ${rupees(expected)}, sheet has ${rupees(r[t.key])}`);
      }
    });

    // PF / ESIC against the statutory limits (on the full-month Basic).
    const fullBasic = num(r['BASIC (FULL MONTH)']);
    const reason = (k) => (r[k] ? ` — ${r[k]}` : '');
    if (r['PF (Y/N)'] === 'N' && paid > 0 && fullBasic > 0 && fullBasic <= RANIWALA_RULES.pfBasicCeiling) {
      add(l.id, 'pf-off-compulsory', 'PF (Y/N)', `No PF although Basic ${rupees(fullBasic)} is ₹${RANIWALA_RULES.pfBasicCeiling.toLocaleString('en-IN')} or less${reason('PF REASON')}`);
    }
    if (r['ESIC (Y/N)'] === 'N' && paid > 0 && fullBasic > 0 && fullBasic <= RANIWALA_RULES.esicBasicLimit) {
      add(l.id, 'esic-off-covered', 'ESIC (Y/N)', `No ESIC although Basic ${rupees(fullBasic)} is ₹${RANIWALA_RULES.esicBasicLimit.toLocaleString('en-IN')} or less${reason('ESIC REASON')}`);
    }
    if (r['ESIC (Y/N)'] === 'Y' && fullBasic > RANIWALA_RULES.esicBasicLimit) {
      add(l.id, 'esic-forced', 'ESIC (Y/N)', `ESIC above the ₹${RANIWALA_RULES.esicBasicLimit.toLocaleString('en-IN')} Basic limit${reason('ESIC REASON')}`);
    }

    if (l.hrDays !== undefined && l.autoDays !== undefined && num(l.hrDays) !== num(l.autoDays)) {
      add(l.id, 'hr-days', 'PAID DAYS', `Set by HR — attendance gives ${l.autoDays}`);
    }
    if (num(r['LATE DEDUCTION DAYS']) > 0) add(l.id, 'late', 'LATE DEDUCTION DAYS', `${r['LATE DEDUCTION DAYS']} day(s) taken off for late coming`);
  });
  return out;
}

/** The worst level among a line's findings (null when it has none). */
export function worstLevel(findings = []) {
  return findings.reduce((w, f) => (!w || LEVEL_RANK[f.level] > LEVEL_RANK[w] ? f.level : w), null);
}

/** `{ error, warn, info, byCode: { [code]: lines } }` over the whole sheet. */
export function anomalyCounts(byLine) {
  const counts = { error: 0, warn: 0, info: 0, byCode: {} };
  Object.values(byLine).forEach((findings) => {
    const levels = new Set(findings.map((f) => f.level));
    levels.forEach((lv) => { counts[lv] += 1; });
    new Set(findings.map((f) => f.code)).forEach((c) => { counts.byCode[c] = (counts.byCode[c] || 0) + 1; });
  });
  return counts;
}
