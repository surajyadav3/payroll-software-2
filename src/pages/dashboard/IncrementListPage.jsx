import { useCallback, useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import Header from '@/components/Header';
import Modal from '@/components/Modal';
import SalaryMonthwise from '@/components/payroll/SalaryMonthwise';
import { showToast } from '@/components/Toast';
import { useAuth } from '@/context/AuthContext';
import { useOutletView } from '@/context/OutletViewContext';
import { fetchIncrementData } from '@/services/employeeSalaryService';
import { salarySteps, paidGross } from '@/lib/salaryIncrements';
import { buildIncrementReport } from '@/lib/incrementReport';
import { fmtYmd } from '@/lib/raniwalaPayroll';
import { fmt, fullName, scopedToOutlet } from '@/lib/helpers';

const MONTH = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const small = { fontSize: 11, color: 'var(--text-muted)' };
const right = { textAlign: 'right' };
const money = (v) => (Number(v) ? fmt(v) : '—');
const signed = (v) => `${v > 0 ? '+' : '−'}${fmt(Math.abs(v))}`;
/** 'YYYY-MM' → 'Oct 2026'. */
const ymLabel = (key) => `${MONTH[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
const enteredOn = (ts) => (ts ? new Date(ts).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—');

/** old → new, with the old figure muted. */
function FromTo({ from, to }) {
  if (!(Number(from) > 0) && !(Number(to) > 0)) return '—';
  if (Number(from) === Number(to) || !(Number(from) > 0)) return money(to);
  return (
    <span style={{ whiteSpace: 'nowrap' }}>
      <span style={{ color: 'var(--text-muted)' }}>{money(from)}</span>
      <i className="fas fa-arrow-right" style={{ margin: '0 6px', fontSize: 10, color: 'var(--text-muted)' }} />
      <strong>{money(to)}</strong>
    </span>
  );
}

/**
 * Salary-private tenant (Raniwala): every employee whose salary went up —
 * from when, from how much to how much — read from the salary history that
 * payroll itself runs on, so the list always agrees with Run Payroll. A row
 * opens that employee's salary month by month. Payroll HR only (the DB shows
 * the history to nobody else).
 */
export default function IncrementListPage() {
  const { tenant } = useAuth();
  const { outlets, outletProfileIds, ready: outletsReady } = useOutletView();
  const [steps, setSteps] = useState([]);
  const [revisionsBy, setRevisionsBy] = useState({});
  const [loading, setLoading] = useState(true);
  const [kind, setKind] = useState('increment'); // 'increment' | 'all'
  const [monthKey, setMonthKey] = useState(''); // '' = every month
  const [outletIds, setOutletIds] = useState(() => new Set()); // empty = all outlets
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState(null); // employee whose month-wise salary is shown
  // 'list' = increments till date; 'anniversary' = who completes a year in
  // `annMonth` (increment due) and whether it is entered yet.
  const [view, setView] = useState('list');
  const [annMonth, setAnnMonth] = useState(() => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).slice(0, 7));
  const [people, setPeople] = useState([]);
  const [revisions, setRevisions] = useState([]);

  const load = useCallback(async () => {
    if (!tenant || outletsReady === false || !tenant.salary_private) { setLoading(false); return; }
    setLoading(true);
    const { data, error } = await fetchIncrementData(tenant.id);
    if (error) showToast('Could not load the salary history: ' + error.message, 'error');
    const people = scopedToOutlet(data.people, outletProfileIds, 'id');
    const nameOf = Object.fromEntries(data.people.map((p) => [p.id, fullName(p)]));
    const outletName = Object.fromEntries((outlets || []).map((o) => [o.id, o.name]));
    const by = {};
    data.revisions.forEach((r) => { (by[r.profile_id] ||= []).push(r); });
    const built = people.flatMap((emp) => salarySteps(by[emp.id]).map((s, i) => ({
      ...s,
      key: `${emp.id}-${i}`,
      emp,
      outletName: outletName[emp.outlet_id] || '—',
      enteredBy: s.changed_by ? nameOf[s.changed_by] || '' : '',
    })));
    setRevisionsBy(by);
    // The HR logins (admin, no EMP code) are not paid.
    setPeople(people.filter((p) => !(p.role === 'admin' && !String(p.employee_id || '').trim())));
    setRevisions(data.revisions);
    setSteps(built);
    setLoading(false);
  }, [tenant, outlets, outletProfileIds, outletsReady]);

  useEffect(() => { load(); }, [load]);

  const toggleOutlet = (id) => setOutletIds((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  // Months that have a change of the picked kind, newest first.
  const monthOptions = useMemo(() => [...new Set(
    steps.filter((s) => kind === 'all' || s.kind === 'increment').map((s) => s.effective.slice(0, 7)),
  )].sort().reverse(), [steps, kind]);

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    return steps
      .filter((s) => kind === 'all' || s.kind === 'increment')
      .filter((s) => !monthKey || s.effective.startsWith(monthKey))
      .filter((s) => outletIds.size === 0 || outletIds.has(s.emp.outlet_id))
      .filter((s) => !q || fullName(s.emp).toLowerCase().includes(q) || String(s.emp.employee_id || '').toLowerCase().includes(q))
      .sort((a, b) => b.effective.localeCompare(a.effective) || fullName(a.emp).localeCompare(fullName(b.emp)));
  }, [steps, kind, monthKey, outletIds, search]);

  const increments = shown.filter((s) => s.kind === 'increment');
  const employeeCount = new Set(increments.map((s) => s.emp.id)).size;
  const totalRaise = increments.reduce((sum, s) => sum + s.amount, 0);

  const exportExcel = () => {
    const data = shown.map((s) => ({
      'EMP Code': s.emp.employee_id || '',
      Name: fullName(s.emp),
      Outlet: s.outletName,
      Department: s.emp.department || '',
      Designation: s.emp.designation || '',
      Status: s.emp.status || '',
      Type: s.kind === 'increment' ? 'Increment' : 'Reduced',
      'Effective From': fmtYmd(s.effective),
      'Salary Month': ymLabel(s.effective.slice(0, 7)),
      'Old Gross': s.from.gross || '',
      'New Gross': s.to.gross || '',
      'Old Actual Gross': s.from.actual_gross || '',
      'New Actual Gross': s.to.actual_gross || '',
      'Change in Pay': s.amount,
      'Change %': s.percent == null ? '' : Number(s.percent.toFixed(2)),
      'Old CTC': s.from.ctc || '',
      'New CTC': s.to.ctc || '',
      'Change in CTC': s.ctcAmount ?? '',
      Source: s.source,
      Note: s.note,
      'Entered On': enteredOn(s.changed_at),
      'Entered By': s.enteredBy,
    }));
    const ws = XLSX.utils.json_to_sheet(data);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, kind === 'all' ? 'Salary Changes' : 'Increments');
    XLSX.writeFile(wb, `Increment_List_${monthKey || 'All_Months'}.xlsx`);
  };

  const openSteps = open ? salarySteps(revisionsBy[open.id]).reverse() : [];

  // Work anniversaries of the picked month, same outlet ticks + search.
  const anniversaries = useMemo(() => {
    const q = search.trim().toLowerCase();
    return buildIncrementReport({ people, revisions, monthKey: annMonth }).anniversaries
      .filter((a) => outletIds.size === 0 || outletIds.has(a.emp.outlet_id))
      .filter((a) => !q || fullName(a.emp).toLowerCase().includes(q) || String(a.emp.employee_id || '').toLowerCase().includes(q));
  }, [people, revisions, annMonth, outletIds, search]);
  const annDue = anniversaries.filter((a) => !a.done).length;
  const outletNameOf = (id) => (outlets || []).find((o) => o.id === id)?.name || '—';
  const ddmmyyyy = (d) => (d ? fmtYmd(d.slice(0, 10)) : '—');

  const exportAnniversaries = () => {
    const data = anniversaries.map((a) => ({
      'EMP Code': a.emp.employee_id || '',
      Name: fullName(a.emp),
      Outlet: outletNameOf(a.emp.outlet_id),
      Department: a.emp.department || '',
      Designation: a.emp.designation || '',
      'Join Date': ddmmyyyy(a.emp.join_date),
      'Work Anniversary': ddmmyyyy(a.date),
      'Years Completed': a.years,
      [`Gross ${ymLabel(annMonth)}`]: Number(a.salary?.gross) || '',
      CTC: Number(a.salary?.ctc) || '',
      'Last Increment Date': a.last ? ddmmyyyy(a.last.effective) : 'None on record',
      'Last Increment Amount': a.last ? a.last.amount : '',
      'Months Since Last Increment / Joining': a.monthsSince,
      'Increment This Month': a.done ? `Entered ${a.done.amount} from ${ddmmyyyy(a.done.effective)}` : 'Due',
    }));
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(data), `Anniversary ${ymLabel(annMonth)}`);
    XLSX.writeFile(wb, `Work_Anniversaries_${annMonth}.xlsx`);
  };

  if (tenant && !tenant.salary_private) {
    return (
      <div className="page-container">
        <Header title="Increment List" breadcrumb="Dashboard / Payroll / Increment List" />
        <div className="card" style={{ marginTop: 20, padding: 32, color: 'var(--text-muted)' }}>This page is not set up for your company.</div>
      </div>
    );
  }

  return (
    <div className="page-container">
      <Header
        title="Increment List"
        breadcrumb="Dashboard / Payroll / Increment List"
        actions={(
          <button
            className="btn btn-outline"
            onClick={view === 'list' ? exportExcel : exportAnniversaries}
            disabled={loading || (view === 'list' ? shown.length === 0 : anniversaries.length === 0)}
          >
            <i className="fas fa-file-excel" style={{ marginRight: 6 }} />
            Export to Excel
          </button>
        )}
      />

      <div className="card" style={{ marginTop: 20 }}>
        <div className="card-header" style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', gap: 6 }} role="tablist">
            {[['list', 'fa-list', 'Increment History'], ['anniversary', 'fa-cake-candles', 'Work Anniversaries (increment due)']].map(([id, icon, label]) => (
              <button
                key={id} type="button" role="tab" aria-selected={view === id}
                className={`btn btn-sm ${view === id ? 'btn-primary' : 'btn-outline'}`}
                onClick={() => setView(id)}
              >
                <i className={`fas ${icon}`} style={{ marginRight: 6 }} />{label}
              </button>
            ))}
          </div>
          {view === 'list' ? (<>
            <select className="form-select" style={{ maxWidth: 210 }} value={kind} onChange={(e) => { setKind(e.target.value); setMonthKey(''); }} aria-label="Show">
              <option value="increment">Increments only</option>
              <option value="all">All salary changes</option>
            </select>
            <select className="form-select" style={{ maxWidth: 190 }} value={monthKey} onChange={(e) => setMonthKey(e.target.value)} aria-label="Increment month">
              <option value="">All months</option>
              {monthOptions.map((m) => <option key={m} value={m}>{ymLabel(m)}</option>)}
            </select>
          </>) : (
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13 }}>
              Anniversaries in
              <input
                type="month" className="form-input" style={{ maxWidth: 170 }} value={annMonth}
                onChange={(e) => e.target.value && setAnnMonth(e.target.value)}
              />
            </label>
          )}
          <input
            className="form-input" style={{ maxWidth: 220 }} placeholder="Search name or EMP code"
            value={search} onChange={(e) => setSearch(e.target.value)}
          />
        </div>

        {(outlets || []).length > 0 && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', padding: '12px 20px', borderBottom: '1px solid var(--border)' }}>
            <button type="button" className={`btn btn-sm ${outletIds.size === 0 ? 'btn-primary' : 'btn-outline'}`} onClick={() => setOutletIds(new Set())}>
              All Outlets
            </button>
            {outlets.map((o) => (
              <button
                key={o.id} type="button" aria-pressed={outletIds.has(o.id)}
                className={`btn btn-sm ${outletIds.has(o.id) ? 'btn-primary' : 'btn-outline'}`}
                onClick={() => toggleOutlet(o.id)}
              >
                {o.name}
              </button>
            ))}
          </div>
        )}

        <div style={{ display: 'flex', gap: 28, padding: '14px 20px', borderBottom: '1px solid var(--border)', flexWrap: 'wrap', alignItems: 'center' }}>
          {(view === 'list' ? [
            ['Employees with an increment', employeeCount, 'var(--primary)'],
            ['Increments', increments.length, 'var(--success)'],
            ['Added to monthly pay', fmt(totalRaise), 'var(--purple)'],
          ] : [
            [`Work anniversaries in ${ymLabel(annMonth)}`, anniversaries.length, 'var(--primary)'],
            ['Increment due', annDue, 'var(--warning)'],
            ['Increment entered', anniversaries.length - annDue, 'var(--success)'],
          ]).map(([label, val, color]) => (
            <div key={label} style={{ textAlign: 'center', minWidth: 52 }}>
              <div style={{ fontSize: 22, fontWeight: 700, color }}>{val}</div>
              <div style={small}>{label}</div>
            </div>
          ))}
          <div style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-muted)', maxWidth: 520, textAlign: 'right' }}>
            {view === 'list' ? (<>
              The salary applies from the <strong>Increment Date</strong> (effective date) — that month's payroll is paid on the new figure,
              whichever day it was entered. Click a row for the salary month by month.
            </>) : (<>
              Employees who joined in {MONTH[Number(annMonth.slice(5, 7)) - 1]} of an earlier year complete another year this month — their
              increment is due. <strong>Entered</strong> = an increment effective in {ymLabel(annMonth)} is already saved. The full sheet is in
              Master Report › Increment History.
            </>)}
          </div>
        </div>

        {view === 'anniversary' ? (
          loading ? (
            <div style={{ textAlign: 'center', padding: 60 }}><div className="spinner" /></div>
          ) : anniversaries.length === 0 ? (
            <div style={{ textAlign: 'center', padding: 48, color: 'var(--text-muted)' }}>No work anniversary in {ymLabel(annMonth)}.</div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>EMP Code</th>
                    <th>Employee</th>
                    <th>Outlet</th>
                    <th>Join Date</th>
                    <th>Anniversary</th>
                    <th style={right}>Gross ({ymLabel(annMonth)})</th>
                    <th>Last Increment</th>
                    <th style={right} title="Months from the last increment (or from joining, when none) to the end of this month">Months Since</th>
                    <th>Increment This Month</th>
                  </tr>
                </thead>
                <tbody>
                  {anniversaries.map((a) => (
                    <tr key={a.emp.id} onClick={() => setOpen(a.emp)} style={{ cursor: 'pointer' }} title="Show the salary month by month">
                      <td style={{ fontFamily: 'monospace', fontSize: 13 }}>{a.emp.employee_id || '—'}</td>
                      <td>
                        <strong>{fullName(a.emp)}</strong>
                        <div style={small}>{[a.emp.designation, a.emp.department].filter(Boolean).join(' · ')}</div>
                      </td>
                      <td>{outletNameOf(a.emp.outlet_id)}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{ddmmyyyy(a.emp.join_date)}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <strong>{ddmmyyyy(a.date)}</strong>
                        <div style={small}>{a.years} year{a.years === 1 ? '' : 's'} completed</div>
                      </td>
                      <td style={right}>
                        {money(a.salary?.gross)}
                        {a.salary?.ctc ? <div style={small}>CTC {fmt(a.salary.ctc)}</div> : null}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        {a.last ? (<>
                          {ddmmyyyy(a.last.effective)}
                          <div style={{ ...small, color: 'var(--success)' }}>
                            {a.last.amount ? `${signed(a.last.amount)}${a.last.percent != null ? ` (${a.last.percent.toFixed(1)}%)` : ''}` : `CTC ${signed(a.last.ctcAmount || 0)}`}
                          </div>
                        </>) : <span style={small}>None on record</span>}
                      </td>
                      <td style={right}>{a.monthsSince}</td>
                      <td>
                        {a.done ? (
                          <span className="badge badge-success" title={`${fmtYmd(a.done.effective)}: ${fmt(paidGross(a.done.from))} → ${fmt(paidGross(a.done.to))}`}>
                            Entered {a.done.amount ? signed(a.done.amount) : ''} · {fmtYmd(a.done.effective)}
                          </span>
                        ) : <span className="badge badge-warning">Due</span>}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : loading ? (
          <div style={{ textAlign: 'center', padding: 60 }}><div className="spinner" /></div>
        ) : shown.length === 0 ? (
          <div style={{ textAlign: 'center', padding: 48, color: 'var(--text-muted)' }}>
            No {kind === 'all' ? 'salary change' : 'increment'}{monthKey ? ` effective in ${ymLabel(monthKey)}` : ' on record'}.
          </div>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>EMP Code</th>
                  <th>Employee</th>
                  <th>Outlet</th>
                  <th title="The date the new salary applies from (effective date). That whole month is paid on the new salary.">Increment Date</th>
                  <th style={right} title="Monthly gross: before → after">Gross</th>
                  <th style={right} title="Change in the monthly pay (on the actual gross for staff paid on an actual gross)">Increment Amount</th>
                  <th style={right} title="Monthly CTC: before → after">CTC</th>
                  <th>Recorded</th>
                  <th style={{ width: 1 }} />
                </tr>
              </thead>
              <tbody>
                {shown.map((s) => {
                  const up = s.kind === 'increment';
                  const color = up ? 'var(--success)' : 'var(--danger)';
                  const onActual = s.to.actual_gross > 0 || s.from.actual_gross > 0;
                  return (
                    <tr key={s.key} onClick={() => setOpen(s.emp)} style={{ cursor: 'pointer' }} title="Show the salary month by month">
                      <td style={{ fontFamily: 'monospace', fontSize: 13 }}>{s.emp.employee_id || '—'}</td>
                      <td>
                        <strong>{fullName(s.emp)}</strong>
                        <div style={small}>
                          {[s.emp.designation, s.emp.department].filter(Boolean).join(' · ')}
                          {s.emp.status && s.emp.status !== 'Active' ? ` · ${s.emp.status}` : ''}
                        </div>
                      </td>
                      <td>{s.outletName}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <strong>{fmtYmd(s.effective)}</strong>
                        <div style={small}>{ymLabel(s.effective.slice(0, 7))} salary onwards</div>
                        {!s.dated && <div style={small} title="Changed on the employee form, which has no effective date: it counts from the date of the salary it replaced.">no date given</div>}
                      </td>
                      <td style={right}>
                        <FromTo from={s.from.gross} to={s.to.gross} />
                        {onActual && (
                          <div style={small}>actual gross: <FromTo from={s.from.actual_gross} to={s.to.actual_gross} /></div>
                        )}
                      </td>
                      <td style={{ ...right, whiteSpace: 'nowrap' }}>
                        {s.amount !== 0 ? (
                          <>
                            <strong style={{ color }}>{signed(s.amount)}</strong>
                            {s.percent != null && <div style={{ ...small, color }}>{Math.abs(s.percent).toFixed(1)}%</div>}
                          </>
                        ) : <span style={small}>CTC only</span>}
                      </td>
                      <td style={right}>
                        <FromTo from={s.from.ctc} to={s.to.ctc} />
                        {s.ctcAmount ? <div style={{ ...small, color: s.ctcAmount > 0 ? 'var(--success)' : 'var(--danger)' }}>{signed(s.ctcAmount)}</div> : null}
                      </td>
                      <td>
                        {enteredOn(s.changed_at)}
                        <div style={small}>{[s.source, s.enteredBy && `by ${s.enteredBy}`].filter(Boolean).join(' · ')}</div>
                        {s.note && <div style={{ ...small, fontStyle: 'italic', maxWidth: 220, whiteSpace: 'normal' }}>{s.note}</div>}
                      </td>
                      <td>
                        <button className="btn btn-outline btn-sm" style={{ whiteSpace: 'nowrap' }} onClick={(e) => { e.stopPropagation(); setOpen(s.emp); }}>
                          <i className="fas fa-calendar-alt" style={{ marginRight: 6 }} />Month-wise
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <Modal
        show={!!open} onClose={() => setOpen(null)} width="860px"
        title={open ? `Salary month by month — ${fullName(open)}${open.employee_id ? ` (${open.employee_id})` : ''}` : ''}
        footer={<button className="btn btn-outline" onClick={() => setOpen(null)}>Close</button>}
      >
        {open && (
          <>
            {openSteps.length > 0 && (
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', marginBottom: 14 }}>
                {openSteps.map((s, i) => {
                  const up = s.kind === 'increment';
                  return (
                    <div key={i} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px', fontSize: 13 }}>
                      <div style={small}>{up ? 'Increment' : 'Reduced'} · from {fmtYmd(s.effective)}</div>
                      <FromTo from={paidGross(s.from)} to={paidGross(s.to)} />
                      {s.amount !== 0 && (
                        <span style={{ marginLeft: 8, fontWeight: 700, color: up ? 'var(--success)' : 'var(--danger)' }}>{signed(s.amount)}</span>
                      )}
                      {s.amount === 0 && s.ctcAmount ? <span style={{ ...small, marginLeft: 8 }}>CTC {signed(s.ctcAmount)}</span> : null}
                    </div>
                  );
                })}
              </div>
            )}
            <SalaryMonthwise revisions={revisionsBy[open.id]} maxHeight="56vh" />
          </>
        )}
      </Modal>
    </div>
  );
}
