import { useState, useEffect, useRef } from 'react';
import { Link } from 'react-router-dom';
import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { useOutletView } from '@/context/OutletViewContext';
import { fmt, getInitials, getAvatarColor, monthLabel, todayStr, scopedToOutlet, fullName } from '@/lib/helpers';
import {
  RANIWALA_RULES, RANIWALA_LABELS, calcRaniwalaPay, raniwalaPfMandatory, probationEndDate, advanceEligibility,
  raniwalaPfStatus, pfMonthKey, PF_STATUS_TEXT, raniwalaEsicStatus, ESIC_STATUS_TEXT, statutoryReasonText,
  advanceMonthKey, advanceSkipped, advanceLastMonth,
  raniwalaSlipDetails, parseBreakdown, fmtYmd, monthEndDate, isRaniwalaFactoryOutlet, factoryOtSeparate, raniwalaShownCtc,
} from '@/lib/raniwalaPayroll';
import { savePayrollSettings } from '@/services/payrollSettingsService';
import { fetchReleasedOt, releaseOt, holdOt } from '@/services/payrollService';
import { createSalaryAddition, deleteSalaryAddition } from '@/services/salaryAdditionsService';
import { createAdvance, updateAdvance, setAdvanceSkipMonths } from '@/services/advanceService';
import RaniwalaStructureGuide from './RaniwalaStructureGuide';
import RaniwalaPartRun from './RaniwalaPartRun';
import RaniwalaRetentionPanel, { RetentionPicker } from './RaniwalaRetentionPanel';
import RaniwalaSalaryReview from './RaniwalaSalaryReview';
import { buildSalaryWorkbook, downloadWorkbook } from '@/lib/salarySheetExport';
import {
  TOTAL_EARNINGS_COL, ADJUSTMENT_COL, CTC_COL, EARNED_CTC_COL, EARNED_GROSS_COL, ARREAR_PLUS_COL, ARREAR_MINUS_COL,
  PF_COLS, ESIC_COLS, SHEET_FORMULAS, SHEET_TIES, OT_SHEET_FORMULAS, salarySheetRecord, earnedCtcOf,
} from '@/lib/raniwalaSheetFormulas';

const muted = { color: 'var(--text-muted)' };
const small = { fontSize: 11, ...muted };
const money = (n, sign = '') => (n ? sign + fmt(n) : '—');

// Under a leaver's name: their last day, and where it comes from.
const leaverNote = (emp) => {
  if (emp.exit_from_attendance) return `Inactive · last attendance ${fmtYmd(emp.exit_date)}`;
  return emp.exit_date < todayStr() ? `Left · last day ${fmtYmd(emp.exit_date)}` : `Leaving · last day ${fmtYmd(emp.exit_date)}`;
};

// HR's wording for a one-month entry, and which way each one moves pay.
const ARREAR_ITEMS = [
  { name: 'Arrear', category: 'earning' },
  { name: 'Incentive', category: 'earning' },
  { name: 'Previous month due', category: 'earning' },
  { name: 'Previous month deduction', category: 'deduction' },
  { name: 'Other', category: 'earning' },
];

/** One table/register row from a draft (not yet processed) pay calculation. */
const draftView = ({ emp, settings, pay }) => ({
  key: emp.id,
  profileId: emp.id,
  name: fullName(emp),
  dept: emp.department || '',
  designation: emp.designation || '',
  d: raniwalaSlipDetails(pay, { emp, settings }),
  totalEarnings: pay.totalEarnings,
  totalDeductions: pay.totalDeductions + pay.advanceDeduction,
  net: pay.netPay,
});

/** The same row from a processed payslip. */
const slipView = (slip) => ({
  key: slip.id,
  profileId: slip.profile_id,
  name: slip.emp_name,
  dept: slip.department || '',
  designation: slip.designation || '',
  d: parseBreakdown(slip).raniwala || {},
  totalEarnings: slip.gross_earnings,
  totalDeductions: slip.total_deductions + slip.advance_deduction,
  net: slip.net_pay,
  slip,
});

/** The month's cost to the company: everything earned plus the employer's PF and ESIC. */
const ctcOf = earnedCtcOf;

// Salary sheet column names and formulas: lib/raniwalaSheetFormulas.

// HR, 29 Oct 2026: the All Outlets sheet leaves the Factory out (it has its
// own sheet) and lists HDFC Bank accounts first, then the other banks.
const isFactoryOutlet = isRaniwalaFactoryOutlet;
const isHdfc = ({ bankName, ifsc }) => /hdfc/i.test(bankName || '') || /^HDFC/i.test(ifsc || '');

const arrearRemark = (d) => (d.arrears || []).map((a) => (a.remark ? `${a.name}: ${a.remark}` : a.name)).join('; ');

/**
 * The bank account for the salary sheet: the one on the employee record NOW
 * (user, 31 Oct 2026: an account the employee updates shows on the sheet),
 * taken as a set (name, a/c, IFSC) so a new account never gets the old IFSC.
 * Only when the record has no account is the one frozen on the slip used.
 */
const sheetBank = (v, emp) => {
  const fromEmp = (emp?.bank_acc || '').trim();
  const src = fromEmp
    ? { bankName: emp.bank_name, bankAcc: emp.bank_acc, ifsc: emp.ifsc_code }
    : { bankName: v.d.bankName, bankAcc: v.d.bankAcc, ifsc: v.d.ifsc };
  return { bankName: (src.bankName || '').trim(), bankAcc: (src.bankAcc || '').trim(), ifsc: (src.ifsc || '').trim() };
};

/**
 * Employees whose salary for the month (as now on record, effective-dated)
 * differs from what their processed payslip was worked out on — HR changed
 * it after processing. Not for a two-run month (its parts carry the gross).
 */
const staleSalaries = (views, empById) => views.flatMap((v) => {
  const emp = empById[v.profileId];
  if (!emp || !v.slip) return [];
  const gross = Number(emp.ctc) || 0;
  const slipGross = Number(v.d.grossSalary) || 0;
  // The slip records an actual gross only when it is below the gross.
  const actual = Number(emp.actual_gross) > 0 && Number(emp.actual_gross) < gross ? Number(emp.actual_gross) : 0;
  const slipActual = Number(v.d.actualGross) || 0;
  if (Math.round(gross) === Math.round(slipGross) && Math.round(actual) === Math.round(slipActual)) return [];
  return [{ id: v.profileId, name: v.name, code: v.d.empCode, slipGross, gross, slipActual, actual }];
});

// HR's salary sheet line: salarySheetRecord (lib/raniwalaSheetFormulas).

// Column order of the salary sheet, in coloured sections (lib/salarySheetExport).
const SHEET_SECTIONS = [
  { title: 'EMPLOYEE', color: 'FF1F3864', tint: 'FFD9E1F2', keys: ['EMP CODE', 'EMPLOYEE NAME', 'DIVISION', 'DEPARTMENT', 'OUTLET', 'BANK NAME', 'BANK ACCOUNT NO', 'IFSC'] },
  // User, 27 Nov 2026: the days (paid days) right after the bank account no.
  { title: 'DAYS', color: 'FF595959', tint: 'FFEDEDED', keys: ['MONTH DAYS', 'PRESENT DAYS', 'LATE DEDUCTION DAYS', 'PAID DAYS'] },
  // HR, 30 Oct 2026: all full-month figures together, Basic / HRA right
  // after CTC, gross and actual gross; then the month's earned figures.
  { title: 'SALARY (FULL MONTH)', color: 'FF2F5597', tint: 'FFDDEBF7', keys: [CTC_COL, 'GROSS SALARY', 'ACTUAL GROSS', 'BASIC (FULL MONTH)', 'HRA (FULL MONTH)'] },
  { title: 'EARNED (THIS MONTH)', color: 'FF375623', tint: 'FFE2EFDA', keys: [EARNED_CTC_COL, EARNED_GROSS_COL] },
  { title: 'EARNINGS (THIS MONTH)', color: 'FF548235', tint: 'FFE2EFDA', keys: ['BASIC', 'HRA', 'OVERTIME', ARREAR_PLUS_COL, 'ARREAR REMARK', TOTAL_EARNINGS_COL] },
  // User, 26 Nov 2026: PF and ESIC are the main deductions — whether each is
  // on and why, the UAN / ESIC no. and the wage, right before the amounts.
  { title: 'PF & ESIC', color: 'FF0070C0', tint: 'FFDEEAF6', keys: [...PF_COLS, ...ESIC_COLS] },
  { title: 'DEDUCTIONS (THIS MONTH)', color: 'FFC00000', tint: 'FFFCE4E4', keys: ['PF EMPLOYEE', 'ESIC EMPLOYEE', ARREAR_MINUS_COL, 'ADVANCE DEDUCTED', 'TDS', 'LATE DEDUCTION', ADJUSTMENT_COL, 'RETENTION', 'TOTAL DEDUCTIONS'] },
  { title: 'NET PAY', color: 'FF203864', tint: 'FFFFF2CC', keys: ['NET PAY'] },
  { title: 'COMPANY CONTRIBUTION', color: 'FF7030A0', tint: 'FFEADCF4', keys: ['PF EMPLOYER', 'ESIC EMPLOYER'] },
  { title: 'ADVANCE (LOAN)', color: 'FFBF8F00', tint: 'FFFFF2CC', keys: ['ADVANCE OPENING', 'ADVANCE BALANCE'] },
];

