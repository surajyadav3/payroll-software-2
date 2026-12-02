import React, { useMemo, useRef, useState } from 'react';
import * as XLSX from 'xlsx';
import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { fetchEmployeeMasterExtras, updateEmployee } from '@/services/employeeService';
import { fetchPayrollSettings, savePayrollSettings } from '@/services/payrollSettingsService';
import { setEmployeeSalary } from '@/services/employeeSalaryService';
import { updateProfileDetailsAsHr } from '@/services/profileDetailsService';
import { readSheets, planImport, writesFor } from '@/lib/reportImport';
import { fmt, fullName, isRaniwalaTenant } from '@/lib/helpers';
import { RANIWALA_RULES, raniwalaPfStatus, raniwalaEsicStatus, hasUan, withStatutorySwitch } from '@/lib/raniwalaPayroll';

const small = { fontSize: 11, color: 'var(--text-muted)' };
const ymdToDmy = (d) => (d ? String(d).slice(0, 10).split('-').reverse().join('/') : '');
const todayIst = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

/** A stored / imported value as HR reads it. */
function show(field, v) {
  if (v == null || v === '') return <span style={small}>empty</span>;
  switch (field.type) {
    case 'money': return fmt(v);
    case 'yesno': return v ? 'Yes' : 'No';
    case 'retention': return Number(v) ? `${v}%` : 'None';
    case 'date': return ymdToDmy(v);
    default: return String(v);
  }
}

/**
 * Master Report › Import: HR picks a workbook downloaded from the Master
 * Report (any sheet, edited in Excel), sees every change it would make per
 * employee — old → new — with anything that cannot be used and why, ticks
 * who to update and applies. Matching is by EMP CODE; a blank cell changes
 * nothing. Each value is saved the way its own screen saves it: profile
 * fields on the employee, retention / probation end / father's name in the
 * payroll settings, salary through set_employee_salary (with its history).
 *
 * `employees` = the Master Report roster (working employees, salary merged).
 */
