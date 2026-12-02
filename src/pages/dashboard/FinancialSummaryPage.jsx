import React, { useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import Header from '@/components/Header';
import StatCard from '@/components/StatCard';
import { showToast } from '@/components/Toast';
import { useAuth } from '@/context/AuthContext';
import { fetchPayrollMonths, fetchMonthDetail } from '@/services/financialSummaryService';
import { fmt, fullName, monthLabel, matchesSearch } from '@/lib/helpers';

/*
 * Financial Summary — what payroll paid, for Management (read-only review)
 * and HR. Month by month, then one month split by sector (division),
 * department and outlet, the pay components, and every employee's slip.
 * Net pay = gross earnings − deductions − advance recovery (as on the slip).
 * Employer cost = gross + employer PF + employer ESIC. Factory OT released
 * by HR is paid outside the payslip and shown on its own.
 */

const num = (v) => Number(v) || 0;
const UNASSIGNED = 'Not set';
const clean = (v) => String(v || '').trim().toUpperCase() || UNASSIGNED;
// "Retention (10%)" and "Retention (5%)" are one line in the summary.
const componentName = (name) => String(name || 'Other').replace(/\s*\(\d+(\.\d+)?%\)\s*$/, '').trim() || 'Other';
const pct = (part, whole) => (whole > 0 ? (part / whole) * 100 : 0);
const fmtPct = (v) => `${v.toFixed(v >= 10 ? 0 : 1)}%`;

const GROUPS = [
  { key: 'sector', label: 'By Sector', title: 'Sector (division)', icon: 'fa-industry' },
  { key: 'department', label: 'By Department', title: 'Department', icon: 'fa-sitemap' },
  { key: 'outlet', label: 'By Outlet', title: 'Outlet / location', icon: 'fa-store' },
];

/** A single-hue share bar (one series, so no legend); the exact figure is in the title. */
function ShareBar({ value, max, title }) {
  const w = max > 0 ? Math.max(2, (value / max) * 100) : 0;
  return (
    <div title={title} style={{ background: 'var(--border-light)', borderRadius: 4, height: 8, width: '100%', minWidth: 80, overflow: 'hidden' }}>
      <div style={{ width: `${w}%`, height: '100%', background: 'var(--primary)', borderRadius: 4 }} />
    </div>
  );
}

function Money({ value, strong, muted }) {
  return (
    <span style={{ fontWeight: strong ? 700 : 500, color: muted ? 'var(--text-muted)' : 'var(--text)', whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
      {fmt(value)}
    </span>
  );
}

function summarize(rows) {
  const t = { headcount: rows.length, gross: 0, deductions: 0, advance: 0, net: 0, employerPf: 0, employerEsic: 0, ot: 0 };
  rows.forEach((r) => {
    t.gross += r.gross; t.deductions += r.deductions; t.advance += r.advance; t.net += r.net;
    t.employerPf += r.employerPf; t.employerEsic += r.employerEsic; t.ot += r.ot;
  });
  t.employerCost = t.gross + t.employerPf + t.employerEsic;
  return t;
}

function groupRows(rows, keyOf) {
  const groups = new Map();
  rows.forEach((r) => {
    const k = keyOf(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  });
  return [...groups.entries()]
    .map(([name, list]) => ({ name, ...summarize(list) }))
    .sort((a, b) => b.net - a.net);
}

export default function FinancialSummaryPage() {
  const { tenant } = useAuth();
  const [months, setMonths] = useState(null);
  const [selectedKey, setSelectedKey] = useState('');
  const [detail, setDetail] = useState(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [groupBy, setGroupBy] = useState('sector');
  const [filter, setFilter] = useState(null); // { group, name } from clicking a group row
  const [search, setSearch] = useState('');

  useEffect(() => {
    if (!tenant?.id) return;
    let live = true;
    fetchPayrollMonths(tenant.id).then(({ data, error }) => {
      if (!live) return;
      if (error) showToast('Could not load payroll months: ' + error.message, 'error');
      setMonths(data);
      if (data.length) setSelectedKey((k) => k || data[0].key);
    });
    return () => { live = false; };
  }, [tenant?.id]);

  const selected = months?.find((m) => m.key === selectedKey) || null;

  useEffect(() => {
    if (!tenant?.id || !selected) return;
    let live = true;
    setLoadingDetail(true);
    setFilter(null);
    fetchMonthDetail(tenant.id, selected.runIds, selected.year, selected.month).then((res) => {
      if (!live) return;
      if (res.error) showToast('Some payroll data failed to load: ' + res.error.message, 'error');
      setDetail(res);
      setLoadingDetail(false);
    });
    return () => { live = false; };
    // runIds belong to the month key.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tenant?.id, selectedKey]);

  // One row per payslip, with who it is and where they sit.
  const rows = useMemo(() => {
    if (!detail) return [];
    const dir = new Map(detail.directory.map((p) => [p.id, p]));
    const outletName = new Map(detail.outlets.map((o) => [o.id, o.name]));
    const otBy = new Map();
    detail.ot.forEach((o) => otBy.set(o.profile_id, num(otBy.get(o.profile_id)) + num(o.pay)));
    return detail.slips.map((s) => {
      const p = dir.get(s.profile_id) || {};
      const r = s.breakdown?.raniwala || {};
      const deductions = (s.breakdown?.deductions || []).map((d) => ({ name: componentName(d.name), amount: num(d.amount) }));
      const earnings = (s.breakdown?.earnings || []).map((e) => ({ name: componentName(e.name), amount: num(e.amount) }));
      const pfEmployee = num(r.pfEmployee);
      const esicEmployee = num(r.esicEmployee);
      const tds = num(r.tds);
      const deductionsTotal = num(s.total_deductions);
      return {
        id: s.id,
        profileId: s.profile_id,
        empCode: r.empCode || p.employee_id || '',
        name: s.emp_name || fullName(p),
        sector: clean(p.division),
        department: clean(s.department || p.department),
        designation: s.designation || p.designation || '',
        outlet: outletName.get(p.outlet_id) || (p.outlet_location ? String(p.outlet_location).trim() : '') || UNASSIGNED,
        paidDays: r.paidDays ?? s.work_days,
        monthDays: r.monthDays ?? s.total_work_days,
        gross: num(s.gross_earnings),
        deductions: deductionsTotal,
        advance: num(s.advance_deduction),
        net: num(s.net_pay),
        pfEmployee,
        esicEmployee,
        tds,
        otherDeductions: Math.max(0, deductionsTotal - pfEmployee - esicEmployee - tds),
        employerPf: num(r.pfEmployer),
        employerEsic: num(r.esicEmployer),
        ot: otBy.get(s.profile_id) || 0,
        earningsList: earnings,
        deductionsList: deductions,
      };
    });
  }, [detail]);

  const totals = useMemo(() => summarize(rows), [rows]);

  // Pay components for the month, company-wide.
  const components = useMemo(() => {
    const earn = new Map();
    const ded = new Map();
    rows.forEach((r) => {
      r.earningsList.forEach((e) => earn.set(e.name, num(earn.get(e.name)) + e.amount));
      r.deductionsList.forEach((d) => ded.set(d.name, num(ded.get(d.name)) + d.amount));
    });
    const sorted = (m) => [...m.entries()].map(([name, amount]) => ({ name, amount })).filter((x) => x.amount !== 0).sort((a, b) => b.amount - a.amount);
    return { earnings: sorted(earn), deductions: sorted(ded) };
  }, [rows]);

  const groups = useMemo(() => ({
    sector: groupRows(rows, (r) => r.sector),
    department: groupRows(rows, (r) => r.department),
    outlet: groupRows(rows, (r) => r.outlet),
  }), [rows]);

  const employees = useMemo(() => rows
    .filter((r) => !filter || r[filter.group] === filter.name)
    .filter((r) => matchesSearch(search, r.name, r.empCode, r.department, r.designation, r.sector, r.outlet))
    .sort((a, b) => b.net - a.net), [rows, filter, search]);
  const employeeTotals = useMemo(() => summarize(employees), [employees]);

  const monthsAsc = useMemo(() => [...(months || [])].reverse(), [months]);
  const maxMonthNet = Math.max(0, ...monthsAsc.map((m) => m.net));
  const prevMonth = months && selected ? months[months.indexOf(selected) + 1] : null;
  const netChange = prevMonth ? selected.net - prevMonth.net : null;

  const label = selected ? monthLabel(selected.month - 1, selected.year) : '';

  const exportExcel = () => {
    if (!selected) return;
    const wb = XLSX.utils.book_new();
    const sheet = (name, data, widths) => {
      const ws = XLSX.utils.json_to_sheet(data);
      if (widths) ws['!cols'] = widths.map((wch) => ({ wch }));
      XLSX.utils.book_append_sheet(wb, ws, name);
    };
    const groupSheet = (list) => list.map((g) => ({
      Name: g.name, Employees: g.headcount, 'Gross Earnings': g.gross, Deductions: g.deductions, 'Advance Recovery': g.advance,
      'Net Pay': g.net, 'Employer PF': g.employerPf, 'Employer ESIC': g.employerEsic, 'Employer Cost': g.employerCost,
      'Factory OT Released': g.ot, 'Share of Net Pay %': Number(pct(g.net, totals.net).toFixed(2)), 'Average Net Pay': g.headcount ? Math.round(g.net / g.headcount) : 0,
    }));
    const groupWidths = [28, 10, 15, 13, 15, 14, 12, 13, 15, 16, 16, 15];
    sheet('Summary', [
      { Item: 'Month', Value: label },
      { Item: 'Employees paid', Value: totals.headcount },
      { Item: 'Gross earnings', Value: totals.gross },
      { Item: 'Deductions', Value: totals.deductions },
      { Item: 'Advance recovery', Value: totals.advance },
      { Item: 'Net pay', Value: totals.net },
      { Item: 'Employer PF', Value: totals.employerPf },
      { Item: 'Employer ESIC', Value: totals.employerEsic },
      { Item: 'Employer cost (gross + employer PF + ESIC)', Value: totals.employerCost },
      { Item: 'Factory OT released (outside payslip)', Value: totals.ot },
      { Item: 'Released to employees', Value: selected.released ? 'Yes' : 'No' },
      ...components.earnings.map((e) => ({ Item: `Earning: ${e.name}`, Value: e.amount })),
      ...components.deductions.map((d) => ({ Item: `Deduction: ${d.name}`, Value: d.amount })),
    ], [44, 16]);
    sheet('By Sector', groupSheet(groups.sector), groupWidths);
    sheet('By Department', groupSheet(groups.department), groupWidths);
    sheet('By Outlet', groupSheet(groups.outlet), groupWidths);
    sheet('Employees', [...rows].sort((a, b) => b.net - a.net).map((r) => ({
      'Emp Code': r.empCode, Employee: r.name, Sector: r.sector, Department: r.department, Designation: r.designation, Outlet: r.outlet,
      'Paid Days': r.paidDays ?? '', 'Gross Earnings': r.gross, 'PF (Employee)': r.pfEmployee, 'ESIC (Employee)': r.esicEmployee, TDS: r.tds,
      'Other Deductions': r.otherDeductions, 'Advance Recovery': r.advance, 'Net Pay': r.net,
      'Employer PF': r.employerPf, 'Employer ESIC': r.employerEsic, 'Factory OT Released': r.ot,
    })), [10, 26, 14, 22, 24, 22, 9, 14, 12, 13, 10, 14, 15, 13, 12, 13, 16]);
    sheet('Month by Month', monthsAsc.map((m) => ({
      Month: monthLabel(m.month - 1, m.year), Employees: m.headcount, 'Gross Earnings': m.gross, Deductions: m.deductions,
      'Advance Recovery': m.advance, 'Net Pay': m.net, 'Employer PF': m.employerPf, 'Employer ESIC': m.employerEsic,
      'Employer Cost': m.employerCost, Released: m.released ? 'Yes' : 'No',
    })), [18, 10, 15, 13, 15, 14, 12, 13, 15, 9]);
    XLSX.writeFile(wb, `financial_summary_${selected.year}_${String(selected.month).padStart(2, '0')}.xlsx`);
  };

  if (months === null) {
    return (
      <>
        <Header title="Financial Summary" breadcrumb="Loading payroll…" />
        <div className="page-content"><div style={{ padding: 40, textAlign: 'center' }}><div className="spinner" style={{ margin: '0 auto' }} /></div></div>
      </>
    );
  }

  if (!months.length) {
    return (
      <>
        <Header title="Financial Summary" breadcrumb="Salary paid, month by month" />
        <div className="page-content">
          <div className="card" style={{ padding: 48, textAlign: 'center', color: 'var(--text-muted)' }}>
            <i className="fas fa-wallet" style={{ fontSize: 28, display: 'block', marginBottom: 10, opacity: 0.5 }} />
            No payroll has been processed yet.
          </div>
        </div>
      </>
    );
  }

  const activeGroup = GROUPS.find((g) => g.key === groupBy);
  const groupList = groups[groupBy];
  const maxGroupNet = Math.max(0, ...groupList.map((g) => g.net));

  return (
    <>
      <Header title="Financial Summary" breadcrumb="Salary paid — month by month, by sector, department and outlet" />
      <div className="page-content">
        <div className="filter-bar">
          <select className="form-select" style={{ maxWidth: 220 }} value={selectedKey} onChange={(e) => setSelectedKey(e.target.value)}>
            {months.map((m) => <option key={m.key} value={m.key}>{monthLabel(m.month - 1, m.year)}</option>)}
          </select>
          {selected && (
            <span className={`badge ${selected.released ? 'badge-success' : 'badge-warning'}`} title={selected.released ? 'Employees can see these payslips' : 'HR has processed this month but not yet released the payslips to employees'}>
              <i className={`fas ${selected.released ? 'fa-circle-check' : 'fa-hourglass-half'}`} style={{ marginRight: 4 }} />
              {selected.released ? 'Released to employees' : 'Processed, not yet released'}
            </span>
          )}
          <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>
            <i className="fas fa-eye" style={{ marginRight: 6 }} />View only — figures from HR's processed payroll
          </span>
          <button className="btn btn-sm btn-outline" style={{ marginLeft: 'auto' }} onClick={exportExcel} disabled={loadingDetail || !rows.length}>
            <i className="fas fa-file-excel" style={{ marginRight: 6 }} />Export Excel
          </button>
        </div>

        {loadingDetail || !detail ? (
          <div style={{ padding: 40, textAlign: 'center' }}><div className="spinner" style={{ margin: '0 auto' }} /></div>
        ) : (
          <>
            <div className="stats-row">
              <StatCard icon="fa-indian-rupee-sign" iconColor="green" value={fmt(totals.net)} label={`Net pay — ${label}`} />
              <StatCard icon="fa-sack-dollar" iconColor="blue" value={fmt(totals.gross)} label="Gross earnings" />
              <StatCard icon="fa-scissors" iconColor="orange" value={fmt(totals.deductions + totals.advance)} label="Deductions + advance recovery" />
              <StatCard icon="fa-building-columns" iconColor="purple" value={fmt(totals.employerCost)} label="Employer cost (gross + PF/ESIC)" />
            </div>
            <div className="stats-row">
              <StatCard icon="fa-users" iconColor="blue" value={totals.headcount} label="Employees paid" />
              <StatCard icon="fa-user" iconColor="green" value={fmt(totals.headcount ? totals.net / totals.headcount : 0)} label="Average net pay" />
              <StatCard
                icon={netChange == null ? 'fa-minus' : netChange >= 0 ? 'fa-arrow-trend-up' : 'fa-arrow-trend-down'}
                iconColor={netChange == null ? 'blue' : netChange >= 0 ? 'orange' : 'green'}
                value={netChange == null ? '—' : `${netChange >= 0 ? '+' : '−'}${fmt(Math.abs(netChange))}`}
                label={prevMonth ? `Net pay vs ${monthLabel(prevMonth.month - 1, prevMonth.year)}` : 'No earlier month'}
              />
              <StatCard icon="fa-business-time" iconColor="purple" value={fmt(totals.ot)} label="Factory OT released (outside payslip)" />
            </div>

            {/* Month by month */}
            <div className="card" style={{ marginBottom: 20 }}>
              <div className="card-header"><h3 style={{ margin: 0 }}><i className="fas fa-calendar-days" style={{ marginRight: 8 }} />Month by month</h3></div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr><th>Month</th><th>Employees</th><th>Gross</th><th>Deductions</th><th>Advance recovery</th><th>Net pay</th><th style={{ width: '22%' }} /><th>Employer cost</th><th>Status</th></tr>
                  </thead>
                  <tbody>
                    {monthsAsc.map((m) => (
                      <tr
                        key={m.key}
                        onClick={() => setSelectedKey(m.key)}
                        style={{ cursor: 'pointer', background: m.key === selectedKey ? 'var(--primary-light)' : undefined }}
                        title="Show this month"
                      >
                        <td style={{ fontWeight: 600 }}>{monthLabel(m.month - 1, m.year)}</td>
                        <td>{m.headcount}</td>
                        <td><Money value={m.gross} /></td>
                        <td><Money value={m.deductions} muted /></td>
                        <td><Money value={m.advance} muted /></td>
                        <td><Money value={m.net} strong /></td>
                        <td><ShareBar value={m.net} max={maxMonthNet} title={`${monthLabel(m.month - 1, m.year)}: net pay ${fmt(m.net)}`} /></td>
                        <td><Money value={m.employerCost} /></td>
                        <td>
                          <span className={`badge ${m.released ? 'badge-success' : 'badge-warning'}`} style={{ fontSize: 10 }}>
                            {m.released ? 'Released' : 'Not released'}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Sector / department / outlet */}
            <div className="card" style={{ marginBottom: 20 }}>
              <div className="card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                <h3 style={{ margin: 0 }}><i className={`fas ${activeGroup.icon}`} style={{ marginRight: 8 }} />Where it was paid — {label}</h3>
                <div className="flex gap-1">
                  {GROUPS.map((g) => (
                    <button key={g.key} className={`btn btn-sm ${groupBy === g.key ? 'btn-primary' : 'btn-outline'}`} onClick={() => setGroupBy(g.key)}>{g.label}</button>
                  ))}
                </div>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>{activeGroup.title}</th><th>Employees</th><th>Gross</th><th>Deductions</th><th>Advance</th><th>Net pay</th>
                      <th style={{ width: '18%' }}>Share of net pay</th><th>Avg net</th><th>Employer cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {groupList.map((g) => {
                      const share = pct(g.net, totals.net);
                      const active = filter?.group === groupBy && filter.name === g.name;
                      return (
                        <tr
                          key={g.name}
                          onClick={() => setFilter(active ? null : { group: groupBy, name: g.name })}
                          style={{ cursor: 'pointer', background: active ? 'var(--primary-light)' : undefined }}
                          title={active ? 'Show everyone again' : `Show ${g.name} employees below`}
                        >
                          <td style={{ fontWeight: 600, color: g.name === UNASSIGNED ? 'var(--text-muted)' : undefined }}>{g.name}</td>
                          <td>{g.headcount}</td>
                          <td><Money value={g.gross} /></td>
                          <td><Money value={g.deductions} muted /></td>
                          <td><Money value={g.advance} muted /></td>
                          <td><Money value={g.net} strong /></td>
                          <td>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                              <ShareBar value={g.net} max={maxGroupNet} title={`${g.name}: ${fmt(g.net)} (${fmtPct(share)} of net pay)`} />
                              <span style={{ fontSize: 12, color: 'var(--text-secondary)', minWidth: 38, textAlign: 'right' }}>{fmtPct(share)}</span>
                            </div>
                          </td>
                          <td><Money value={g.headcount ? g.net / g.headcount : 0} /></td>
                          <td><Money value={g.employerCost} /></td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr style={{ fontWeight: 700, borderTop: '2px solid var(--border)' }}>
                      <td>Total</td><td>{totals.headcount}</td><td><Money value={totals.gross} strong /></td>
                      <td><Money value={totals.deductions} strong /></td><td><Money value={totals.advance} strong /></td>
                      <td><Money value={totals.net} strong /></td><td>100%</td>
                      <td><Money value={totals.headcount ? totals.net / totals.headcount : 0} strong /></td>
                      <td><Money value={totals.employerCost} strong /></td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </div>

            {/* Pay components */}
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 20, marginBottom: 20 }}>
              <ComponentCard title="Earnings" icon="fa-plus" lines={components.earnings} total={totals.gross} totalLabel="Gross earnings" />
              <ComponentCard
                title="Deductions"
                icon="fa-minus"
                lines={[...components.deductions, ...(totals.advance ? [{ name: 'Advance recovery', amount: totals.advance }] : [])]}
                total={totals.deductions + totals.advance}
                totalLabel="Total deducted"
              />
              <ComponentCard
                title="Company contributions"
                icon="fa-building-columns"
                lines={[
                  { name: 'PF (Employer)', amount: totals.employerPf },
                  { name: 'ESIC (Employer)', amount: totals.employerEsic },
                  { name: 'Factory OT released (outside payslip)', amount: totals.ot },
                ].filter((l) => l.amount)}
                total={totals.employerPf + totals.employerEsic + totals.ot}
                totalLabel="On top of gross"
              />
            </div>

            {/* Employee-wise */}
            <div className="card">
              <div className="card-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                <h3 style={{ margin: 0 }}>
                  <i className="fas fa-list" style={{ marginRight: 8 }} />Employee-wise — {label}
                  <span style={{ fontSize: 12, fontWeight: 500, color: 'var(--text-muted)', marginLeft: 8 }}>
                    ({employees.length}{filter ? ` in ${filter.name}` : ''} · net {fmt(employeeTotals.net)})
                  </span>
                </h3>
                <div className="flex gap-1" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
                  {filter && (
                    <button className="btn btn-sm btn-outline" onClick={() => setFilter(null)}>
                      <i className="fas fa-xmark" style={{ marginRight: 4 }} />{filter.name}
                    </button>
                  )}
                  <input className="form-input" style={{ maxWidth: 240 }} placeholder="Search name, EMP code, department…" value={search} onChange={(e) => setSearch(e.target.value)} />
                </div>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Employee</th><th>Sector</th><th>Department</th><th>Outlet</th><th>Paid days</th><th>Gross</th>
                      <th>PF</th><th>ESIC</th><th>TDS</th><th>Other ded.</th><th>Advance</th><th>Net pay</th><th>Employer PF / ESIC</th>
                    </tr>
                  </thead>
                  <tbody>
                    {employees.length === 0 ? (
                      <tr><td colSpan={13} style={{ textAlign: 'center', padding: 40, color: 'var(--text-muted)' }}>No payslips match.</td></tr>
                    ) : employees.map((r) => (
                      <tr key={r.id}>
                        <td>
                          <div className="emp-name">{r.name}</div>
                          <div className="emp-role">{[r.empCode && `EMP ${r.empCode}`, r.designation].filter(Boolean).join(' · ')}</div>
                        </td>
                        <td style={{ fontSize: 12 }}>{r.sector}</td>
                        <td style={{ fontSize: 12 }}>{r.department}</td>
                        <td style={{ fontSize: 12 }}>{r.outlet}</td>
                        <td style={{ fontSize: 12, whiteSpace: 'nowrap' }}>{r.paidDays ?? '—'}{r.monthDays ? ` / ${r.monthDays}` : ''}</td>
                        <td><Money value={r.gross} /></td>
                        <td><Money value={r.pfEmployee} muted /></td>
                        <td><Money value={r.esicEmployee} muted /></td>
                        <td><Money value={r.tds} muted /></td>
                        <td title={r.deductionsList.filter((d) => !/^(PF|ESIC) \(Employee\)$|^TDS$/.test(d.name)).map((d) => `${d.name}: ${fmt(d.amount)}`).join('\n') || ''}>
                          <Money value={r.otherDeductions} muted />
                        </td>
                        <td><Money value={r.advance} muted /></td>
                        <td><Money value={r.net} strong /></td>
                        <td style={{ fontSize: 12, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                          {r.employerPf || r.employerEsic ? `${fmt(r.employerPf)} / ${fmt(r.employerEsic)}` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  {employees.length > 0 && (
                    <tfoot>
                      <tr style={{ fontWeight: 700, borderTop: '2px solid var(--border)' }}>
                        <td colSpan={5}>Total ({employees.length})</td>
                        <td><Money value={employeeTotals.gross} strong /></td>
                        <td><Money value={employees.reduce((a, r) => a + r.pfEmployee, 0)} strong /></td>
                        <td><Money value={employees.reduce((a, r) => a + r.esicEmployee, 0)} strong /></td>
                        <td><Money value={employees.reduce((a, r) => a + r.tds, 0)} strong /></td>
                        <td><Money value={employees.reduce((a, r) => a + r.otherDeductions, 0)} strong /></td>
                        <td><Money value={employeeTotals.advance} strong /></td>
                        <td><Money value={employeeTotals.net} strong /></td>
                        <td style={{ whiteSpace: 'nowrap' }}>{fmt(employeeTotals.employerPf)} / {fmt(employeeTotals.employerEsic)}</td>
                      </tr>
                    </tfoot>
                  )}
                </table>
              </div>
            </div>
          </>
        )}
      </div>
    </>
  );
}

function ComponentCard({ title, icon, lines, total, totalLabel }) {
  const max = Math.max(0, ...lines.map((l) => l.amount));
  return (
    <div className="card" style={{ margin: 0 }}>
      <div className="card-header"><h3 style={{ margin: 0 }}><i className={`fas ${icon}`} style={{ marginRight: 8 }} />{title}</h3></div>
      <div style={{ padding: '8px 20px 16px' }}>
        {lines.length === 0 ? (
          <div style={{ color: 'var(--text-muted)', fontSize: 13, padding: '12px 0' }}>None this month.</div>
        ) : lines.map((l) => (
          <div key={l.name} style={{ padding: '8px 0', borderBottom: '1px solid var(--border-light)' }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 12, fontSize: 13, marginBottom: 6 }}>
              <span style={{ color: 'var(--text-secondary)' }}>{l.name}</span>
              <Money value={l.amount} />
            </div>
            <ShareBar value={l.amount} max={max} title={`${l.name}: ${fmt(l.amount)} (${fmtPct(pct(l.amount, total))})`} />
          </div>
        ))}
        <div style={{ display: 'flex', justifyContent: 'space-between', paddingTop: 10, fontSize: 13 }}>
          <strong>{totalLabel}</strong>
          <Money value={total} strong />
        </div>
      </div>
    </div>
  );
}