const R = RANIWALA_RULES;
const SHEET_NOTES = [
  ['EMP CODE', 'Employee code.'],
  ['EMPLOYEE NAME', 'Employee name.'],
  ['DIVISION', 'Division from the employee record.'],
  ['DEPARTMENT', 'Department from the employee record.'],
  ['OUTLET', 'Outlet the employee works at.'],
  ['BANK NAME', 'Bank the salary is paid into, as on the employee record now (an account the employee updated shows here).'],
  ['BANK ACCOUNT NO', 'Bank account number the salary is paid into, as on the employee record now.'],
  ['IFSC', 'IFSC code of that bank account, as on the employee record now (HR / HR Support fill it on the employee or by Master Report import).'],
  ['MONTH DAYS', 'Calendar days in the month.'],
  ['PRESENT DAYS', 'Days actually attended (Present, Late, Travel, Show Visit; Half Day = 0.5), weekly offs worked included.'],
  ['LATE DEDUCTION DAYS', 'Days HR took off the paid days for late coming.'],
  ['PAID DAYS', 'Days paid: present days, weekly offs, holidays and paid leave, less the late deduction days.'],
  [CTC_COL, 'The employee\'s monthly CTC in force for this month (an increment effective from this month or earlier counts). Sept and Oct 2026: an employee with neither PF nor ESIC this month shows the gross salary as CTC. Blank = no CTC filled.'],
  ['GROSS SALARY', `Monthly gross salary in force for this month (an increment effective from this month or earlier counts). Basic/HRA, PF and ESIC are worked out on this. Gross below ₹${R.splitThreshold.toLocaleString('en-IN')} splits ${R.belowSplit.basic}% Basic / ${R.belowSplit.hra}% HRA; ₹${R.splitThreshold.toLocaleString('en-IN')} or more splits ${R.atOrAboveSplit.basic}/${R.atOrAboveSplit.hra}.`],
  ['ACTUAL GROSS', `Only for staff paid a lower fixed amount than the gross. Blank = paid on the gross. The difference for the days paid is the ${ADJUSTMENT_COL} deduction.`],
  ['BASIC (FULL MONTH)', 'Basic for a full month from the gross salary.'],
  ['HRA (FULL MONTH)', 'HRA for a full month from the gross salary.'],
  [EARNED_CTC_COL, `Cost to the company for this month: ${TOTAL_EARNINGS_COL.toLowerCase()} + PF employer + ESIC employer.`],
  [EARNED_GROSS_COL, 'Gross earned this month = gross salary × paid days (before the late deduction) ÷ month days (Basic + HRA earned).'],
  ['BASIC', 'Basic earned this month = full-month Basic × paid days (before the late deduction) ÷ month days.'],
  ['HRA', 'HRA earned this month = full-month HRA × paid days (before the late deduction) ÷ month days.'],
  ['OVERTIME', 'Overtime pay for approved overtime hours.'],
  [ARREAR_PLUS_COL, 'One-month entries added to pay: arrear, incentive, previous-month dues.'],
  ['ARREAR REMARK', 'What each arrear / incentive entry is for.'],
  [TOTAL_EARNINGS_COL, `Basic + HRA + overtime + ${ARREAR_PLUS_COL.toLowerCase()}.`],
  ['PF (Y/N)', `Y when PF is deducted this month. Compulsory for a full-month Basic of ₹${R.pfBasicCeiling.toLocaleString('en-IN')} or less; above that, on with a UAN or HR's tick; HR's Yes / No from a month on (employee Change Salary or a Master Report import) wins; HR can switch a single month off.`],
  ['PF REASON', 'Why PF is on or off this month.'],
  ['UAN', 'PF account number (UAN).'],
  ['PF WAGE', `The amount PF is worked out on: Basic earned this month, up to ₹${R.pfBasicCeiling.toLocaleString('en-IN')} (₹15,000 under the old rule before 17 Sep 2026). 0 when PF is off.`],
  ['ESIC (Y/N)', `Y when ESIC is deducted this month: full-month Basic of ₹${R.esicBasicLimit.toLocaleString('en-IN')} or less, unless HR set Yes / No from a month on (employee Change Salary or a Master Report import).`],
  ['ESIC REASON', 'Why ESIC is on or off this month.'],
  ['ESIC NO', 'ESIC insurance number.'],
  ['ESIC WAGE', 'The amount ESIC is worked out on: the whole Basic earned this month. 0 when ESIC is off.'],
  ['PF EMPLOYEE', `${R.pfEmployeeRate}% of the PF wage. Deducted from the employee.`],
  ['ESIC EMPLOYEE', `${R.esicEmployeeRate}% of the ESIC wage. Deducted from the employee.`],
  [ARREAR_MINUS_COL, 'One-month entries taken off pay: previous-month deduction and the like.'],
  ['ADVANCE DEDUCTED', 'This month\'s instalment of the salary advance (loan).'],
  ['TDS', 'Income tax deducted at source, as set by HR.'],
  ['LATE DEDUCTION', 'Pay for the late deduction days: gross (actual gross where set) ÷ month days × late deduction days. Basic / HRA / PF are on the days before this cut.'],
  [ADJUSTMENT_COL, `Adj (${RANIWALA_LABELS.adjustment}): gross minus actual gross, for the days paid. Only for actual-gross staff. PF / ESIC stay on the full gross; this brings take-home pay down to the actual gross.`],
  ['RETENTION', 'Share of gross held back during probation (0, 5 or 10%).'],
  ['TOTAL DEDUCTIONS', 'PF + ESIC + arrear deduction + advance + TDS + late deduction + adj + retention.'],
  ['NET PAY', `Paid to the employee = ${TOTAL_EARNINGS_COL.toLowerCase()} − total deductions.`],
  ['PF EMPLOYER', `Company's PF, ${R.pfEmployerRate}% of the PF wage. Not deducted from the employee.`],
  ['ESIC EMPLOYER', `Company's ESIC, ${R.esicEmployerRate}% of the ESIC wage. Not deducted from the employee.`],
  ['ADVANCE OPENING', 'Advance (loan) balance before this month\'s deduction.'],
  ['ADVANCE BALANCE', 'Advance (loan) balance still to recover after this month.'],
];

const SHEET_NOTE_BY_KEY = Object.fromEntries(SHEET_NOTES);

/** What the retention choice means for this employee this month, in words. */
function retentionNote(retention) {
  if (retention.state === 'active') return `On probation till ${fmtYmd(retention.probationEnd)}`;
  if (retention.state === 'closed') return `Probation completed ${fmtYmd(retention.probationEnd)} — retention closed`;
  if (retention.state === 'no-date') return 'Set the probation completion date';
  return retention.probationEnd ? `Probation till ${fmtYmd(retention.probationEnd)}` : 'Not on probation';
}

function Section({ title, hint, children }) {
  return (
    <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14, marginTop: 14 }}>
      <div style={{ fontWeight: 700, fontSize: 13 }}>{title}</div>
      {hint ? <div style={{ ...small, marginBottom: 10 }}>{hint}</div> : <div style={{ height: 8 }} />}
      {children}
    </div>
  );
}

