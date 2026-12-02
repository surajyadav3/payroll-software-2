import { useEffect, useMemo, useState } from 'react';
import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { fullName } from '@/lib/helpers';
import { setEmployeeSalary, fetchEmployeeSalaryRevisions } from '@/services/employeeSalaryService';
import { fetchEmployeePayrollSettings, savePayrollSettings } from '@/services/payrollSettingsService';
import { fetchPayrollMonthStates } from '@/services/payrollService';
import { withEffectiveDates } from '@/lib/salaryAsOf';
import {
  raniwalaStructure, raniwalaPf, raniwalaEsic, raniwalaPfStatus, raniwalaEsicStatus,
  withStatutorySwitch, statutoryReasonText, PF_STATUS_TEXT, ESIC_STATUS_TEXT, hasUan,
  raniwalaCtcIsGross, raniwalaPfMandatory, RANIWALA_RULES,
} from '@/lib/raniwalaPayroll';

// Raniwala: change an employee's salary — and whether PF / ESIC is deducted —
// from a chosen month on (user, 30 Nov 2026: "not increment … an employee
// lies in PF or ESIC now but HR wants to update his salary and make him out
// of PF; the previous months stay as they were, from the month HR changes it
// the new salary applies, and the same for the future until changed again").
//
// Nothing new underneath, two things that already work month by month:
//   * the salary goes into employee_salary_history with effective_from = the
//     1st of the month (set_employee_salary): payroll picks each month's
//     salary by effective date (lib/salaryAsOf), so earlier months keep the
//     old one;
//   * PF / ESIC Yes or No goes into employee_payroll_settings.pf_switches /
//     esic_switches as { from: 'YYYY-MM', on } — the same standing decision a
//     Master Report import writes (statutorySwitchAt): it holds for that
//     month and every later one, wins over the Basic / UAN rules, and any
//     later decision already saved gives way to this one.
// HR picks the month it starts from: the current month (India time) or an
// earlier one whose payroll is not finalised yet (user, 1 Dec 2026: "give me
// option to select previous months … until the payroll ran for a month or
// the payroll didn't get finalised"). The list goes back to the month after
// the latest finalised (released) payroll — never before the joining month,
// and at most MAX_BACK months — so a month already paid is never changed. A
// month processed but held still shows: its payroll has to be reverted and
// run again to take the new figures (the Run Payroll page flags it).

const inr = (v) => `₹${Math.round(Number(v) || 0).toLocaleString('en-IN')}`;
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthLabel = (key) => {
  const [y, m] = String(key || '').split('-').map(Number);
  return y && m ? `${MONTH_NAMES[m - 1]} ${y}` : '';
};
const thisMonthIst = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7);
const ymOf = (key) => {
  const [y, m] = key.split('-').map(Number);
  return { year: y, month: m - 1 };
};