export default function MasterReportImport({ show: open, onClose, tenant, employees, payroll, onDone }) {
  const fileRef = useRef(null);
  const [fileName, setFileName] = useState('');
  const [reading, setReading] = useState(false);
  const [result, setResult] = useState(null); // { sheets, plan }
  const [picked, setPicked] = useState(() => new Set());
  const [allowRisky, setAllowRisky] = useState(false);
  const [salaryFrom, setSalaryFrom] = useState(() => `${todayIst().slice(0, 7)}-01`);
  // Raniwala: PF / ESIC Yes / No from the sheet is saved from this month on
  // and carries on to every later month (like retention till probation ends).
  const [statutoryFrom, setStatutoryFrom] = useState(() => todayIst().slice(0, 7));
  const [applying, setApplying] = useState(false);
  const [done, setDone] = useState(null); // { ok, failed: [{ emp, error }] }
  const [showIgnored, setShowIgnored] = useState(false);
  const salaryPrivate = !!tenant?.salary_private;
  const raniwala = isRaniwalaTenant(tenant);

  const reset = () => {
    setFileName(''); setResult(null); setStatutoryFrom(todayIst().slice(0, 7)); setPicked(new Set()); setDone(null); setAllowRisky(false); setShowIgnored(false);
    if (fileRef.current) fileRef.current.value = '';
  };
  const close = () => { if (!applying) { reset(); onClose(); } };

  const readFile = async (file) => {
    if (!file) return;
    reset();
    setFileName(file.name);
    setReading(true);
    try {
      const wb = XLSX.read(await file.arrayBuffer(), { type: 'array' });
      const sheets = wb.SheetNames.map((name) => ({
        name, rows: XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: '' }),
      }));
      const { sheets: info, records } = readSheets(sheets);
      if (!Object.keys(records).length) {
        setResult({ sheets: info, plan: { rows: [], unmatched: [] } });
        return;
      }
      // What is stored now, to compare against.
      const [extrasRes, settingsRes] = await Promise.all([
        fetchEmployeeMasterExtras(tenant.id),
        payroll ? fetchPayrollSettings(tenant.id) : { data: {} },
      ]);
      if (extrasRes.error) throw extrasRes.error;
      if (settingsRes.error) throw settingsRes.error;
      const current = {};
      // PF / ESIC as payroll takes them this month — what the sheet printed.
      const [ty, tm] = todayIst().split('-').map(Number);
      const at = { year: ty, month: tm - 1 };
      employees.forEach((e) => {
        const x = extrasRes.data[e.id] || {};
        const d = x.details || {};
        const s = settingsRes.data[e.id] || {};
        current[e.id] = {
          _hasDetails: !!d.profile_id,
          fatherName: s.father_name, gender: d.gender, dob: x.date_of_birth || d.date_of_birth,
          maritalStatus: d.marital_status, bloodGroup: d.blood_group, nationality: d.nationality,
          personalEmail: d.personal_email, altPhone: d.work_number || d.residence_number,
          department: e.department, designation: e.designation, division: e.division, joinDate: e.join_date,
          // Bank / UAN as saved now (fresh), not as the page loaded them.
          pan: x.pan, aadhar: x.aadhar,
          bankName: 'bank_name' in x ? x.bank_name : e.bank_name,
          bankAcc: 'bank_acc' in x ? x.bank_acc : e.bank_acc,
          ifsc: 'ifsc_code' in x ? x.ifsc_code : e.ifsc_code,
          gross: salaryPrivate ? e.ctc : null,
          salaryCtc: salaryPrivate ? e.salary_ctc : e.ctc,
          actualGross: e.actual_gross,
          pfNumber: 'pf_number' in x ? x.pf_number : e.pf_number, esicNumber: x.esic_number,
          pfOn: raniwala
            ? raniwalaPfStatus({ gross: Number(e.ctc) || 0, uan: hasUan(e), settings: settingsRes.data[e.id], ...at, ctc: e.salary_ctc }).on
            : !!e.pf_enabled,
          esicOn: raniwala
            ? raniwalaEsicStatus({ gross: Number(e.ctc) || 0, settings: settingsRes.data[e.id], ...at }).on
            : !!e.esic_enabled,
          otApplicable: !!e.overtime_applicable, compOffEligible: !!e.comp_off_eligible,
          probationMonths: e.probation_months, passport: x.passport_number,
          // Never decided = no value, so an imported "None" is recorded as HR's decision.
          retention: s.retention_set_at || Number(s.retention_percent) ? Number(s.retention_percent) || 0 : null,
          probationEnd: s.probation_end_date,
        };
      });
      const plan = planImport({
        records, employees, current,
        opts: { salaryPrivate, payroll, defaultProbationMonths: isRaniwalaTenant(tenant) ? RANIWALA_RULES.probationMonths : 0 },
      });
      setResult({ sheets: info, plan, settings: settingsRes.data || {} });
      // Ticked by default: rows with a change and a name that matches.
      setPicked(new Set(plan.rows.filter((r) => r.items.length && !r.nameMismatch).map((r) => r.emp.id)));
    } catch (err) {
      showToast('Could not read the file: ' + err.message, 'error');
      setResult(null);
    } finally {
      setReading(false);
    }
  };

  const rows = result?.plan.rows || [];
  const usable = (r) => r.items.filter((i) => allowRisky || !i.risky);
  const chosen = rows.filter((r) => picked.has(r.emp.id) && usable(r).length);
  const changeCount = chosen.reduce((n, r) => n + usable(r).length, 0);
  const hasRisky = rows.some((r) => r.items.some((i) => i.risky));
  const hasSalary = chosen.some((r) => usable(r).some((i) => i.field.target === 'salary'));
  const hasStatutory = raniwala && chosen.some((r) => usable(r).some((i) => i.field.target === 'statutory'));
  const ignored = useMemo(() => {
    const seen = new Map();
    (result?.sheets || []).forEach((s) => s.ignored.forEach((g) => {
      if (!seen.has(g.header)) seen.set(g.header, g.why);
    }));
    return [...seen.entries()];
  }, [result]);

  const toggle = (id) => setPicked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const apply = async () => {
    if (!chosen.length) return;
    if (hasSalary && !salaryFrom) return showToast('Pick the date the salary changes apply from', 'error');
    // Never from an earlier month: those months' salary, PF / ESIC and
    // payslips stay as they were (user, 30 Nov 2026).
    const monthStart = `${todayIst().slice(0, 7)}-01`;
    if (hasSalary && salaryFrom < monthStart) return showToast('Salary changes cannot apply from before the 1st of this month', 'error');
    if (hasStatutory && statutoryFrom < monthStart.slice(0, 7)) return showToast('PF / ESIC changes cannot apply from before this month', 'error');
    if (hasStatutory && !/^\d{4}-\d{2}$/.test(statutoryFrom)) return showToast('Pick the month the PF / ESIC changes apply from', 'error');
    setApplying(true);
    const failed = [];
    let ok = 0;
    const one = async (r) => {
      const w = writesFor(usable(r), { salaryPrivate });
      const errs = [];
      // PF / ESIC Yes / No. Raniwala: HR's decision from the month picked on,
      // carried on to later months; a Yes also clears single months HR had
      // switched PF off from then on. Other tenants: the employee's flags.
      if ('pf' in w.statutory || 'esic' in w.statutory) {
        if (raniwala) {
          const cur = result?.settings?.[r.emp.id] || {};
          if ('pf' in w.statutory) {
            w.settings.pf_switches = withStatutorySwitch(cur.pf_switches, statutoryFrom, w.statutory.pf);
            if (w.statutory.pf) w.settings.pf_off_months = (cur.pf_off_months || []).filter((k) => k < statutoryFrom);
          }
          if ('esic' in w.statutory) w.settings.esic_switches = withStatutorySwitch(cur.esic_switches, statutoryFrom, w.statutory.esic);
        } else {
          if ('pf' in w.statutory) w.profile.pf_enabled = w.statutory.pf;
          if ('esic' in w.statutory) w.profile.esic_enabled = w.statutory.esic;
        }
      }
      if (Object.keys(w.profile).length) {
        const { error } = await updateEmployee(r.emp.id, w.profile);
        if (error) errs.push(`details: ${error.message}`);
      }
      if (Object.keys(w.details).length) {
        const { updated, error } = await updateProfileDetailsAsHr(r.emp.id, w.details);
        if (error || !updated) errs.push(`personal details: ${error?.message || 'not saved'}`);
      }
      if (Object.keys(w.settings).length) {
        const { error } = await savePayrollSettings(tenant.id, r.emp.id, w.settings);
        if (error) errs.push(`retention / probation / PF / ESIC: ${error.message}`);
      }
      if (Object.keys(w.salary).length) {
        const { error } = await setEmployeeSalary({
          profileId: r.emp.id, ...w.salary, effectiveFrom: salaryFrom,
          source: 'master report import', note: fileName ? `Imported from ${fileName}` : null,
        });
        if (error) errs.push(`salary: ${error.message}`);
      }
      if (errs.length) failed.push({ emp: r.emp, error: errs.join('; ') });
      else ok += 1;
    };
    // A few at a time.
    for (let i = 0; i < chosen.length; i += 4) {
      await Promise.all(chosen.slice(i, i + 4).map(one));
    }
    setApplying(false);
    setDone({ ok, failed });
    showToast(failed.length ? `${ok} updated, ${failed.length} failed` : `${ok} employee${ok === 1 ? '' : 's'} updated`, failed.length ? 'warning' : 'success');
    onDone?.();
  };

  return (
    <Modal
      show={open} onClose={close} width="1000px"
      title="Import a Master Report sheet"
      footer={done ? (
        <>
          <button className="btn btn-outline" onClick={reset}>Import another file</button>
          <button className="btn btn-primary" onClick={close}>Close</button>
        </>
      ) : (
        <>
          <button className="btn btn-outline" onClick={close} disabled={applying}>Cancel</button>
          <button className="btn btn-primary" onClick={apply} disabled={applying || reading || !chosen.length}>
            {applying
              ? <><div className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} /> Saving…</>
              : <><i className="fas fa-check" /> Apply {changeCount} change{changeCount === 1 ? '' : 's'} to {chosen.length} employee{chosen.length === 1 ? '' : 's'}</>}
          </button>
        </>
      )}
    >
      {done ? (
        <div>
          <div className="alert alert-success" style={{ marginBottom: 12 }}>
            {done.ok} employee{done.ok === 1 ? '' : 's'} updated from {fileName}.
          </div>
          {done.failed.length > 0 && (
            <div className="alert alert-danger">
              <strong>{done.failed.length} not (fully) saved:</strong>
              <ul style={{ margin: '6px 0 0 18px' }}>
                {done.failed.map((f) => <li key={f.emp.id}>{f.emp.employee_id} {fullName(f.emp)} — {f.error}</li>)}
              </ul>
            </div>
          )}
        </div>
      ) : (
        <>
          <div style={{ display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap', marginBottom: 12 }}>
            <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="form-input" style={{ maxWidth: 360 }}
              disabled={reading || applying} onChange={(e) => readFile(e.target.files?.[0])} />
            {reading && <span style={small}><div className="spinner" style={{ width: 12, height: 12, borderWidth: 2, display: 'inline-block', marginRight: 6 }} />Reading…</span>}
          </div>
          {!result && !reading && (
            <div style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
              Download a report from this page, correct or fill it in Excel, and import it here. Rows are matched by
              <strong> EMP CODE</strong>; only cells that differ from the system are changed and an <strong>empty cell changes nothing</strong>.
              You see every change before anything is saved.
              <div style={{ marginTop: 8 }}>
                Imported: father's name, gender, date of birth, marital status, blood group, nationality, personal email, alternate
                phone, department, designation, division, join date, PAN, Aadhaar, passport, OT applicable, comp off eligible,
                probation months, IFSC{payroll ? ', bank name / account, monthly gross, CTC, actual gross, UAN, ESIC no., PF Enabled / ESIC Enabled (Yes / No — payroll follows it from the month you pick and every month after), retention (None / 5% / 10%) and probation end date' : ''}.
                {!payroll && ' Salary, bank name / account and retention columns need the HR (payroll) login.'}
              </div>
              <div style={{ marginTop: 6, ...small }}>
                Not imported: report figures (days, totals, balances) and fields with their own screen — login email / phone,
                outlet, manager / HOD, weekly off, shift, leave balances, addresses.
              </div>
            </div>
          )}

          {result && (
            <>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
                {result.sheets.map((s) => (
                  <span key={s.name} className={`badge ${s.skipped ? 'badge-warning' : 'badge-success'}`} title={s.skipped || `Imports: ${s.fields.join(', ')}`}>
                    {s.name}{s.skipped ? ` — skipped (${s.skipped})` : ` — ${s.fields.length} column${s.fields.length === 1 ? '' : 's'}`}
                  </span>
                ))}
              </div>
              {ignored.length > 0 && (
                <div style={{ ...small, marginBottom: 10 }}>
                  <button type="button" className="btn btn-sm btn-outline" style={{ fontSize: 11, padding: '2px 8px' }} onClick={() => setShowIgnored((v) => !v)}>
                    {showIgnored ? 'Hide' : 'Show'} {ignored.length} column{ignored.length === 1 ? '' : 's'} not imported
                  </button>
                  {showIgnored && (
                    <ul style={{ margin: '6px 0 0 18px' }}>
                      {ignored.map(([h, why]) => <li key={h}><strong>{h}</strong> — {why}</li>)}
                    </ul>
                  )}
                </div>
              )}

              {(hasRisky || hasSalary || hasStatutory) && (
                <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap', padding: '10px 12px', border: '1px solid var(--border)', borderRadius: 8, marginBottom: 12, fontSize: 13 }}>
                  {hasSalary && (
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      Salary changes apply from
                      <input type="date" className="form-input" style={{ maxWidth: 160 }} min={`${todayIst().slice(0, 7)}-01`} value={salaryFrom} onChange={(e) => setSalaryFrom(e.target.value)} />
                      <span style={small}>payroll of that month onward uses the new salary</span>
                    </label>
                  )}
                  {hasStatutory && (
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      PF / ESIC changes apply from
                      <input type="month" className="form-input" style={{ maxWidth: 170 }} min={todayIst().slice(0, 7)} value={statutoryFrom} onChange={(e) => setStatutoryFrom(e.target.value)} />
                      <span style={small}>payroll of that month and every month after uses the sheet&apos;s Yes / No</span>
                    </label>
                  )}
                  {hasRisky && (
                    <label style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <input type="checkbox" checked={allowRisky} onChange={(e) => setAllowRisky(e.target.checked)} />
                      Also change join dates <span style={small}>(re-pulls attendance from the new date and re-credits joining leave)</span>
                    </label>
                  )}
                </div>
              )}

              {rows.length === 0 && !result.plan.unmatched.length ? (
                <div style={{ padding: 24, textAlign: 'center', color: 'var(--text-muted)' }}>
                  Nothing to change — the file matches what is in the system.
                </div>
              ) : (
                <div className="table-container" style={{ maxHeight: '48vh', overflowY: 'auto' }}>
                  <table>
                    <thead>
                      <tr>
                        <th style={{ width: 1 }}>
                          <input
                            type="checkbox" aria-label="Tick all"
                            checked={rows.filter((r) => r.items.length).every((r) => picked.has(r.emp.id))}
                            onChange={(e) => setPicked(e.target.checked ? new Set(rows.filter((r) => r.items.length).map((r) => r.emp.id)) : new Set())}
                          />
                        </th>
                        <th>EMP Code</th>
                        <th>Employee</th>
                        <th>Changes (now → from the sheet)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((r) => (
                        <tr key={r.emp.id} style={{ opacity: picked.has(r.emp.id) || !r.items.length ? 1 : 0.6 }}>
                          <td>
                            {r.items.length > 0 && <input type="checkbox" checked={picked.has(r.emp.id)} onChange={() => toggle(r.emp.id)} aria-label={`Update ${fullName(r.emp)}`} />}
                          </td>
                          <td style={{ fontFamily: 'monospace' }}>{r.emp.employee_id}</td>
                          <td>
                            <strong>{fullName(r.emp)}</strong>
                            {r.nameMismatch && (
                              <div style={{ fontSize: 11, color: 'var(--danger)' }}>
                                Sheet says "{r.nameMismatch}" — check the EMP CODE (not ticked)
                              </div>
                            )}
                          </td>
                          <td>
                            {r.items.map((i) => (
                              <div key={i.field.key} style={{ fontSize: 13, opacity: i.risky && !allowRisky ? 0.5 : 1 }}>
                                <span style={{ color: 'var(--text-muted)' }}>{i.field.label}:</span>{' '}
                                {show(i.field, i.from)} <i className="fas fa-arrow-right" style={{ fontSize: 10, margin: '0 4px', color: 'var(--text-muted)' }} />
                                <strong>{show(i.field, i.to)}</strong>
                                {i.derived && <span style={small}> ({i.derived})</span>}
                                {i.risky && !allowRisky && <span style={small}> — tick "Also change join dates" to apply</span>}
                              </div>
                            ))}
                            {r.errors.map((e) => (
                              <div key={e} style={{ fontSize: 12, color: 'var(--danger)' }}><i className="fas fa-triangle-exclamation" style={{ marginRight: 4 }} />{e}</div>
                            ))}
                          </td>
                        </tr>
                      ))}
                      {result.plan.unmatched.map((u) => (
                        <tr key={`u-${u.code}`} style={{ opacity: 0.7 }}>
                          <td />
                          <td style={{ fontFamily: 'monospace' }}>{u.code}</td>
                          <td>{u.name || '—'}</td>
                          <td style={{ fontSize: 12, color: 'var(--danger)' }}>Not imported — {u.why === 'no employee with this EMP CODE' ? 'no working employee with this EMP CODE' : u.why}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </>
      )}
    </Modal>
  );
}
