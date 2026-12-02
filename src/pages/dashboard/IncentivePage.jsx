import { useEffect, useState, useCallback, useMemo } from 'react';
import Header from '@/components/Header';
import StatCard from '@/components/StatCard';
import { showToast } from '@/components/Toast';
import { useAuth } from '@/context/AuthContext';
import { useOutletView } from '@/context/OutletViewContext';
import { listPayrollEmployees } from '@/services/employeeService';
import { listMonthlyIncentives, createMonthlyIncentive, updateMonthlyIncentive, deleteMonthlyIncentive } from '@/services/incentiveService';
import { fmt, fullName, monthLabel, scopedToOutlet, isRaniwalaTenant, isRaniwalaNonPayrollLogin } from '@/lib/helpers';
import { incentiveActiveIn } from '@/lib/raniwalaPayroll';
import * as XLSX from 'xlsx';

const muted = { color: 'var(--text-muted)' };
const small = { fontSize: 11, ...muted };

const pad = (n) => String(n).padStart(2, '0');
const now = new Date();
const THIS_YM = `${now.getFullYear()}-${pad(now.getMonth() + 1)}`;
// 'YYYY-MM' ↔ { year, month (1-based) }
const toYm = (year, month) => `${year}-${pad(month)}`;
const fromYm = (ym) => ({ year: Number(ym.slice(0, 4)), month: Number(ym.slice(5, 7)) });
const ymText = (year, month) => monthLabel(month - 1, year);
const prevYm = (ym) => { const { year, month } = fromYm(ym); return month === 1 ? toYm(year - 1, 12) : toYm(year, month - 1); };
const blank = { profile_id: '', amount: '', remark: '', from: THIS_YM };

/**
 * Payroll › Incentive (Raniwala): HR adds an employee with a monthly amount.
 * From the start month on, every month's Run Payroll pays it as an arrear
 * ("Incentive", remark = HR's remark) on that month's paid days:
 * amount × paid days ÷ month days. It keeps going until HR removes it, which
 * sets the last month it is paid. See monthly_incentives (20261126_2) and
 * calcRaniwalaPay. A month already processed keeps what its payslip has.
 */