export function EmployeePayrollModal({ row, tenant, profile, month, year, additions, advances, onClose, onSettingsSaved, onAdditionsChanged, onAdvancesChanged }) {
  const { emp, settings, inputs } = row;
  const [form, setForm] = useState(() => ({
    father_name: settings?.father_name || '',
    probation_end_date: settings?.probation_end_date || '',
    retention_percent: Number(settings?.retention_percent) || 0,
    tds_monthly: Number(settings?.tds_monthly) || 0,
    pf_applicable: settings?.pf_applicable !== false,
    esic_applicable: settings?.esic_applicable !== false,
    pf_off_months: settings?.pf_off_months || [],
  }));
  // Every change is saved by itself: 'saved' | 'saving' | 'blocked' | 'error'.
  const savedForm = useRef(JSON.stringify(form));
  const [status, setStatus] = useState('saved');
  const [closing, setClosing] = useState(false);
  const [arrear, setArrear] = useState({ item: 'Arrear', other: '', category: 'earning', amount: '', remark: '' });
  const [newAdvance, setNewAdvance] = useState({ amount: '', emi: '', remarks: '' });
  const [emiEdits, setEmiEdits] = useState({});
  const [skipSaving, setSkipSaving] = useState(null);

  const probationEnd = probationEndDate(emp, form);
  // HR's Yes / No from a month on: employee Change Salary or a Master Report import (set there, not here).
  const calcSettings = { ...form, pf_switches: settings?.pf_switches || [], esic_switches: settings?.esic_switches || [] };
  const pay = calcRaniwalaPay({ ...inputs, settings: calcSettings, probationEnd });
  // A UAN keeps PF on for good; HR can only switch a single month off.
  const uanOnFile = !!inputs.uan;
  const pfStatus = raniwalaPfStatus({ gross: inputs.gross, uan: uanOnFile, settings: calcSettings, year, month, ctc: inputs.ctc });
  // CTC = Gross: no PF above the compulsory Basic (raniwalaCtcIsGross).
  const pfCtcGross = pfStatus.reason === 'ctc-gross';
  const pfSheet = pfStatus.reason === 'sheet-on' || pfStatus.reason === 'sheet-off'
    || (pfStatus.reason === 'off-month' && (settings?.pf_switches || []).length > 0);
  // The sheet's decision takes the place of the compulsory rule.
  const pfMandatory = !pfSheet && raniwalaPfMandatory(inputs.gross);
  const esicStatus = raniwalaEsicStatus({ gross: inputs.gross, settings: calcSettings, year, month });
  const monthKey = pfMonthKey(year, month);
  const pfOffThisMonth = (form.pf_off_months || []).includes(monthKey);
  const otherPfOffMonths = (form.pf_off_months || []).filter((k) => k !== monthKey);
  const setPfOffThisMonth = (off) => setForm({
    ...form,
    pf_off_months: off ? [...otherPfOffMonths, monthKey].sort() : otherPfOffMonths,
  });
  const eligibility = advanceEligibility(emp.join_date, todayStr());
  const probationOver = !!probationEnd && probationEnd <= monthEndDate(year, month);
  const monthText = monthLabel(month, year);

  const blocked = form.retention_percent > 0 && !probationEnd;

  // Saves the details form; true when it is saved (or nothing to save).
  const persist = async (f) => {
    const json = JSON.stringify(f);
    if (json === savedForm.current) return true;
    setStatus('saving');
    // The rate goes out only once HR picked one here (None included), so
    // saving a name or TDS does not count as deciding retention.
    const { _picked, ...patch } = f;
    if (!_picked) delete patch.retention_percent;
    const { data, error } = await savePayrollSettings(tenant.id, emp.id, patch);
    if (error) {
      setStatus('error');
      showToast('Could not save: ' + error.message, 'error');
      return false;
    }
    savedForm.current = json;
    setStatus('saved');
    onSettingsSaved(data);
    return true;
  };

  useEffect(() => {
    if (JSON.stringify(form) === savedForm.current) return undefined;
    if (blocked) { setStatus('blocked'); return undefined; }
    setStatus('saving');
    const t = setTimeout(() => { persist(form); }, 700);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, blocked]);

  // Each returns true when done (or nothing to do), so closing can go on.
  const addArrear = async () => {
    const name = arrear.item === 'Other' ? arrear.other.trim() : arrear.item;
    if (!name) { showToast('Name the item', 'error'); return false; }
    if (!(Number(arrear.amount) > 0)) { showToast('Enter the amount', 'error'); return false; }
    const { error } = await createSalaryAddition(tenant.id, profile.id, {
      profile_id: emp.id, component_name: name, category: arrear.category, amount: arrear.amount,
      is_recurring: false, effective_month: month + 1, effective_year: year, reason: arrear.remark.trim(),
    });
    if (error) { showToast('Could not add: ' + error.message, 'error'); return false; }
    setArrear({ item: 'Arrear', other: '', category: 'earning', amount: '', remark: '' });
    onAdditionsChanged();
    return true;
  };

  const removeArrear = async (id) => {
    const { error } = await deleteSalaryAddition(id);
    if (error) return showToast('Could not remove: ' + error.message, 'error');
    onAdditionsChanged();
  };

  const giveAdvance = async () => {
    const amount = Number(newAdvance.amount), emi = Number(newAdvance.emi);
    if (!(amount > 0)) { showToast('Enter the advance amount', 'error'); return false; }
    if (!(emi > 0) || emi > amount) { showToast('The monthly deduction must be between ₹1 and the advance amount', 'error'); return false; }
    const { error } = await createAdvance({ tenantId: tenant.id, profile_id: emp.id, type: 'Salary Advance', amount, emi, remarks: newAdvance.remarks });
    if (error) { showToast(error.message, 'error'); return false; }
    setNewAdvance({ amount: '', emi: '', remarks: '' });
    showToast('Advance recorded', 'success');
    onAdvancesChanged();
    return true;
  };

  const emiChanged = (adv) => emiEdits[adv.id] !== undefined && emiEdits[adv.id] !== '' && Number(emiEdits[adv.id]) !== Number(adv.emi);
  const changeEmi = async (adv) => {
    if (!emiChanged(adv)) return true;
    const emi = Number(emiEdits[adv.id]);
    if (!(emi > 0) || emi > adv.amount) { showToast('The monthly deduction must be between ₹1 and the advance amount', 'error'); return false; }
    const { error } = await updateAdvance(adv.id, { ...adv, emi });
    if (error) { showToast(error.message, 'error'); return false; }
    setEmiEdits((prev) => { const rest = { ...prev }; delete rest[adv.id]; return rest; });
    showToast('Monthly deduction updated', 'success');
    onAdvancesChanged();
    return true;
  };

  // Skip (or take again) this month's instalment. A skipped month takes
  // nothing and the balance is recovered from the next month on, so the last
  // instalment moves one month later. Saved at once.
  const toggleSkip = async (adv) => {
    const key = advanceMonthKey(year, month);
    const current = adv.skip_months || [];
    const skip = !current.includes(key);
    setSkipSaving(adv.id);
    const { error } = await setAdvanceSkipMonths(adv.id, skip ? [...current, key] : current.filter((k) => k !== key));
    setSkipSaving(null);
    if (error) { showToast(error.message, 'error'); return; }
    showToast(skip
      ? `${monthText} instalment skipped — it is deducted one month later`
      : `${monthText} instalment will be deducted`, 'success');
    onAdvancesChanged();
  };

  const lastMonthText = (adv) => {
    const last = advanceLastMonth(adv, year, month);
    return last ? monthLabel(last.month, last.year) : '—';
  };

  // Closing keeps everything typed: the details, an arrear or advance filled
  // in but not added yet, a changed monthly deduction. Anything that cannot
  // be saved keeps the pop-up open with the reason.
  const close = async () => {
    if (closing) return;
    if (blocked) {
      return showToast('Set the probation completion date for the retention, or pick no retention, before closing', 'error');
    }
    setClosing(true);
    let ok = await persist(form);
    if (ok && (Number(arrear.amount) > 0 || (arrear.item === 'Other' && arrear.other.trim()))) ok = await addArrear();
    for (const adv of advances) if (ok) ok = await changeEmi(adv);
    if (ok && (Number(newAdvance.amount) > 0 || Number(newAdvance.emi) > 0)) {
      ok = eligibility.eligible ? await giveAdvance() : true;
    }
    setClosing(false);
    if (ok) onClose();
  };

  return (
    <Modal
      show onClose={close} width="760px"
      title={`Payroll details — ${fullName(emp)}${emp.employee_id ? ` (${emp.employee_id})` : ''}`}
      footer={<>
        <span style={{ marginRight: 'auto', fontSize: 12, color: status === 'error' || status === 'blocked' ? 'var(--danger)' : 'var(--text-muted)' }}>
          {status === 'saving' && <><i className="fas fa-spinner fa-spin" /> Saving…</>}
          {status === 'saved' && <><i className="fas fa-check" /> Saved automatically</>}
          {status === 'blocked' && 'Set the probation completion date to save the retention'}
          {status === 'error' && 'Not saved — check the details'}
        </span>
        <button className="btn btn-primary" onClick={close} disabled={closing}>
          <i className="fas fa-save" /> {closing ? 'Saving…' : 'Save'}
        </button>
      </>}
    >
      <div className="form-row">
        <div className="form-group">
          <label className="form-label">Date of joining</label>
          <input className="form-input" value={fmtYmd(emp.join_date)} readOnly disabled />
        </div>
      </div>

      <Section title="Probation and retention" hint="Retention is a share of gross held back only during probation. From the month probation completes it is 0 again by itself.">
        <div className="form-row">
          <div className="form-group">
            <label className="form-label">Probation completion date</label>
            <input className="form-input" type="date" value={form.probation_end_date}
              onChange={(e) => setForm({ ...form, probation_end_date: e.target.value })} />
            <div className="form-hint">
              {form.probation_end_date
                ? (probationOver ? `Probation is complete for ${monthText}.` : `On probation through ${monthText}.`)
                : probationEnd
                  ? `Blank uses joining date + ${Number(emp.probation_months) > 0 ? emp.probation_months : RANIWALA_RULES.probationMonths} months: ${fmtYmd(probationEnd)}. A later date extends probation (and retention).`
                  : 'Blank means the employee is not on probation.'}
            </div>
          </div>
          <div className="form-group">
            <label className="form-label">Retention</label>
            <div><RetentionPicker value={form.retention_percent} onPick={(p) => setForm({ ...form, retention_percent: p, _picked: (form._picked || 0) + 1 })} /></div>
            <div className="form-hint">
              {pay.retention.state === 'active' && `${pay.retention.percent}% of ${fmt(pay.earnedGross)} = ${fmt(pay.retention.amount)} held back for ${monthText}.`}
              {pay.retention.state === 'closed' && `Nothing is held back for ${monthText}: probation completed on ${fmtYmd(probationEnd)}.`}
              {pay.retention.state === 'no-date' && 'Set the probation completion date for retention to apply.'}
              {pay.retention.state === 'none' && 'No retention.'}
            </div>
          </div>
        </div>
      </Section>

      <Section title="PF, ESIC and TDS" hint="PF and ESIC follow the salary rules. PF is compulsory for a Basic of ₹25,000 or less. Above that, PF stays on for anyone with a UAN — switch off a single month if needed — and for the rest HR's tick decides. ESIC is always on for a Basic of ₹21,000 or less.">
        <div className="form-row">
          <div className="form-group">
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={pfCtcGross ? false : pfSheet ? pfStatus.on || pfStatus.reason === 'off-month' : pfMandatory || uanOnFile || form.pf_applicable}
                disabled={pfCtcGross || pfSheet || pfMandatory || uanOnFile}
                onChange={(e) => setForm({ ...form, pf_applicable: e.target.checked })}
              />
              <span>PF applies (every month)</span>
            </label>
            {pfSheet ? (
              <div className="form-hint" style={{ fontWeight: 600 }}>
                Set by HR — PF {statutoryReasonText(pfStatus, PF_STATUS_TEXT) || 'from a month on'}, carried on every month after. Change it from Employees → Change Salary (or a Master Report import).
              </div>
            ) : pfCtcGross ? (
              <div className="form-hint" style={{ fontWeight: 600 }}>
                No PF: the monthly CTC is the same as the gross ({fmt(inputs.ctc)}), so there is no employer PF on top. Basic {fmt(pay.structure.basic)} is above {fmt(RANIWALA_RULES.pfBasicCeiling)}, so PF is not compulsory. To deduct PF, enter a CTC above the gross or set PF Yes from Employees → Change Salary.
              </div>
            ) : pfMandatory ? (
              <div className="form-hint" style={{ fontWeight: 600 }}>
                PF is compulsory: full-month Basic {fmt(pay.structure.basic)} is not above {fmt(RANIWALA_RULES.pfBasicCeiling)}.
              </div>
            ) : uanOnFile ? (
              <div className="form-hint" style={{ fontWeight: 600 }}>
                UAN {emp.pf_number} is on file, so PF stays on. To skip PF, switch off just this month below.
              </div>
            ) : null}
            {pfStatus.canSwitchMonth || pfOffThisMonth ? (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer', marginTop: 8 }}>
                <input type="checkbox" checked={pfOffThisMonth} disabled={pfMandatory}
                  onChange={(e) => setPfOffThisMonth(e.target.checked)} />
                <span>No PF for {monthText} only</span>
              </label>
            ) : null}
            <div className="form-hint">
              PF in {monthText}: <strong>{pfStatus.on ? 'On' : 'Off'}</strong> — {statutoryReasonText(pfStatus, PF_STATUS_TEXT)}
              {otherPfOffMonths.length ? ` · also off: ${otherPfOffMonths.map((k) => { const [y, m] = k.split('-').map(Number); return monthLabel(m - 1, y); }).join(', ')}` : ''}
            </div>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 12 }}>
              <input type="checkbox" checked={esicStatus.on} disabled readOnly />
              <span>ESIC applies</span>
            </label>
            <div className="form-hint">
              {esicStatus.reason === 'sheet-on' || esicStatus.reason === 'sheet-off'
                ? <strong>ESIC in {monthText}: {esicStatus.on ? 'On' : 'Off'} — {statutoryReasonText(esicStatus, ESIC_STATUS_TEXT)}, carried on every month after{esicStatus.on ? ` (${RANIWALA_RULES.esicEmployeeRate}% / ${RANIWALA_RULES.esicEmployerRate}% of the Basic earned)` : ''}. Import the sheet again to change it.</strong>
                : esicStatus.on
                  ? <strong>ESIC is always on: full-month Basic {fmt(pay.structure.basic)} is not above {fmt(RANIWALA_RULES.esicBasicLimit)}, so {RANIWALA_RULES.esicEmployeeRate}% / {RANIWALA_RULES.esicEmployerRate}% of the Basic earned.</strong>
                  : `No ESIC: full-month Basic ${fmt(pay.structure.basic)} is above ${fmt(RANIWALA_RULES.esicBasicLimit)}.`}
            </div>
          </div>
          <div className="form-group">
            <label className="form-label">TDS per month (₹)</label>
            <input className="form-input" type="number" min="0" value={form.tds_monthly}
              onChange={(e) => setForm({ ...form, tds_monthly: e.target.value })} />
            <div className="form-hint">Deducted every month until you change it. 0 means no TDS.</div>
          </div>
        </div>
      </Section>

      <Section title={`Arrear / incentive for ${monthText}`} hint="Any due, last month's deduction or incentive. It is paid or deducted in this month's payroll only; the remark is for HR only and is not printed on the payslip. One filled in here is added when you press Save.">
        {additions.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            {additions.map((a) => (
              <div key={a.id} className="payslip-row" style={{ alignItems: 'center' }}>
                <span>
                  {a.component_name}{' '}
                  <span className={`badge ${a.category === 'earning' ? 'badge-success' : 'badge-danger'}`}>{a.category === 'earning' ? 'Added to pay' : 'Deducted'}</span>
                  {a.reason ? <span style={small}> · {a.reason}</span> : null}
                </span>
                <span style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <strong>{a.category === 'earning' ? '+' : '-'}{fmt(a.amount)}</strong>
                  <button className="btn btn-outline btn-icon btn-sm" style={{ color: 'var(--danger)' }} title="Remove" onClick={() => removeArrear(a.id)}>
                    <i className="fas fa-trash" />
                  </button>
                </span>
              </div>
            ))}
          </div>
        )}
        <div className="form-row">
          <div className="form-group">
            <label className="form-label">Item</label>
            <select className="form-select" value={arrear.item}
              onChange={(e) => setArrear({ ...arrear, item: e.target.value, category: ARREAR_ITEMS.find((i) => i.name === e.target.value).category })}>
              {ARREAR_ITEMS.map((i) => <option key={i.name}>{i.name}</option>)}
            </select>
          </div>
          {arrear.item === 'Other' && (
            <div className="form-group">
              <label className="form-label">Name</label>
              <input className="form-input" value={arrear.other} onChange={(e) => setArrear({ ...arrear, other: e.target.value })} />
            </div>
          )}
          <div className="form-group">
            <label className="form-label">Effect</label>
            <select className="form-select" value={arrear.category} onChange={(e) => setArrear({ ...arrear, category: e.target.value })}>
              <option value="earning">Add to pay</option>
              <option value="deduction">Deduct from pay</option>
            </select>
          </div>
          <div className="form-group">
            <label className="form-label">Amount (₹)</label>
            <input className="form-input" type="number" min="0" value={arrear.amount} onChange={(e) => setArrear({ ...arrear, amount: e.target.value })} />
          </div>
        </div>
        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end' }}>
          <div className="form-group" style={{ flex: 1, marginBottom: 0 }}>
            <label className="form-label">Remark</label>
            <input className="form-input" value={arrear.remark} placeholder="e.g. September short payment"
              onChange={(e) => setArrear({ ...arrear, remark: e.target.value })} />
          </div>
          <button className="btn btn-outline" onClick={addArrear}><i className="fas fa-plus" /> Add</button>
        </div>
      </Section>

      <Section title="Advance" hint="An employee can get an advance after completing one year. The monthly deduction comes off every salary until the balance is 0. Skip a month and that month's instalment is taken the month after — the last instalment moves one month later.">
        {advances.map((a) => {
          const skipped = advanceSkipped(a, year, month);
          const otherSkips = (a.skip_months || []).filter((k) => k !== advanceMonthKey(year, month));
          return (
            <div key={a.id} style={{ borderBottom: '1px solid var(--border)', padding: '6px 0' }}>
              <div className="payslip-row" style={{ alignItems: 'center', borderBottom: 'none' }}>
                <span>
                  {a.type} of <strong>{fmt(a.amount)}</strong> · balance <strong>{fmt(a.balance)}</strong>
                  {a.remarks ? <span style={small}> · {a.remarks}</span> : null}
                </span>
                <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <span style={small}>per month ₹</span>
                  <input className="form-input" type="number" min="1" max={a.amount} style={{ width: 90, padding: '5px 8px', fontSize: 12 }}
                    value={emiEdits[a.id] ?? a.emi} onChange={(e) => setEmiEdits({ ...emiEdits, [a.id]: e.target.value })}
                    onBlur={() => changeEmi(a)} title="Saved when you leave the box" />
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap', fontSize: 12 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', color: skipped ? 'var(--warning)' : undefined, fontWeight: skipped ? 600 : 400 }}>
                  <input type="checkbox" checked={skipped} disabled={skipSaving === a.id} onChange={() => toggleSkip(a)} />
                  Skip {monthText} instalment
                </label>
                <span style={small}>
                  Last instalment: <strong>{lastMonthText(a)}</strong>
                  {skipped ? ` (one month later — ${monthText} skipped)` : ''}
                  {otherSkips.length ? ` · also skipped: ${otherSkips.map((k) => { const [y, m] = k.split('-').map(Number); return monthLabel(m - 1, y); }).join(', ')}` : ''}
                </span>
              </div>
            </div>
          );
        })}
        {eligibility.eligible ? (
          <>
            <div style={{ ...small, margin: '6px 0 10px' }}>Completed one year on {fmtYmd(eligibility.eligibleOn)} — eligible for an advance.</div>
            <div style={{ display: 'flex', gap: 10, alignItems: 'flex-end' }}>
              <div className="form-group" style={{ flex: 1, marginBottom: 0 }}>
                <label className="form-label">New advance (₹)</label>
                <input className="form-input" type="number" min="0" value={newAdvance.amount} onChange={(e) => setNewAdvance({ ...newAdvance, amount: e.target.value })} />
              </div>
              <div className="form-group" style={{ flex: 1, marginBottom: 0 }}>
                <label className="form-label">Deduct per month (₹)</label>
                <input className="form-input" type="number" min="0" value={newAdvance.emi} onChange={(e) => setNewAdvance({ ...newAdvance, emi: e.target.value })} />
              </div>
              <div className="form-group" style={{ flex: 1.4, marginBottom: 0 }}>
                <label className="form-label">Remark</label>
                <input className="form-input" value={newAdvance.remarks} onChange={(e) => setNewAdvance({ ...newAdvance, remarks: e.target.value })} />
              </div>
              <button className="btn btn-outline" onClick={giveAdvance}><i className="fas fa-plus" /> Give advance</button>
            </div>
            {Number(newAdvance.amount) > 0 && Number(newAdvance.emi) > 0 && (
              <div className="form-hint">Recovered in {Math.ceil(Number(newAdvance.amount) / Number(newAdvance.emi))} month(s).</div>
            )}
          </>
        ) : (
          <div style={{ fontSize: 13, color: 'var(--warning)' }}>
            <i className="fas fa-info-circle" />{' '}
            {eligibility.eligibleOn
              ? `Not eligible for an advance yet — completes one year on ${fmtYmd(eligibility.eligibleOn)}.`
              : 'No date of joining on record, so one year of service cannot be checked.'}
          </div>
        )}
      </Section>

      <Section title={`${monthText} with these details`} hint={`${pay.paidDays} of ${pay.monthDays} days paid · gross salary ${fmt(pay.structure.gross)}`}>
        <div className="grid-2" style={{ marginBottom: 0 }}>
          <div>
            {pay.earnings.map((e, i) => (
              <div className="payslip-row" key={i}><span>{e.name}</span><span>{fmt(e.amount)}</span></div>
            ))}
            <div className="payslip-row" style={{ fontWeight: 600, borderTop: '1px solid var(--border)' }}><span>{RANIWALA_LABELS.totalEarnings}</span><span>{fmt(pay.totalEarnings)}</span></div>
          </div>
          <div>
            {pay.deductions.map((d, i) => (
              <div className="payslip-row" key={i}><span>{d.name}</span><span>-{fmt(d.amount)}</span></div>
            ))}
            {pay.advanceDeduction > 0 && (
              <div className="payslip-row"><span>Advance <span style={small}>· balance after {fmt(pay.advanceBalance)}</span></span><span>-{fmt(pay.advanceDeduction)}</span></div>
            )}
            {pay.advanceSkipped && pay.advanceDeduction === 0 && (
              <div className="payslip-row"><span>Advance <span style={small}>· skipped this month, balance {fmt(pay.advanceBalance)}</span></span><span>—</span></div>
            )}
            <div className="payslip-row" style={{ fontWeight: 600, borderTop: '1px solid var(--border)' }}><span>Total deductions</span><span>-{fmt(pay.totalDeductions + pay.advanceDeduction)}</span></div>
          </div>
        </div>
        <div className="payslip-row total"><span>Net pay</span><span style={{ color: pay.netPay < 0 ? 'var(--danger)' : 'var(--success)' }}>{fmt(pay.netPay)}</span></div>
        <div style={{ marginTop: 12, background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 8, padding: '10px 14px' }}>
          <div style={{ fontSize: 12, fontWeight: 700, marginBottom: 4 }}>Contribution <span style={{ ...small, fontWeight: 400 }}>· paid by the company, not deducted from the employee</span></div>
          <div className="payslip-row"><span>PF Employer <span style={small}>· {pay.pfApplicable ? `${RANIWALA_RULES.pfEmployerRate}% of Basic${pay.pf.capped ? ', capped' : ''}` : 'PF switched off'}</span></span><span>{fmt(pay.pf.employer)}</span></div>
          <div className="payslip-row"><span>ESIC Employer <span style={small}>· {pay.esic.applicable ? `${RANIWALA_RULES.esicEmployerRate}% of Basic` : 'not applicable'}</span></span><span>{fmt(pay.esic.employer)}</span></div>
          <div className="payslip-row" style={{ fontWeight: 600, borderTop: '1px solid var(--border)' }}><span>CTC for the month</span><span>{fmt(pay.totalEarnings + pay.pf.employer + pay.esic.employer)}</span></div>
        </div>
        {(pay.shortfall.tds > 0 || pay.shortfall.advance > 0) && (
          <div style={{ fontSize: 12, color: 'var(--warning)', marginTop: 6 }}>
            Pay for the month is too low to take everything:
            {pay.shortfall.tds > 0 ? ` TDS short by ${fmt(pay.shortfall.tds)}.` : ''}
            {pay.shortfall.advance > 0 ? ` Advance short by ${fmt(pay.shortfall.advance)} — it stays in the balance.` : ''}
          </div>
        )}
      </Section>
    </Modal>
  );
}