const shiftMonth = (key, n) => {
  const { year, month } = ymOf(key);
  const d = new Date(year, month + n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};
const MAX_BACK = 12;

/**
 * Months HR may start a change from, newest first: this month back to the
 * month after the latest finalised payroll (and not before joining).
 */
function openMonths(states, joinDate) {
  const now = thisMonthIst();
  const lastFinal = states.find((m) => m.finalised && m.key <= now)?.key;
  let floor = shiftMonth(now, -MAX_BACK);
  if (lastFinal && shiftMonth(lastFinal, 1) > floor) floor = shiftMonth(lastFinal, 1);
  const joined = joinDate ? String(joinDate).slice(0, 7) : null;
  if (joined && joined > floor) floor = joined <= now ? joined : now;
  const byKey = Object.fromEntries(states.map((m) => [m.key, m]));
  const out = [];
  for (let k = now; k >= floor; k = shiftMonth(k, -1)) out.push({ key: k, processed: !!byKey[k]?.processed });
  return out;
}

const blankForm = () => ({ from: thisMonthIst(), gross: '', ctc: '', actualGross: '', pf: 'keep', esic: 'keep', note: '' });

export default function RaniwalaSalaryChangeModal({ show, onClose, employee, tenantId, onSaved }) {
  const [settings, setSettings] = useState(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(blankForm);
  // Until the payroll months are read (or if that fails) only this month.
  const [months, setMonths] = useState(() => [{ key: thisMonthIst(), processed: false }]);
  const [revisions, setRevisions] = useState([]);

  useEffect(() => {
    if (!show || !employee) return;
    setForm(blankForm());
    setSettings(null);
    setMonths([{ key: thisMonthIst(), processed: false }]);
    setRevisions([]);
    setLoading(true);
    Promise.all([
      fetchEmployeePayrollSettings(employee.id).then(({ data, error }) => {
        if (error) showToast('Could not read PF / ESIC settings: ' + error.message, 'error');
        setSettings(data || {});
      }),
      tenantId && fetchPayrollMonthStates(tenantId).then(({ data, error }) => {
        if (error) showToast('Could not read payroll months — only this month can be picked: ' + error.message, 'error');
        else setMonths(openMonths(data, employee.join_date));
      }),
      fetchEmployeeSalaryRevisions(employee.id).then(({ data, error }) => {
        if (error) showToast('Could not read salary history: ' + error.message, 'error');
        setRevisions(data || []);
      }),
    ]).finally(() => setLoading(false));
  }, [show, employee, tenantId]);

  const minMonth = thisMonthIst();
  const current = {
    gross: Number(employee?.ctc) || 0,
    ctc: employee?.salary_ctc == null ? null : Number(employee.salary_ctc),
    actualGross: employee?.actual_gross == null ? null : Number(employee.actual_gross),
  };
  const uan = hasUan(employee);
  const newGross = Number(form.gross) || 0;
  const grossFrom = newGross || current.gross;
  // CTC = Gross means no PF above the compulsory Basic (raniwalaCtcIsGross).
  const ctcFrom = form.ctc === '' ? current.ctc : Number(form.ctc);
  const ctcIsGross = raniwalaCtcIsGross(ctcFrom, grossFrom);

  // PF / ESIC today, and in the chosen month once this is saved.
  const now = ymOf(minMonth);
  const at = ymOf(form.from || minMonth);
  const pfNow = raniwalaPfStatus({ gross: current.gross, uan, settings, ...now, ctc: current.ctc });
  const esicNow = raniwalaEsicStatus({ gross: current.gross, settings, ...now });
  const nextSettings = useMemo(() => ({
    ...(settings || {}),
    pf_switches: form.pf === 'keep' ? settings?.pf_switches : withStatutorySwitch(settings?.pf_switches, form.from, form.pf === 'yes'),
    esic_switches: form.esic === 'keep' ? settings?.esic_switches : withStatutorySwitch(settings?.esic_switches, form.from, form.esic === 'yes'),
  }), [settings, form.pf, form.esic, form.from]);
  const pfAt = raniwalaPfStatus({ gross: grossFrom, uan, settings: nextSettings, ...at, ctc: ctcFrom });
  const esicAt = raniwalaEsicStatus({ gross: grossFrom, settings: nextSettings, ...at });

  // A full month with every day paid, before retention / advance / TDS.
  const structure = raniwalaStructure(grossFrom);
  const pfAmt = pfAt.on ? raniwalaPf(structure.basic) : { employee: 0, employer: 0 };
  const esicAmt = esicAt.on ? raniwalaEsic(structure.basic, structure.basic, esicAt.force) : { employee: 0, employer: 0 };
  const takeHome = grossFrom - pfAmt.employee - esicAmt.employee;

  const salaryChanged = newGross > 0 || form.ctc !== '' || form.actualGross !== '';
  const statutoryChanged = form.pf !== 'keep' || form.esic !== 'keep';
  const fromMonth = months.find((m) => m.key === form.from);
  // A salary change already in force from a date after the picked month's
  // 1st would still win from that date (payroll takes the latest effective
  // date) and the employee's current salary would be overwritten with the
  // older figures — so a new salary cannot start before it. A change still
  // waiting for a later month (pending) is fine: it applies after this one.
  const inForce = withEffectiveDates(revisions).filter((r) => !r.pending);
  const laterChange = inForce
    .filter((r) => r.effective.slice(0, 7) > form.from)
    .sort((a, b) => b.effective.localeCompare(a.effective))[0] || null;
  const laterLabel = laterChange ? monthLabel(laterChange.effective.slice(0, 7)) : '';
  // A change dated later in the picked month itself (an increment from the
  // 15th): payroll pays the month on the latest effective date in it, so the
  // new salary takes that same date — same date, saved last wins.
  const effectiveFrom = inForce
    .map((r) => r.effective)
    .filter((d) => d.slice(0, 7) === form.from)
    .reduce((max, d) => (d > max ? d : max), `${form.from}-01`);
  const save = async () => {
    if (!salaryChanged && !statutoryChanged) return showToast('Enter a new salary or change PF / ESIC', 'error');
    if (salaryChanged && laterChange) {
      return showToast(`A salary change from ${laterLabel} is already saved — pick ${laterLabel} or later for a new salary (PF / ESIC alone can still start earlier)`, 'error');
    }
    if (form.gross !== '' && !(newGross > 0)) return showToast('New monthly gross must be more than 0', 'error');
    const actualFrom = form.actualGross === '' ? current.actualGross : Number(form.actualGross);
    if (actualFrom != null && actualFrom > grossFrom) return showToast(`Actual gross (${inr(actualFrom)}) cannot be above the gross — enter a new actual gross, or 0 to remove it`, 'error');
    setSaving(true);
    try {
      // Check again: the month may have been finalised (or a new month begun)
      // while the form was open.
      const { data: states, error: stErr } = await fetchPayrollMonthStates(tenantId);
      if (stErr) throw stErr;
      if (!openMonths(states, employee.join_date).some((m) => m.key === form.from)) {
        throw new Error(`${monthLabel(form.from)} can no longer be changed (its payroll is finalised or a new month has started) — close and open Change Salary again`);
      }
      const note = form.note.trim() || null;
      if (salaryChanged) {
        const { error } = await setEmployeeSalary({
          profileId: employee.id,
          gross: newGross || null,
          ctc: form.ctc === '' ? null : form.ctc,
          actualGross: form.actualGross === '' ? null : form.actualGross,
          effectiveFrom,
          source: 'salary change',
          note,
        });
        if (error) throw error;
      }
      if (statutoryChanged) {
        const patch = {};
        if (form.pf !== 'keep') patch.pf_switches = nextSettings.pf_switches;
        if (form.esic !== 'keep') patch.esic_switches = nextSettings.esic_switches;
        const { error } = await savePayrollSettings(tenantId, employee.id, patch);
        if (error) throw new Error((salaryChanged ? 'Salary saved, but PF / ESIC was not: ' : '') + error.message);
      }
      showToast(`Saved. From ${monthLabel(form.from)} payroll uses the new figures; earlier months stay as they were.`, 'success');
      onSaved?.();
      onClose();
    } catch (err) {
      showToast('Error: ' + err.message, 'error');
    } finally {
      setSaving(false);
    }
  };

  const yesNo = (s) => (s.on ? 'Yes' : 'No');
  const statusLine = (s, texts) => `${yesNo(s)} — ${statutoryReasonText(s, texts) || ''}`.replace(/ — $/, '');

  return (
    <Modal show={show} onClose={onClose} title={`Change Salary — ${fullName(employee)}`} width="720px"
      footer={<>
        <button className="btn btn-outline" onClick={onClose} disabled={saving}>Cancel</button>
        <button className="btn btn-primary" onClick={save} disabled={saving || loading}>
          {saving ? <><div className="spinner" style={{ width: 16, height: 16, borderWidth: 2 }} /> Saving…</> : <><i className="fas fa-check" /> Save change</>}
        </button>
      </>}
    >
      {loading ? (
        <div style={{ textAlign: 'center', padding: 40 }}><div className="spinner" style={{ margin: '0 auto' }} /></div>
      ) : (
        <div>
          <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', padding: '10px 14px', marginBottom: 14, border: '1px solid var(--border)', borderRadius: 8, fontSize: 13 }}>
            <div><span style={{ color: 'var(--text-muted)' }}>Monthly Gross now</span><br /><strong style={{ fontSize: 15 }}>{inr(current.gross)}</strong></div>
            <div><span style={{ color: 'var(--text-muted)' }}>CTC now</span><br /><strong style={{ fontSize: 15 }}>{current.ctc == null ? '—' : inr(current.ctc)}</strong></div>
            {current.actualGross != null && <div><span style={{ color: 'var(--text-muted)' }}>Actual gross now</span><br /><strong style={{ fontSize: 15 }}>{inr(current.actualGross)}</strong></div>}
            <div><span style={{ color: 'var(--text-muted)' }}>PF ({monthLabel(minMonth)})</span><br /><strong>{statusLine(pfNow, PF_STATUS_TEXT)}</strong></div>
            <div><span style={{ color: 'var(--text-muted)' }}>ESIC ({monthLabel(minMonth)})</span><br /><strong>{statusLine(esicNow, ESIC_STATUS_TEXT)}</strong></div>
          </div>

          <div className="form-row">
            <div className="form-group">
              <label className="form-label">Applies from</label>
              <select className="form-input" value={form.from} onChange={(e) => setForm({ ...form, from: e.target.value })}>
                {months.map((m) => (
                  <option key={m.key} value={m.key}>
                    {monthLabel(m.key)}{m.key === minMonth ? ' (this month)' : m.processed ? ' — processed, not finalised' : ' — payroll not run'} onwards
                  </option>
                ))}
              </select>
              <div className="form-hint">
                This month, or an earlier month whose payroll is not finalised yet. Months before {monthLabel(form.from)} keep
                the old salary and PF / ESIC; it carries on every month after, until changed again.
              </div>
              {fromMonth?.processed && (
                <div className="form-hint" style={{ color: 'var(--warning, #d97706)', fontWeight: 600 }}>
                  {monthLabel(form.from)} payroll is already processed (not released). Revert it and run it again on Run Payroll so its payslips take the new figures.
                </div>
              )}
              {salaryChanged && laterChange && (
                <div className="form-hint" style={{ color: 'var(--danger, #dc2626)', fontWeight: 600 }}>
                  A salary change from {laterLabel} is already saved ({inr(laterChange.gross)}). A new salary must start from {laterLabel} or later.
                </div>
              )}
            </div>
            <div className="form-group">
              <label className="form-label">New Monthly Gross (₹)</label>
              <input type="number" min="0" className="form-input" placeholder={`Empty = keep ${inr(current.gross)}`}
                value={form.gross} onChange={(e) => setForm({ ...form, gross: e.target.value })} />
            </div>
          </div>

          <div className="form-row">
            <div className="form-group">
              <label className="form-label">New Monthly CTC (₹)</label>
              <input type="number" min="0" className="form-input" placeholder="Empty = keep as it is"
                value={form.ctc} onChange={(e) => setForm({ ...form, ctc: e.target.value })} />
              {ctcIsGross ? (
                <div className="form-hint" style={{ fontWeight: 600 }}>
                  CTC = Gross: no PF on top.
                  {raniwalaPfMandatory(grossFrom)
                    ? ` But Basic ${inr(structure.basic)} is ${inr(RANIWALA_RULES.pfBasicCeiling)} or less, so PF is still compulsory.`
                    : ' PF will not be deducted.'}
                  {esicAt.on ? ` ESIC still applies (Basic ${inr(structure.basic)} is ${inr(RANIWALA_RULES.esicBasicLimit)} or less).` : ''}
                </div>
              ) : (
                <div className="form-hint">Gross {inr(grossFrom)} + employer PF {inr(pfAmt.employer)} + employer ESIC {inr(esicAmt.employer)} = {inr(grossFrom + pfAmt.employer + esicAmt.employer)}. Same as gross = no PF.</div>
              )}
            </div>
            <div className="form-group">
              <label className="form-label">New Actual Gross (₹)</label>
              <input type="number" min="0" className="form-input" placeholder="Empty = keep · 0 = remove"
                value={form.actualGross} onChange={(e) => setForm({ ...form, actualGross: e.target.value })} />
              <div className="form-hint">Only for staff paid on a lower actual gross (Gross Advance).</div>
            </div>
          </div>

          <div className="form-row">
            <div className="form-group">
              <label className="form-label">PF from {monthLabel(form.from)}</label>
              <select className="form-input" value={form.pf} onChange={(e) => setForm({ ...form, pf: e.target.value })}>
                <option value="keep">Keep as now ({yesNo(pfNow)})</option>
                <option value="yes">Yes — deduct PF</option>
                <option value="no">No — out of PF</option>
              </select>
              {form.pf === 'no' && uan && <div className="form-hint">The UAN stays on the record; PF is just not deducted from {monthLabel(form.from)}.</div>}
            </div>
            <div className="form-group">
              <label className="form-label">ESIC from {monthLabel(form.from)}</label>
              <select className="form-input" value={form.esic} onChange={(e) => setForm({ ...form, esic: e.target.value })}>
                <option value="keep">Keep as now ({yesNo(esicNow)})</option>
                <option value="yes">Yes — deduct ESIC</option>
                <option value="no">No — out of ESIC</option>
              </select>
            </div>
          </div>

          <div className="form-group">
            <label className="form-label">Reason / note</label>
            <input className="form-input" placeholder="e.g. Salary revised, moved out of PF on employee's request"
              value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} />
          </div>

          <div style={{ padding: '10px 14px', borderRadius: 8, background: 'var(--bg-secondary, var(--bg-card))', border: '1px solid var(--border)', fontSize: 13 }}>
            <div style={{ fontWeight: 700, marginBottom: 6 }}>{monthLabel(form.from)} onwards — a full month, every day paid</div>
            <div style={{ display: 'flex', gap: 20, flexWrap: 'wrap' }}>
              <span>Gross <strong>{inr(grossFrom)}</strong></span>
              <span>Basic <strong>{inr(structure.basic)}</strong></span>
              <span>PF <strong>{pfAt.on ? `${inr(pfAmt.employee)}` : 'No'}</strong></span>
              <span>ESIC <strong>{esicAt.on ? `${inr(esicAmt.employee)}` : 'No'}</strong></span>
              <span>Take-home <strong>{inr(takeHome)}</strong></span>
            </div>
            <div className="form-hint" style={{ marginTop: 6 }}>Before retention, advance, TDS and attendance. PF: {statutoryReasonText(pfAt, PF_STATUS_TEXT)}. ESIC: {statutoryReasonText(esicAt, ESIC_STATUS_TEXT)}.</div>
          </div>
        </div>
      )}
    </Modal>
  );
}