export default function IncentivePage() {
  const { tenant, profile } = useAuth();
  const { outletProfileIds } = useOutletView();
  const [employees, setEmployees] = useState([]);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState(blank);
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [edit, setEdit] = useState(null);       // { id, amount, remark }
  const [removing, setRemoving] = useState(null); // { id, last }
  const [showEnded, setShowEnded] = useState(false);
  const raniwala = isRaniwalaTenant(tenant);

  const fetchData = useCallback(async () => {
    if (!tenant || !raniwala) return;
    setLoading(true);
    try {
      const [empRes, incRes] = await Promise.all([
        listPayrollEmployees(tenant.id, `${THIS_YM}-01`),
        listMonthlyIncentives(tenant.id),
      ]);
      if (empRes.error || incRes.error) showToast('Could not load: ' + (empRes.error || incRes.error).message, 'error');
      setEmployees(scopedToOutlet(empRes.data, outletProfileIds, 'id').filter((e) => !isRaniwalaNonPayrollLogin(e)));
      setRows(scopedToOutlet(incRes.data, outletProfileIds));
    } finally {
      setLoading(false);
    }
  }, [tenant, raniwala, outletProfileIds]);

  useEffect(() => { fetchData(); }, [fetchData]);

  const byId = useMemo(() => Object.fromEntries(employees.map((e) => [e.id, e])), [employees]);
  const label = (e) => [e.employee_id, fullName(e)].filter(Boolean).join(' · ');
  const options = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = q ? employees.filter((e) => label(e).toLowerCase().includes(q)) : employees;
    return [...list].sort((a, b) => String(a.employee_id || '').localeCompare(String(b.employee_id || ''), undefined, { numeric: true }));
  }, [employees, search]);

  const cur = fromYm(THIS_YM);
  const ongoing = (r) => r.to_year == null || toYm(r.to_year, r.to_month) >= THIS_YM;
  const sorted = useMemo(() => [...rows].sort((a, b) =>
    String(byId[a.profile_id]?.employee_id || '').localeCompare(String(byId[b.profile_id]?.employee_id || ''), undefined, { numeric: true })
    || String(a.created_at).localeCompare(String(b.created_at))), [rows, byId]);
  const active = sorted.filter(ongoing);
  const ended = sorted.filter((r) => !ongoing(r));
  const shown = showEnded ? sorted : active;
  const paidThisMonth = rows.filter((r) => incentiveActiveIn(r, cur.year, cur.month - 1));
  const monthlyTotal = paidThisMonth.reduce((t, r) => t + Number(r.amount || 0), 0);

  const add = async () => {
    if (!form.profile_id) return showToast('Select the employee', 'error');
    const amount = Math.round(Number(form.amount));
    if (!(amount > 0)) return showToast('Enter the monthly incentive amount', 'error');
    if (!form.from) return showToast('Pick the month it starts from', 'error');
    if (active.some((r) => r.profile_id === form.profile_id)
      && !confirm('This employee already has an incentive running. Add another one as well?')) return;
    const { year, month } = fromYm(form.from);
    setSaving(true);
    const { error } = await createMonthlyIncentive(tenant.id, profile.id, {
      profile_id: form.profile_id, amount, remark: form.remark.trim(), from_year: year, from_month: month,
    });
    setSaving(false);
    if (error) return showToast('Could not add: ' + error.message, 'error');
    showToast(`Added — paid as Incentive from ${ymText(year, month)} every month, on the paid days`, 'success');
    setForm(blank);
    setSearch('');
    fetchData();
  };

  const saveEdit = async () => {
    const amount = Math.round(Number(edit.amount));
    if (!(amount > 0)) return showToast('Enter the monthly incentive amount', 'error');
    const { error } = await updateMonthlyIncentive(edit.id, { amount, remark: edit.remark.trim() });
    if (error) return showToast('Could not save: ' + error.message, 'error');
    showToast('Saved — months not processed yet use the new amount', 'success');
    setEdit(null);
    fetchData();
  };

  // Removing keeps the months already paid: the incentive stops after the
  // picked last month. Picking a month before it started deletes it.
  const confirmRemove = async (r) => {
    const startYm = toYm(r.from_year, r.from_month);
    const neverPaid = !removing.last || removing.last < startYm;
    const e = byId[r.profile_id];
    const who = e ? fullName(e) : 'this employee';
    if (!confirm(neverPaid
      ? `Delete the incentive of ${who}? It is not paid in any month.`
      : `Stop the incentive of ${who} after ${ymText(fromYm(removing.last).year, fromYm(removing.last).month)}?`)) return;
    const { error } = neverPaid
      ? await deleteMonthlyIncentive(r.id)
      : await updateMonthlyIncentive(r.id, { to_year: fromYm(removing.last).year, to_month: fromYm(removing.last).month });
    if (error) return showToast('Could not remove: ' + error.message, 'error');
    showToast(neverPaid ? 'Deleted' : 'Removed — not paid after that month', 'success');
    setRemoving(null);
    fetchData();
  };

  const exportExcel = () => {
    const ws = XLSX.utils.json_to_sheet(shown.map((r) => {
      const e = byId[r.profile_id] || {};
      return {
        'EMP CODE': e.employee_id || '',
        'EMPLOYEE NAME': fullName(e),
        DEPARTMENT: e.department || '',
        'MONTHLY INCENTIVE': Number(r.amount),
        REMARK: r.remark || '',
        FROM: ymText(r.from_year, r.from_month),
        UNTIL: r.to_year ? ymText(r.to_year, r.to_month) : 'Until removed',
      };
    }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Incentive');
    XLSX.writeFile(wb, `incentive_${THIS_YM}.xlsx`);
  };

  if (!raniwala) {
    return (
      <>
        <Header title="Incentive" />
        <div className="page-content"><div className="card"><div className="card-body" style={muted}>This page is for Raniwala only.</div></div></div>
      </>
    );
  }

  return (
    <>
      <Header title="Incentive" breadcrumb="A monthly amount per employee, paid as an arrear on the month's paid days until you remove it" />
      <div className="page-content">
        <div className="stats-row" style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}>
          <StatCard icon="fa-users" iconColor="blue" value={paidThisMonth.length} label={`Employees with an incentive in ${ymText(cur.year, cur.month)}`} />
          <StatCard icon="fa-gift" iconColor="green" value={fmt(monthlyTotal)} label={`Full-month incentive in ${ymText(cur.year, cur.month)} (before paid days)`} />
        </div>

        <div className="card" style={{ marginBottom: 16 }}>
          <div style={{ padding: '12px 20px', fontSize: 13 }}>
            Every month from the start month, Run Payroll adds the incentive to the employee&apos;s
            ARREAR / INCENTIVE (+) column of the salary sheet and as &quot;Incentive&quot; under the payslip&apos;s earnings,
            worked out on the paid days: <strong>monthly amount × paid days ÷ days in the month</strong> (a full month paid = the full amount).
            The arrear remark reads &quot;Incentive: &lt;your remark&gt;&quot;. It keeps going every month until you remove it.
            A month whose payroll is already processed keeps what its payslip has — revert and process it again to pick up a change.
          </div>
        </div>

        <div className="card" style={{ marginBottom: 16 }}>
          <div style={{ padding: '16px 20px', display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'flex-end' }}>
            <div className="form-group" style={{ margin: 0, flex: '2 1 260px' }}>
              <label className="form-label">Employee</label>
              <input className="form-input" placeholder="Search code or name" value={search}
                onChange={(e) => setSearch(e.target.value)} style={{ marginBottom: 6 }} />
              <select className="form-select" value={form.profile_id} onChange={(e) => setForm({ ...form, profile_id: e.target.value })}>
                <option value="">Select employee ({options.length})</option>
                {options.map((e) => <option key={e.id} value={e.id}>{label(e)}{e.inactive ? ' (left)' : ''}</option>)}
              </select>
            </div>
            <div className="form-group" style={{ margin: 0, flex: '1 1 130px' }}>
              <label className="form-label">Monthly amount (₹)</label>
              <input className="form-input" type="number" min="0" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
            </div>
            <div className="form-group" style={{ margin: 0, flex: '2 1 200px' }}>
              <label className="form-label">Remark</label>
              <input className="form-input" placeholder="e.g. PF Cash settlement" value={form.remark}
                onChange={(e) => setForm({ ...form, remark: e.target.value })} onKeyDown={(e) => e.key === 'Enter' && add()} />
            </div>
            <div className="form-group" style={{ margin: 0 }}>
              <label className="form-label">From month</label>
              <input className="form-input" type="month" value={form.from} onChange={(e) => setForm({ ...form, from: e.target.value })} />
            </div>
            <button className="btn btn-primary" onClick={add} disabled={saving}><i className="fas fa-plus" /> Add incentive</button>
          </div>
        </div>

        <div className="filter-bar">
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            <input type="checkbox" checked={showEnded} onChange={(e) => setShowEnded(e.target.checked)} />
            Show removed ones too ({ended.length})
          </label>
          <div style={{ marginLeft: 'auto' }}>
            <button className="btn btn-outline" onClick={exportExcel} disabled={!shown.length}><i className="fas fa-file-excel" /> Export</button>
          </div>
        </div>

        {loading ? (
          <div style={{ padding: 40, textAlign: 'center', ...muted }}><div className="spinner" style={{ margin: '0 auto 16px' }} />Loading…</div>
        ) : (
          <div className="card">
            <div className="table-wrap">
              <table>
                <thead>
                  <tr><th>Employee</th><th>Monthly amount</th><th>Remark</th><th>From</th><th>Until</th><th /></tr>
                </thead>
                <tbody>
                  {shown.length === 0 ? (
                    <tr><td colSpan={6} style={{ textAlign: 'center', padding: 40, ...muted }}>No incentive running</td></tr>
                  ) : shown.map((r) => {
                    const e = byId[r.profile_id];
                    const editing = edit?.id === r.id;
                    const isRemoving = removing?.id === r.id;
                    const running = ongoing(r);
                    return (
                      <tr key={r.id} style={running ? undefined : { opacity: 0.6 }}>
                        <td>
                          <div className="emp-name">{e ? fullName(e) : 'Employee not on payroll'}</div>
                          <div style={small}>{[e?.employee_id, e?.department].filter(Boolean).join(' · ')}</div>
                        </td>
                        <td style={{ fontWeight: 700 }}>
                          {editing
                            ? <input className="form-input" type="number" min="0" style={{ width: 110 }} value={edit.amount} onChange={(ev) => setEdit({ ...edit, amount: ev.target.value })} />
                            : fmt(r.amount)}
                        </td>
                        <td style={{ whiteSpace: 'normal', maxWidth: 260 }}>
                          {editing
                            ? <input className="form-input" value={edit.remark} onChange={(ev) => setEdit({ ...edit, remark: ev.target.value })} onKeyDown={(ev) => ev.key === 'Enter' && saveEdit()} />
                            : r.remark || <span style={small}>—</span>}
                        </td>
                        <td>{ymText(r.from_year, r.from_month)}</td>
                        <td>
                          {isRemoving ? (
                            <div>
                              <div style={small}>Last month to pay</div>
                              <input className="form-input" type="month" style={{ width: 150 }} value={removing.last}
                                onChange={(ev) => setRemoving({ ...removing, last: ev.target.value })} />
                            </div>
                          ) : r.to_year
                            ? <span className={`badge ${running ? 'badge-warning' : 'badge-secondary'}`}>{running ? 'Till ' : 'Ended '}{ymText(r.to_year, r.to_month)}</span>
                            : <span className="badge badge-success">Until removed</span>}
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          {editing ? (
                            <>
                              <button className="btn btn-primary btn-sm" onClick={saveEdit}>Save</button>{' '}
                              <button className="btn btn-outline btn-sm" onClick={() => setEdit(null)}>Cancel</button>
                            </>
                          ) : isRemoving ? (
                            <>
                              <button className="btn btn-danger btn-sm" onClick={() => confirmRemove(r)}>Remove</button>{' '}
                              <button className="btn btn-outline btn-sm" onClick={() => setRemoving(null)}>Cancel</button>
                            </>
                          ) : running && (
                            <>
                              <button className="btn btn-outline btn-icon btn-sm" title="Edit amount / remark"
                                onClick={() => { setRemoving(null); setEdit({ id: r.id, amount: String(r.amount), remark: r.remark || '' }); }}>
                                <i className="fas fa-pen" />
                              </button>{' '}
                              <button className="btn btn-outline btn-icon btn-sm" style={{ color: 'var(--danger)' }} title="Remove (stop paying)"
                                onClick={() => { setEdit(null); setRemoving({ id: r.id, last: prevYm(THIS_YM) }); }}>
                                <i className="fas fa-trash" />
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                {active.length > 0 && !showEnded && (
                  <tfoot>
                    <tr style={{ fontWeight: 700 }}><td>Total (full month)</td><td>{fmt(active.reduce((t, r) => t + Number(r.amount || 0), 0))}</td><td colSpan={4} /></tr>
                  </tfoot>
                )}
              </table>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