/**
 * Run Payroll for Raniwala: one run a month for everyone, with every
 * component of the salary structure in its own column. Before processing the
 * figures are live (paid days, retention and each employee's details can be
 * changed); after processing they are read from the payslips.
 */
export default function RaniwalaPayrollSection({
  tenant, profile, month, year, monthDays, daysSoFar, rows, processed, processing, isManager,
  additions, advances, workDayOverrides, setWorkDayOverrides,
  autoPaidDays = {}, hrPaidDays = {}, onResetPaidDays, inputsStatus = 'idle', unsavedIds = [], onSaveInputs,
  lateDays = {}, lateCounts = {}, onLateDaysChange,
  onSettingsSaved, onAdditionsChanged, onAdvancesChanged,
  onProcess, onRevert, onExportGL, onExportBank, onViewSlip,
  split = null, partRuns = {}, partRows = {}, partDayOverrides = {}, setPartDayOverrides, partBusy,
  onTogglePartPf, onRunPart, onUndoPart, onSavePartPf, onDiscardPartPf, onRelease, employees = [], leavers = {},
  reviewOpen = false, onReviewOpen, onFinalize, finalizing = false,
}) {
  const { outletProfileIds, outlets, selectedOutletName } = useOutletView();
  const [search, setSearch] = useState('');
  const [editId, setEditId] = useState(null);
  const [showGuide, setShowGuide] = useState(false);
  // Two-run month: which part (1, 2) or 'final' is on screen. Opens on the
  // first part not run yet, else on the final payslip.
  const [tab, setTab] = useState(null);
  const partsRun = (split || []).every((p) => partRuns[p.part]);
  const view = split ? (tab ?? (processed ? 'final' : (split.find((p) => !partRuns[p.part])?.part ?? 'final'))) : 'final';
  const activePart = split?.find((p) => p.part === view) || null;
  const held = processed && !processed.released_at;
  // Finalized: processed from the reviewed figures and released to employees.
  const finalSheet = !!processed?.released_at;
  const reviewReadOnly = isManager || profile?.role === 'management';

  const rowById = Object.fromEntries(rows.map((r) => [r.emp.id, r]));
  const unsaved = new Set(unsavedIds);
  const saveBtn = (id, field) => (unsaved.has(`${id}:${field}`) ? (
    <button type="button" className="btn btn-primary btn-sm" style={{ marginTop: 4, padding: '2px 8px', fontSize: 11 }}
      disabled={inputsStatus === 'saving'} onClick={onSaveInputs} title="Save what is typed">
      <i className="fas fa-save" /> Save
    </button>
  ) : null);
  // Salary on hold (Employees › Withhold salary): never on the salary sheet —
  // not on screen, in the review, the totals or the Excel. Processing skips
  // them too, so a processed month's slips never have them (29 Nov 2026).
  const heldRows = processed ? [] : rows.filter((r) => r.emp.is_withheld);
  const payRows = processed ? rows : rows.filter((r) => !r.emp.is_withheld);
  const views = processed
    ? scopedToOutlet(processed.payslips || [], outletProfileIds).map(slipView)
    : payRows.map(draftView);
  const q = search.trim().toLowerCase();
  const shown = q ? views.filter((v) => `${v.name} ${v.d.empCode || ''} ${v.dept}`.toLowerCase().includes(q)) : views;
  // Left (or leaving) this month: their own table below, same columns.
  const leftViews = views.filter((v) => leavers[v.profileId]);
  const shownActive = shown.filter((v) => !leavers[v.profileId]);
  const shownLeft = shown.filter((v) => leavers[v.profileId]);
  const sumOf = (list, pick) => list.reduce((s, v) => s + (Number(pick(v)) || 0), 0);
  const editRow = editId ? rowById[editId] : null;

  const sum = (pick) => sumOf(views, pick);
  const noGross = processed ? [] : payRows.filter((r) => (r.pay.structure.gross || 0) <= 1);
  const negative = processed ? [] : payRows.filter((r) => r.pay.netPay < 0);
  const running = !processed && daysSoFar;
  const asOf = new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  // Salary changed (e.g. an increment effective from this month) after the
  // month was processed: the slips still hold the old pay.
  const empByIdAll = Object.fromEntries([...employees, ...rows.map((r) => r.emp)].map((e) => [e.id, e]));
  const stale = processed && !split ? staleSalaries(views, empByIdAll) : [];

  const pickRetention = async (row, percent) => {
    if (percent > 0 && !row.pay.retention.probationEnd) {
      setEditId(row.emp.id);
      return showToast('Set the probation completion date first — retention is only taken during probation', 'warning');
    }
    const { data, error } = await savePayrollSettings(tenant.id, row.emp.id, { retention_percent: percent });
    if (error) return showToast('Could not save: ' + error.message, 'error');
    onSettingsSaved(data);
  };

  // Outlet-wise, formatted workbook: Summary + All Outlets + a sheet per
  // outlet (one sheet when a single outlet is selected), with filters on
  // every column header (lib/salarySheetExport). The main sheet holds the
  // working employees only; `onlyLeft` builds the sheet of the inactive ones.
  // One salary sheet line per employee. The review screen and the Excel
  // download are both built from these, so what HR checks is what downloads.
  const outletNameById = Object.fromEntries((outlets || []).map((o) => [o.id, o.name]));
  const sheetLine = (v) => {
    const emp = empByIdAll[v.profileId];
    const outlet = outletNameById[emp?.outlet_id] || 'No outlet';
    const bank = sheetBank(v, emp);
    const record = salarySheetRecord(v, {
      division: emp?.division, department: v.dept || emp?.department, outlet, ctc: raniwalaShownCtc(emp?.slip_ctc ?? emp?.salary_ctc, v.d, year, month), bank, emp,
      noOt: otSeparate && isFactoryOutlet(outlet),
    });
    return { v, emp, outlet, hdfc: isHdfc(bank), record };
  };
  const byOutletThenName = (a, b) => a.outlet.localeCompare(b.outlet) || a.record['EMPLOYEE NAME'].localeCompare(b.record['EMPLOYEE NAME']);

  // `shown` (Salary Sheet review › Download shown rows): { ids, note } — just
  // those employees (working and inactive), in the review's order, with the
  // filters written on the sheet.
  const exportRegister = async (onlyLeft = false, shown = null) => {
    const viewById = Object.fromEntries(views.map((v) => [v.profileId, v]));
    const sheetViews = shown
      ? shown.ids.map((id) => viewById[id]).filter(Boolean)
      : onlyLeft ? leftViews : views.filter((v) => !leavers[v.profileId]);
    if (!sheetViews.length) return showToast(shown ? 'No rows shown to export' : onlyLeft ? 'No inactive employees to export' : 'No employees to export', 'warning');
    try {
      const byOutlet = new Map();
      const lines = shown ? sheetViews.map(sheetLine) : sheetViews.map(sheetLine).sort(byOutletThenName);
      lines.forEach(({ outlet, record }) => {
        if (!byOutlet.has(outlet)) byOutlet.set(outlet, []);
        byOutlet.get(outlet).push(record);
      });
      const groups = [...byOutlet].map(([outlet, records]) => ({ outlet, records }));
      // All Outlets: no Factory, HDFC accounts first (stable, so outlet / name order stays).
      // Shown rows: every one of them, Factory too, in the review's order.
      const allRecords = shown
        ? lines.map((l) => l.record)
        : lines
          .filter((l) => !isFactoryOutlet(l.outlet))
          .sort((a, b) => Number(b.hdfc) - Number(a.hdfc))
          .map((l) => l.record);
      // A two-run month adds each part's days / PF / ESIC as a last section.
      const partKeys = [...new Set(groups.flatMap((g) => g.records).flatMap((r) => Object.keys(r)))]
        .filter((k) => !SHEET_SECTIONS.some((s) => s.keys.includes(k)));
      const sections = partKeys.length
        ? [...SHEET_SECTIONS, { title: 'TWO-RUN MONTH (EACH PART)', color: 'FF808080', tint: 'FFF2F2F2', keys: partKeys }]
        : SHEET_SECTIONS;
      const monthText = monthLabel(month, year);
      const { default: ExcelJS } = await import('exceljs');
      const wb = buildSalaryWorkbook(ExcelJS, {
        groups,
        allRecords,
        allNote: shown
          ? `${sheetViews.length} rows shown in the review · ${shown.note || 'no filter'}`
          : 'all outlets except Factory · HDFC Bank first, then other banks (filter the OUTLET column for one)',
        sections,
        title: `${tenant?.company_name || 'Raniwala'} — ${shown ? 'Salary Sheet (filtered)' : onlyLeft ? 'Inactive Employees Salary Sheet' : 'Salary Sheet'} — ${monthText}`,
        subtitle: `${finalSheet ? `FINAL — released to employees ${new Date(processed.released_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}` : processed ? 'Processed payroll — NOT released to employees yet' : 'DRAFT — payroll not processed yet'} · ${selectedOutletName || 'All outlets'}${shown ? ` · FILTERED: ${shown.note || 'no filter'}` : ''} · generated ${new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`,
        summaryKeys: [CTC_COL, 'GROSS SALARY', EARNED_CTC_COL, EARNED_GROSS_COL, 'BASIC', 'HRA', 'OVERTIME', ARREAR_PLUS_COL, TOTAL_EARNINGS_COL,
          'PF WAGE', 'ESIC WAGE', 'PF EMPLOYEE', 'ESIC EMPLOYEE', ARREAR_MINUS_COL, 'ADVANCE DEDUCTED', 'TDS', 'LATE DEDUCTION', ADJUSTMENT_COL, 'RETENTION', 'TOTAL DEDUCTIONS', 'NET PAY',
          'PF EMPLOYER', 'ESIC EMPLOYER', 'ADVANCE BALANCE'],
        // Budget on the Summary: Factory on its own, every other outlet as Office.
        departmentTotals: {
          ctcKey: CTC_COL, budgetKey: 'NET PAY',
          split: (outlet) => (isFactoryOutlet(outlet) ? 'Factory' : 'Office'),
          splitOrder: ['Factory', 'Office'],
        },
        strongKeys: ['NET PAY', CTC_COL, EARNED_CTC_COL],
        notes: SHEET_NOTES,
        formulas: SHEET_FORMULAS,
      });
      const outletPart = selectedOutletName ? `_${selectedOutletName.replace(/[^a-z0-9]+/gi, '_')}` : '_all_outlets';
      await downloadWorkbook(wb, `raniwala_${shown ? 'filtered_' : onlyLeft ? 'inactive_' : ''}salary_sheet_${year}-${String(month + 1).padStart(2, '0')}${outletPart}${finalSheet ? '_final' : processed ? '' : '_draft'}.xlsx`);
      if (shown) {
        showToast(`Salary sheet exported — ${sheetViews.length} rows shown`, 'success');
      } else if (stale.length) {
        showToast(`Salary sheet exported, but ${stale.length} employee(s) had their salary changed after processing — the sheet still has their old pay. Revert and process again.`, 'warning');
      } else {
        showToast(finalSheet ? 'Final salary sheet exported' : processed ? 'Salary sheet exported — not released to employees yet' : 'Draft salary sheet exported — payroll is not processed yet', 'success');
      }
    } catch (err) {
      showToast('Could not build the salary sheet: ' + err.message, 'error');
    }
  };

  // Factory OT sheet (from Oct 2026): the overtime the monthly salary leaves
  // out, on the monthly gross (actual gross where set): gross ÷ month days ÷ 8
  // per OT hour. Everyone at the Factory with OT hours this month.
  const otSeparate = !split && factoryOtSeparate(year, month);
  const otLines = rows.filter((r) => r.ot && r.ot.hours > 0 && (!outletProfileIds || outletProfileIds.has(r.emp.id)));

  // Release OT (20261121_5): employees see their OT on My Payslips (website
  // and app) only once HR releases the month — the sheet's figures as they
  // are now, kept as released. Always the whole Factory sheet, whatever
  // outlet is on screen.
  const otPerHour = (base) => Math.round((base / monthDays / 8) * 100) / 100;
  const otReleaseLines = rows
    .filter((r) => r.ot && r.ot.hours > 0)
    .map((r) => ({ profile_id: r.emp.id, hours: r.ot.hours, per_hour: otPerHour(r.ot.base), pay: r.ot.pay }));
  const [otRelease, setOtRelease] = useState(null); // { byId, releasedAt, count }
  const [otBusy, setOtBusy] = useState(false);
  useEffect(() => {
    if (!otSeparate || isManager || !tenant?.id) { setOtRelease(null); return undefined; }
    let cancelled = false;
    fetchReleasedOt(tenant.id, year, month).then(({ data }) => { if (!cancelled) setOtRelease(data); });
    return () => { cancelled = true; };
  }, [otSeparate, isManager, tenant?.id, year, month]);
  const otReleased = !!otRelease?.count;
  // Sheet changed since the release (attendance or HR's OT hours edited).
  const otChanged = !otReleased ? 0 : (() => {
    const now = Object.fromEntries(otReleaseLines.map((l) => [l.profile_id, l]));
    const ids = new Set([...Object.keys(now), ...Object.keys(otRelease.byId)]);
    let n = 0;
    ids.forEach((id) => {
      const a = now[id]; const b = otRelease.byId[id];
      if (!a || !b || Number(a.hours) !== b.hours || Number(a.pay) !== b.pay) n += 1;
    });
    return n;
  })();
  const releaseOtNow = async () => {
    if (!otReleaseLines.length) return showToast('No Factory overtime this month', 'warning');
    const total = otReleaseLines.reduce((t, l) => t + (Number(l.pay) || 0), 0);
    if (!confirm(`${otReleased ? 'Release again' : 'Release'} ${monthLabel(month, year)} Factory OT to employees?\n\n${otReleaseLines.length} employees · ${fmt(total)}\n\nEach of them will see their OT hours and amount on My Payslips (website and app).`)) return;
    setOtBusy(true);
    const { error } = await releaseOt(year, month, monthDays, otReleaseLines);
    const { data } = error ? { data: otRelease } : await fetchReleasedOt(tenant.id, year, month);
    setOtBusy(false);
    if (error) return showToast('Could not release OT: ' + error.message, 'error');
    setOtRelease(data);
    showToast(`OT released to ${otReleaseLines.length} employees`, 'success');
  };
  const holdOtNow = async () => {
    if (!confirm(`Hold ${monthLabel(month, year)} Factory OT? Employees stop seeing their OT until you release it again.`)) return;
    setOtBusy(true);
    const { error } = await holdOt(year, month);
    setOtBusy(false);
    if (error) return showToast('Could not hold OT: ' + error.message, 'error');
    setOtRelease({ byId: {}, releasedAt: null, count: 0 });
    showToast('OT held — employees cannot see it', 'warning');
  };

  const exportOtSheet = async () => {
    if (!otLines.length) return showToast('No Factory overtime this month', 'warning');
    try {
      const outletName = Object.fromEntries((outlets || []).map((o) => [o.id, o.name]));
      const records = otLines
        .map((r) => {
          const e = r.emp;
          const bank = sheetBank({ d: {} }, e);
          return {
            'EMP CODE': e.employee_id || '',
            'EMPLOYEE NAME': fullName(e),
            'DEPARTMENT': e.department || '',
            'OUTLET': outletName[e.outlet_id] || '',
            'BANK NAME': bank.bankName,
            'BANK ACCOUNT NO': bank.bankAcc,
            'IFSC': bank.ifsc,
            'GROSS SALARY': Number(e.ctc) || 0,
            'ACTUAL GROSS': Number(e.actual_gross) || '',
            'OT ON': r.ot.base,
            'MONTH DAYS': monthDays,
            'PER HOUR': Math.round((r.ot.base / monthDays / 8) * 100) / 100,
            'OT HOURS': r.ot.hours,
            'OT AMOUNT': r.ot.pay,
          };
        })
        .sort((a, b) => String(a['EMP CODE']).localeCompare(String(b['EMP CODE']), undefined, { numeric: true }));
      const monthText = monthLabel(month, year);
      const { default: ExcelJS } = await import('exceljs');
      const wb = buildSalaryWorkbook(ExcelJS, {
        groups: [{ outlet: 'Factory OT', records }],
        title: `${tenant?.company_name || 'Raniwala'} — Factory OT Sheet — ${monthText}`,
        subtitle: `Overtime paid apart from the monthly salary · ${processed ? 'payroll processed' : 'payroll not processed yet'} · generated ${new Date().toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}`,
        sections: [
          { title: 'EMPLOYEE', color: 'FF1F3864', tint: 'FFD9E1F2', keys: ['EMP CODE', 'EMPLOYEE NAME', 'DEPARTMENT', 'OUTLET', 'BANK NAME', 'BANK ACCOUNT NO', 'IFSC'] },
          { title: 'SALARY (FULL MONTH)', color: 'FF2F5597', tint: 'FFDDEBF7', keys: ['GROSS SALARY', 'ACTUAL GROSS', 'OT ON'] },
          { title: 'OVERTIME', color: 'FF548235', tint: 'FFE2EFDA', keys: ['MONTH DAYS', 'PER HOUR', 'OT HOURS', 'OT AMOUNT'] },
        ],
        summaryKeys: ['OT AMOUNT'],
        formulas: OT_SHEET_FORMULAS,
        strongKeys: ['OT AMOUNT'],
        notes: [
          ['GROSS SALARY', 'Monthly gross salary in force for this month.'],
          ['ACTUAL GROSS', 'Only for staff paid a lower fixed amount than the gross. Blank = paid on the gross.'],
          ['OT ON', 'The amount OT is worked out on: the actual gross where set, else the monthly gross.'],
          ['PER HOUR', 'OT on ÷ month days ÷ 8 hours.'],
          ['OT HOURS', 'Payable OT hours this month: each day 2+ extra hours = 2, 3+ = 3, 5+ = 8 (every hour on the weekly off).'],
          ['OT AMOUNT', 'Per hour × OT hours. Paid apart from the monthly salary — not in the salary sheet or the payslip.'],
        ],
      });
      await downloadWorkbook(wb, `raniwala_factory_ot_sheet_${year}-${String(month + 1).padStart(2, '0')}.xlsx`);
      showToast(`Factory OT sheet exported — ${records.length} employees, ${fmt(records.reduce((t, r) => t + r['OT AMOUNT'], 0))}`, 'success');
    } catch (err) {
      showToast('Could not build the OT sheet: ' + err.message, 'error');
    }
  };

  // One table, used for the working employees and again for those who left.
  const renderTable = (list, emptyText) => (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Employee</th>
            <th>{running ? `Paid Days (till ${asOf})` : split ? 'Paid Days (both parts)' : 'Paid Days'}</th>
            <th>Present Days</th>
            <th>Late Deduction</th>
            <th>Gross Salary</th>
            <th>Basic</th>
            <th>HRA</th>
            <th>Overtime</th>
            <th>Arrear</th>
            <th>PF</th>
            <th>ESIC</th>
            <th>Retention</th>
            <th>TDS</th>
            <th>Advance</th>
            <th>Net Pay</th>
            <th>PF Employer</th>
            <th>ESIC Employer</th>
            <th>CTC</th>
            <th>Actions</th>
          </tr>
        </thead>
        <tbody>
          {list.length === 0 && (
            <tr><td colSpan={19} style={{ textAlign: 'center', padding: 32, ...muted }}>{emptyText}</td></tr>
          )}
          {list.map((v) => {
            const row = processed ? null : rowById[v.profileId];
            const d = v.d;
            return (
              <tr key={v.key}>
                <td>
                  <div className="emp-cell">
                    <div className="emp-avatar" style={{ background: `linear-gradient(135deg, ${getAvatarColor(v.profileId)})` }}>
                      {getInitials(v.name.split(' ')[0], v.name.split(' ')[1])}
                    </div>
                    <div>
                      <div className="emp-name">{v.name}</div>
                      <div className="emp-role">{[d.empCode, v.dept].filter(Boolean).join(' · ')}</div>
                      {leavers[v.profileId] && <div style={{ ...small, color: 'var(--danger)' }}>{leaverNote(leavers[v.profileId])}</div>}
                    </div>
                  </div>
                </td>
                <td>
                  {row && !isManager && !split ? (
                    <input
                      className="form-input" type="number" min="0" max={monthDays} step="0.5"
                      // Shown after HR's late deduction (30 − 1.5 = 28.5 shows 28.5);
                      // what HR types is the final figure, stored before the cut.
                      value={Math.max(0, (workDayOverrides[v.profileId] ?? monthDays) - (lateDays[v.profileId] || 0))}
                      onChange={(ev) => setWorkDayOverrides((prev) => ({ ...prev, [v.profileId]: (parseFloat(ev.target.value) || 0) + (lateDays[v.profileId] || 0) }))}
                      style={{ width: 65, padding: '5px 8px', fontSize: 12, ...(hrPaidDays[v.profileId] !== undefined ? { borderColor: 'var(--primary)' } : {}) }}
                    />
                  ) : <span>{d.paidDays}</span>}
                  {row && !isManager && !split && saveBtn(v.profileId, 'paid_days')}
                  {row && !isManager && !split && hrPaidDays[v.profileId] !== undefined && (
                    <div style={{ ...small, color: 'var(--primary)' }} title="Set by HR — kept until you change it">
                      HR set · attendance {autoPaidDays[v.profileId] ?? monthDays}{' '}
                      <button type="button" className="btn btn-outline btn-sm" style={{ padding: '0 5px', fontSize: 10 }}
                        title="Go back to the days from attendance" onClick={() => onResetPaidDays(v.profileId)}>
                        <i className="fas fa-undo" />
                      </button>
                    </div>
                  )}
                  {running && daysSoFar[v.profileId] !== undefined
                    ? <><span style={small}> / {daysSoFar[v.profileId]}</span><div style={small}>days so far of {d.monthDays}</div></>
                    : <span style={small}> / {d.monthDays}</span>}
                  {(d.parts || []).length > 0 && (
                    <div style={small}>{d.parts.map((p) => `${p.paidDays}${p.pfOn ? '' : ' (no PF)'}`).join(' + ')}</div>
                  )}
                </td>
                <td>
                  {d.presentDays != null ? <span>{d.presentDays}</span> : <span style={muted}>—</span>}
                  {lateCounts[v.profileId] > 0 && !processed && <div style={small}>{lateCounts[v.profileId]} late mark{lateCounts[v.profileId] === 1 ? '' : 's'}</div>}
                </td>
                <td>
                  {row && !isManager && !split ? (
                    <input
                      className="form-input" type="number" min="0" max={monthDays} step="0.5" placeholder="0"
                      title="Days to take off the paid days for late coming"
                      value={lateDays[v.profileId] || ''}
                      onChange={(ev) => onLateDaysChange(v.profileId, Math.max(0, parseFloat(ev.target.value) || 0))}
                      style={{ width: 60, padding: '5px 8px', fontSize: 12 }}
                    />
                  ) : <span>{d.lateDays ? `${d.lateDays} day${d.lateDays === 1 ? '' : 's'}` : '—'}</span>}
                  {row && !isManager && !split && saveBtn(v.profileId, 'late_days')}
                  {d.lateDeduction > 0 && <div style={{ ...small, color: 'var(--danger)' }}>-{fmt(d.lateDeduction)}</div>}
                </td>
                <td>
                  {fmt(d.grossSalary)}
                  {d.actualGrossDiff > 0 && (
                    <div style={small} title={`Paid on the actual gross: PF/ESIC on the gross above, the difference deducted as the ${RANIWALA_LABELS.adjustment}`}>
                      actual {fmt(d.actualGross)} · <span style={{ color: 'var(--danger)' }}>-{fmt(d.actualGrossDiff)}</span>
                    </div>
                  )}
                </td>
                <td>{fmt(d.basic)}<div style={small}>{d.basicPercent}%</div></td>
                <td>{fmt(d.hra)}<div style={small}>{d.hraPercent}%</div></td>
                <td>
                  {money(d.overtime)}{d.overtimeHours ? <div style={small}>{d.overtimeHours} h</div> : null}
                  {rowById[v.profileId]?.ot?.hours > 0 && (
                    <div style={small} title="Factory: paid on the OT sheet, not in the monthly salary">
                      OT sheet {fmt(rowById[v.profileId].ot.pay)} · {rowById[v.profileId].ot.hours} h
                    </div>
                  )}
                </td>
                <td title={arrearRemark(d)}>
                  {d.arrearNet ? <span style={{ color: d.arrearNet < 0 ? 'var(--danger)' : 'var(--success)' }}>{d.arrearNet < 0 ? '-' : '+'}{fmt(Math.abs(d.arrearNet))}</span> : '—'}
                  {(d.arrears || []).length > 0 && <div style={{ ...small, maxWidth: 160, whiteSpace: 'normal' }}>{arrearRemark(d)}</div>}
                </td>
                <td style={{ color: 'var(--danger)' }}>{money(d.pfEmployee, '-')}{d.pfCapped ? <div style={small}>capped</div> : null}</td>
                <td style={{ color: 'var(--danger)' }}>{d.esicApplicable ? money(d.esicEmployee, '-') : <span style={muted}>N/A</span>}</td>
                <td>
                  {row && !isManager ? (
                    <>
                      <RetentionPicker value={row.pay.retention.chosen} disabled={row.pay.retention.state === 'closed'} onPick={(p) => pickRetention(row, p)} />
                      <div style={{ ...small, color: row.pay.retention.state === 'no-date' ? 'var(--warning)' : 'var(--text-muted)' }}>
                        {retentionNote(row.pay.retention)}
                        {row.pay.retention.amount > 0 ? ` · -${fmt(row.pay.retention.amount)}` : ''}
                      </div>
                    </>
                  ) : (
                    <>
                      <span style={{ color: d.retentionAmount ? 'var(--danger)' : undefined }}>{money(d.retentionAmount, '-')}</span>
                      {d.retentionPercent ? <div style={small}>{d.retentionPercent}% · till {fmtYmd(d.probationEndDate)}</div> : null}
                    </>
                  )}
                </td>
                <td style={{ color: 'var(--danger)' }}>{money(d.tds, '-')}</td>
                <td style={{ color: 'var(--warning)' }}>
                  {d.advanceSkipped && !d.advanceDeducted ? <span style={{ fontSize: 12 }}>Skipped</span> : money(d.advanceDeducted, '-')}
                  {d.advanceOpening > 0 && <div style={small}>balance {fmt(d.advanceBalance)}</div>}
                </td>
                <td><strong style={{ color: v.net < 0 ? 'var(--danger)' : undefined }}>{fmt(v.net)}</strong></td>
                <td style={{ color: 'var(--success)' }}>{money(d.pfEmployer, '+')}{d.pfCapped ? <div style={small}>capped</div> : null}</td>
                <td style={{ color: 'var(--success)' }}>{d.esicApplicable ? money(d.esicEmployer, '+') : <span style={muted}>N/A</span>}</td>
                <td>{fmt(ctcOf(v))}</td>
                <td>
                  {v.slip ? (
                    <button className="btn btn-outline btn-sm" title="View payslip" onClick={() => onViewSlip(v.slip)}><i className="fas fa-eye" /></button>
                  ) : !isManager ? (
                    <button className="btn btn-outline btn-sm" title="Probation, retention, PF/ESIC, TDS, arrear, advance" onClick={() => setEditId(v.profileId)}>
                      <i className="fas fa-edit" /> Details
                    </button>
                  ) : <span className="badge badge-warning">Pending</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  return (
    <>
      {heldRows.length > 0 && (
        <div className="card" style={{ marginBottom: 16, borderColor: 'var(--warning)' }}>
          <div style={{ padding: '12px 20px', fontSize: 13, display: 'flex', gap: 10 }}>
            <i className="fas fa-pause-circle" style={{ color: 'var(--warning)', marginTop: 2 }} />
            <span>
              <strong>{heldRows.length}</strong> employee(s) on salary hold are left out of the salary sheet (screen and Excel) and are skipped when payroll is processed.
              Release the hold from the employee&apos;s profile to bring them back.
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                {heldRows.map((r) => (
                  <Link key={r.emp.id} to={`/employees?edit=${r.emp.id}`} className="badge badge-warning"
                    title={r.emp.withheld_reason ? `On hold: ${r.emp.withheld_reason}` : 'Salary on hold'}>
                    {r.emp.employee_id ? `${r.emp.employee_id} · ` : ''}{fullName(r.emp)}
                  </Link>
                ))}
              </div>
            </span>
          </div>
        </div>
      )}
      {noGross.length > 0 && (
        <div className="card" style={{ marginBottom: 16, borderColor: 'var(--danger)' }}>
          <div style={{ padding: '12px 20px', fontSize: 13, display: 'flex', gap: 10 }}>
            <i className="fas fa-exclamation-circle" style={{ color: 'var(--danger)', marginTop: 2 }} />
            <span>
              <strong>{noGross.length}</strong> employee(s) have no gross salary yet (₹0 or the ₹1 placeholder), so their pay below is not real.
              Enter each one&apos;s monthly gross salary as <strong>Monthly CTC</strong> on the Employees page before processing.
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
                {noGross.map((r) => (
                  <Link key={r.emp.id} to={`/employees?edit=${r.emp.id}`} className="badge badge-danger" title="Open the employee to fill the salary">
                    {r.emp.employee_id ? `${r.emp.employee_id} · ` : ''}{fullName(r.emp)}
                  </Link>
                ))}
              </div>
            </span>
          </div>
        </div>
      )}
      {stale.length > 0 && (
        <div className="card" style={{ marginBottom: 16, borderColor: 'var(--danger)' }}>
          <div style={{ padding: '12px 20px', fontSize: 13, display: 'flex', gap: 10 }}>
            <i className="fas fa-exclamation-circle" style={{ color: 'var(--danger)', marginTop: 2 }} />
            <span>
              <strong>{stale.length}</strong> employee(s) had their salary for {monthLabel(month, year)} changed after this payroll was processed,
              so their payslips and the salary sheet still have the old pay:{' '}
              {stale.map((s) => `${s.name}${s.code ? ` (${s.code})` : ''} gross ${fmt(s.slipGross)} → ${fmt(s.gross)}${s.slipActual !== s.actual ? `, actual ${s.slipActual ? fmt(s.slipActual) : '—'} → ${s.actual ? fmt(s.actual) : '—'}` : ''}`).join('; ')}.
              {' '}<strong>Revert</strong> and <strong>Process Payroll</strong> again to pay the new salary
              {processed.released_at ? ' (these payslips are already visible to employees)' : ''}.
            </span>
          </div>
        </div>
      )}
      {running && (
        <div className="card" style={{ marginBottom: 16, borderColor: 'var(--primary)' }}>
          <div style={{ padding: '12px 20px', fontSize: 13, display: 'flex', gap: 10 }}>
            <i className="fas fa-calendar-day" style={{ color: 'var(--primary)', marginTop: 2 }} />
            <span>
              {monthLabel(month, year)} is still running, so paid days and pay below are <strong>as of {asOf}</strong>: present days,
              weekly offs, holidays and paid leave up to today. A working day not punched yet today is left out until it is.
              Pay is for those days out of {monthDays}.
            </span>
          </div>
        </div>
      )}
      {negative.length > 0 && (
        <div className="card" style={{ marginBottom: 16, borderColor: 'var(--danger)' }}>
          <div style={{ padding: '12px 20px', fontSize: 13 }}>
            <i className="fas fa-exclamation-circle" style={{ color: 'var(--danger)', marginRight: 8 }} />
            Deductions are more than the pay for: {negative.map((r) => fullName(r.emp)).join(', ')}. Correct their arrear deductions before processing.
          </div>
        </div>
      )}

      {!activePart && (
        <RaniwalaRetentionPanel
          tenant={tenant} month={month} year={year} rows={rows} processed={processed}
          readOnly={isManager} leavers={leavers} onSettingsSaved={onSettingsSaved}
        />
      )}

      <div className="card">
        <div className="card-header">
          <div>
            <h3 style={{ margin: 0 }}>Raniwala Payroll</h3>
            <div style={{ fontSize: 12, ...muted, marginTop: 2 }}>
              {split
                ? `${monthLabel(month, year)} is paid in two runs: ${split.map((p) => `${p.label} (${p.rule.label})`).join(' and ')}. Run both parts, then the final payslip adds them up.`
                : <>Basic, HRA, PF and ESIC come from each employee&apos;s gross salary. Retention, advance, arrear and TDS are set per employee.</>}
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            {!processed && !isManager && inputsStatus !== 'idle' && (
              <span style={{ fontSize: 12, color: inputsStatus === 'error' ? 'var(--danger)' : 'var(--text-muted)' }}
                title="Paid days and late deduction days are saved as you type">
                {inputsStatus === 'saving' && <><i className="fas fa-spinner fa-spin" /> Saving…</>}
                {inputsStatus === 'saved' && <><i className="fas fa-check" /> All saved</>}
                {inputsStatus === 'error' && <><i className="fas fa-exclamation-circle" /> Not saved — press Save again</>}
              </span>
            )}
            {!processed && !isManager && unsavedIds.length > 0 && (
              <button className="btn btn-primary btn-sm" onClick={onSaveInputs} disabled={inputsStatus === 'saving'}
                title="Save every paid days / late deduction figure typed">
                <i className="fas fa-save" /> Save ({new Set(unsavedIds.map((k) => k.split(':')[0])).size})
              </button>
            )}
            {processed
              ? <span className="badge badge-success"><i className="fas fa-check" /> Processed</span>
              : <span className="badge badge-warning">Not Processed</span>}
            {processed && (held
              ? <span className="badge badge-warning" title="Employees cannot see these payslips on the website or the app"><i className="fas fa-eye-slash" /> Held — not visible to employees</span>
              : <span className="badge badge-info" title={`Released ${new Date(processed.released_at).toLocaleString('en-IN')}`}><i className="fas fa-eye" /> Visible to employees</span>)}
            <button className="btn btn-outline btn-sm" onClick={() => setShowGuide((v) => !v)}>
              <i className="fas fa-question-circle" /> {showGuide ? 'Hide rules' : 'How it is calculated'}
            </button>
            <button className={`btn btn-sm ${finalSheet ? 'btn-outline' : 'btn-primary'}`} onClick={() => onReviewOpen?.(true)}
              title="Review every figure of every employee, correct what looks wrong, then finalize and download">
              <i className="fas fa-file-excel" /> Salary Sheet{finalSheet ? ' (final)' : ''}
            </button>
            {otSeparate && !isManager && (
              <button className="btn btn-outline btn-sm" onClick={exportOtSheet} disabled={!otLines.length}
                title="Factory overtime, paid apart from the monthly salary (on the monthly gross, actual gross where set)">
                <i className="fas fa-clock" /> Factory OT Sheet{otLines.length ? ` (${otLines.length})` : ''}
              </button>
            )}
            {otSeparate && !isManager && otRelease && (otReleased ? (
              <>
                <span className="badge badge-info" title={`OT released ${new Date(otRelease.releasedAt).toLocaleString('en-IN')} — ${otRelease.count} employees see it`}>
                  <i className="fas fa-eye" /> OT visible to employees
                </span>
                {otChanged > 0 && (
                  <button className="btn btn-primary btn-sm" onClick={releaseOtNow} disabled={otBusy}
                    title="The OT sheet changed after it was released — employees still see the released figures">
                    <i className="fas fa-sync" /> Update released OT ({otChanged} changed)
                  </button>
                )}
                <button className="btn btn-outline btn-sm" onClick={holdOtNow} disabled={otBusy}>
                  <i className="fas fa-eye-slash" /> Hold OT
                </button>
              </>
            ) : (
              <button className="btn btn-success btn-sm" onClick={releaseOtNow} disabled={otBusy || !otReleaseLines.length}
                title="Employees see their OT hours and amount on My Payslips once released">
                <i className="fas fa-paper-plane" /> Release OT to employees
              </button>
            ))}
            {processed && (
              <>
                <button className="btn btn-outline btn-sm" onClick={onExportGL} title="Department-level debit/credit journal">
                  <i className="fas fa-book" /> GL
                </button>
                <button className="btn btn-outline btn-sm" onClick={onExportBank} title="Generic NEFT/RTGS-style bank payout file">
                  <i className="fas fa-university" /> Bank File
                </button>
              </>
            )}
            {!isManager && processed && onRelease && (held ? (
              <button className="btn btn-success btn-sm" onClick={() => onRelease(true)} title="Employees can see their payslip once released">
                <i className="fas fa-paper-plane" /> Release to employees
              </button>
            ) : (
              <button className="btn btn-outline btn-sm" onClick={() => onRelease(false)}><i className="fas fa-eye-slash" /> Hold again</button>
            ))}
            {!isManager && (processed ? (
              <button className="btn btn-danger btn-sm" onClick={onRevert}><i className="fas fa-undo" /> Revert</button>
            ) : view === 'final' && (
              <button className="btn btn-primary btn-sm" onClick={onProcess} disabled={processing || rows.length === 0 || !partsRun}
                title={partsRun ? 'Payslips are held until you release them to employees' : 'Run both parts first'}>
                {processing
                  ? <><div className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} /> Processing…</>
                  : <><i className="fas fa-play" /> {split ? 'Process final payroll' : 'Process Payroll'}</>}
              </button>
            ))}
          </div>
        </div>

        {showGuide && <div style={{ padding: '16px 20px 0', borderBottom: '1px solid var(--border)' }}><RaniwalaStructureGuide compact /></div>}

        {held && (
          <div style={{ padding: '10px 20px', borderBottom: '1px solid var(--border)', fontSize: 13, background: 'var(--warning-light)' }}>
            <i className="fas fa-eye-slash" style={{ color: 'var(--warning)', marginRight: 8 }} />
            These payslips are <strong>held</strong>: employees cannot see them on the website, the app or the assistant. Check the figures, then use
            <strong> Release to employees</strong> when they are final.
          </div>
        )}

        {split && (
          <div style={{ display: 'flex', gap: 8, padding: '12px 20px', borderBottom: '1px solid var(--border)', flexWrap: 'wrap' }}>
            {split.map((p) => (
              <button key={p.part} className={`btn btn-sm ${view === p.part ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab(p.part)}>
                {partRuns[p.part] ? <i className="fas fa-check-circle" /> : <i className="far fa-circle" />} Part {p.part} · {p.label}
                <span style={{ fontSize: 10, opacity: 0.8 }}> ({p.rule.label})</span>
              </button>
            ))}
            <button className={`btn btn-sm ${view === 'final' ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab('final')}>
              {processed ? <i className="fas fa-check-circle" /> : <i className="far fa-circle" />} Final payslip · both parts
            </button>
          </div>
        )}

        {activePart ? (
          <RaniwalaPartRun
            part={activePart}
            run={partRuns[activePart.part] || null}
            rows={(partRows[activePart.part] || []).filter((r) => !partRuns[activePart.part] || r.stored)}
            monthDays={monthDays}
            companyName={tenant?.company_name}
            isManager={isManager}
            busy={partBusy}
            finalProcessed={!!processed}
            dayOverrides={partDayOverrides[activePart.part] || {}}
            setDayOverrides={(id, days) => setPartDayOverrides((prev) => ({ ...prev, [activePart.part]: { ...(prev[activePart.part] || {}), [id]: days } }))}
            onTogglePf={(ids, on) => onTogglePartPf(activePart.part, ids, on)}
            onRun={() => onRunPart(activePart)}
            onUndo={() => onUndoPart(activePart)}
            onSavePf={() => onSavePartPf(activePart)}
            onDiscardPf={() => onDiscardPartPf(activePart)}
          />
        ) : (
        <>
        {split && !processed && !partsRun && (
          <div style={{ padding: '10px 20px', borderBottom: '1px solid var(--border)', fontSize: 13, color: 'var(--warning)' }}>
            <i className="fas fa-info-circle" /> Preview only: {split.filter((p) => !partRuns[p.part]).map((p) => `part ${p.part} (${p.label})`).join(' and ')} not run yet.
            Run both parts to process the final payroll.
          </div>
        )}
        <div style={{ display: 'flex', gap: 24, padding: '12px 20px', borderBottom: '1px solid var(--border)', fontSize: 13, flexWrap: 'wrap', alignItems: 'center' }}>
          <span><strong>{views.length}</strong> <span style={muted}>employees{leftViews.length ? ` (${leftViews.length} inactive, listed below)` : ''}</span></span>
          <span><strong>{fmt(sum((v) => v.totalEarnings))}</strong> <span style={muted}>earnings before deductions</span></span>
          <span><strong>{fmt(sum((v) => v.d.pfEmployee))}</strong> <span style={muted}>PF employee</span></span>
          <span><strong>{fmt(sum((v) => v.d.esicEmployee))}</strong> <span style={muted}>ESIC employee</span></span>
          <span><strong style={{ color: 'var(--success)' }}>{fmt(sum((v) => v.net))}</strong> <span style={muted}>net pay</span></span>
          <span><strong>{fmt(sum((v) => v.d.pfEmployer))}</strong> <span style={muted}>PF employer</span></span>
          <span><strong>{fmt(sum((v) => v.d.esicEmployer))}</strong> <span style={muted}>ESIC employer</span></span>
          <span><strong>{fmt(sum(ctcOf))}</strong> <span style={muted}>CTC</span></span>
          <input className="form-input" placeholder="Search name or code" value={search} onChange={(e) => setSearch(e.target.value)}
            style={{ marginLeft: 'auto', width: 200, padding: '6px 10px', fontSize: 12 }} />
        </div>

        {renderTable(shownActive, leftViews.length ? 'No active employees found' : 'No employees found')}
        </>
        )}
      </div>

      {!activePart && leftViews.length > 0 && (
        <div className="card" style={{ marginTop: 24, borderColor: 'var(--danger)' }}>
          <div className="card-header">
            <div>
              <h3 style={{ margin: 0 }}>Inactive employees · {monthLabel(month, year)}</h3>
              <div style={{ fontSize: 12, ...muted, marginTop: 2 }}>
                Left (or leaving) this month, paid only up to their last day. Check their days before processing; they are paid in the same run as everyone else.
              </div>
            </div>
            <button className="btn btn-outline btn-sm" onClick={() => exportRegister(true)} title="Salary sheet of the inactive employees only">
              <i className="fas fa-file-excel" /> Inactive Salary Sheet
            </button>
          </div>
          <div style={{ display: 'flex', gap: 24, padding: '12px 20px', borderBottom: '1px solid var(--border)', fontSize: 13, flexWrap: 'wrap' }}>
            <span><strong>{leftViews.length}</strong> <span style={muted}>employees</span></span>
            <span><strong>{fmt(sumOf(leftViews, (v) => v.totalEarnings))}</strong> <span style={muted}>earnings before deductions</span></span>
            <span><strong style={{ color: 'var(--success)' }}>{fmt(sumOf(leftViews, (v) => v.net))}</strong> <span style={muted}>net pay</span></span>
          </div>
          {renderTable(shownLeft, 'No inactive employees match the search')}
        </div>
      )}

      {reviewOpen && !activePart && (
        <RaniwalaSalaryReview
          show onClose={() => onReviewOpen?.(false)}
          tenantId={tenant?.id} month={month} year={year}
          lines={views.map(sheetLine).sort(byOutletThenName).map(({ v, emp, record }) => ({
            id: v.profileId, name: v.name, leaver: !!leavers[v.profileId], record, emp, slip: v.slip || null, parts: (v.d.parts || []).length,
            pay: processed ? null : rowById[v.profileId]?.pay || null,
            autoDays: processed ? undefined : autoPaidDays[v.profileId],
            hrDays: processed ? undefined : hrPaidDays[v.profileId],
          }))}
          sections={SHEET_SECTIONS}
          notes={SHEET_NOTE_BY_KEY}
          formulas={SHEET_FORMULAS}
          ties={SHEET_TIES}
          state={finalSheet ? 'final' : processed ? 'held' : 'draft'}
          releasedAt={processed?.released_at}
          readOnly={reviewReadOnly}
          canEdit={!processed && !reviewReadOnly}
          daysLocked={!!split}
          outletScoped={selectedOutletName || null}
          stale={stale}
          paidDaysOf={(id) => Math.max(0, (workDayOverrides[id] ?? monthDays) - (lateDays[id] || 0))}
          onPaidDays={(id, typed) => setWorkDayOverrides((prev) => ({ ...prev, [id]: typed + (lateDays[id] || 0) }))}
          lateOf={(id) => lateDays[id]}
          onLate={onLateDaysChange}
          tdsOf={(id) => Number(rowById[id]?.settings?.tds_monthly) || 0}
          onTds={async (id, n) => {
            const { data, error } = await savePayrollSettings(tenant.id, id, { tds_monthly: n });
            if (error) return showToast('Could not save TDS: ' + error.message, 'error');
            onSettingsSaved(data);
          }}
          onDetails={setEditId}
          onViewSlip={onViewSlip}
          inputsStatus={inputsStatus}
          unsavedCount={new Set(unsavedIds.map((k) => k.split(':')[0])).size}
          onSaveInputs={onSaveInputs}
          onDownload={exportRegister}
          onFinalize={onFinalize}
          onReopen={onRevert}
          busy={finalizing || processing}
        />
      )}

      {editRow && (
        <EmployeePayrollModal
          key={editRow.emp.id}
          row={editRow} tenant={tenant} profile={profile} month={month} year={year}
          additions={additions.filter((a) => a.profile_id === editRow.emp.id)}
          advances={advances.filter((a) => a.profile_id === editRow.emp.id && a.balance > 0)}
          onClose={() => setEditId(null)}
          onSettingsSaved={onSettingsSaved}
          onAdditionsChanged={onAdditionsChanged}
          onAdvancesChanged={onAdvancesChanged}
        />
      )}
    </>
  );
}
