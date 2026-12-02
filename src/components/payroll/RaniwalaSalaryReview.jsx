import { useEffect, useMemo, useState } from 'react';
import Modal from '@/components/Modal';
import { showToast } from '@/components/Toast';
import { fmt, monthLabel } from '@/lib/helpers';
import { fetchPayroll } from '@/services/payrollService';
import { reviewAnomalies, anomalyCounts, worstLevel, ANOMALY_TYPES } from '@/lib/salarySheetReview';
import { RANIWALA_RULES } from '@/lib/raniwalaPayroll';
import {
  FILTER_GROUPS, CHECK_VIEWS, filterLabel, toggleQuickFilter, quickFilterMatches, numericColumns, applySheetFilters,
  parseColumnFilter,
} from '@/lib/salarySheetFilters';

const muted = { color: 'var(--text-muted)' };
const small = { fontSize: 11, ...muted };

// Cell colours by level. Translucent, so they read on the light and dark themes.
const LEVEL_BG = { error: 'rgba(239, 68, 68, 0.18)', warn: 'rgba(245, 158, 11, 0.22)', info: 'rgba(59, 130, 246, 0.12)' };
const LEVEL_FG = { error: 'var(--danger)', warn: 'var(--warning)', info: 'var(--primary)' };
const LEVEL_ICON = { error: 'fa-times-circle', warn: 'fa-exclamation-triangle', info: 'fa-info-circle' };

// Columns shown as text / plain numbers rather than rupees.
const isDayKey = (k) => /DAYS/.test(k);
const isTextKey = (k) => /REMARK|REASON|NAME|DIVISION|DEPARTMENT|OUTLET|ACCOUNT|UAN|ESIC NO|\(Y\/N\)/.test(k);
const argb = (c) => `#${String(c || '').slice(-6)}`;

function show(key, value) {
  if (value === '' || value == null) return <span style={muted}>—</span>;
  if (typeof value !== 'number' || isDayKey(key) || isTextKey(key)) return value;
  return <span style={{ color: value < 0 ? 'var(--danger)' : undefined }}>{fmt(value)}</span>;
}

/** TDS per month, saved on leaving the box (it carries on to later months). */
function TdsCell({ value, onSave }) {
  const [text, setText] = useState(String(value ?? 0));
  const [saving, setSaving] = useState(false);
  useEffect(() => { setText(String(value ?? 0)); }, [value]);
  const save = async () => {
    const n = Math.max(0, Number(text) || 0);
    if (n === Number(value || 0)) return;
    setSaving(true);
    await onSave(n);
    setSaving(false);
  };
  return (
    <input className="form-input" type="number" min="0" value={text} disabled={saving}
      title="TDS per month — saved when you leave the box, and kept for the months after"
      onChange={(e) => setText(e.target.value)} onBlur={save}
      onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
      style={{ width: 80, padding: '3px 6px', fontSize: 12 }} />
  );
}

/**
 * Salary sheet review: every column of the month's salary sheet for every
 * employee, before it is downloaded. Cells that look wrong are coloured
 * (lib/salarySheetReview). While the month is a draft HR corrects the inputs
 * right here (paid days, late days, TDS; the rest in Details) and every
 * figure is worked out again. "Finalize" processes the payroll from exactly
 * these figures and releases the payslips — the final salary sheet and the
 * employees' payslips are then the same numbers.
 *
 * state: 'draft' (not processed) | 'held' (processed, not released) | 'final' (released).
 */
export default function RaniwalaSalaryReview({
  show: open, onClose, tenantId, month, year, lines, sections, notes = {}, state, releasedAt,
  readOnly, canEdit, daysLocked = false, stale = [], outletScoped = null, formulas = {}, ties = [],
  paidDaysOf, onPaidDays, lateOf, onLate, tdsOf, onTds, onDetails, onViewSlip,
  inputsStatus, unsavedCount = 0, onSaveInputs,
  onDownload, onFinalize, onReopen, busy,
}) {
  const [filter, setFilter] = useState('all'); // 'all' | 'issues' | 'error' | 'warn' | <anomaly code>
  const [search, setSearch] = useState('');
  // Quick filters (ids, lib/salarySheetFilters), their two day limits, a box
  // per column, and the sort. All of them apply together.
  const [quick, setQuick] = useState([]);
  const [lowPaid, setLowPaid] = useState(20);
  const [lowPresent, setLowPresent] = useState(20);
  const [colFilters, setColFilters] = useState({});
  const [showColFilters, setShowColFilters] = useState(true);
  const [showSidebar, setShowSidebar] = useState(true);
  const [view, setView] = useState('all'); // CHECK_VIEWS id: which columns are on screen
  const [collapsed, setCollapsed] = useState(['pf-detail']); // sidebar sections folded
  const [sort, setSort] = useState(null); // { key, dir: 1 | -1 }
  const [showInactive, setShowInactive] = useState(false);
  const [prevNet, setPrevNet] = useState({});
  const monthText = monthLabel(month, year);

  // Last month's net pay per employee, for the "far from last month" check.
  useEffect(() => {
    if (!open || !tenantId) return undefined;
    let cancelled = false;
    const pm = month === 0 ? 11 : month - 1;
    const py = month === 0 ? year - 1 : year;
    fetchPayroll(tenantId, pm, py, 'Compliance').then(({ data }) => {
      if (cancelled) return;
      setPrevNet(Object.fromEntries((data?.payslips || []).map((s) => [s.profile_id, Number(s.net_pay) || 0])));
    });
    return () => { cancelled = true; };
  }, [open, tenantId, month, year]);

  const findings = useMemo(() => reviewAnomalies(lines, { prevNet, stale, ties, formulas }), [lines, prevNet, stale, ties, formulas]);
  const counts = useMemo(() => anomalyCounts(findings), [findings]);

  // Every column the download has, part columns (two-run month) included.
  const allSections = useMemo(() => {
    const known = new Set(sections.flatMap((s) => s.keys));
    const extra = [...new Set(lines.flatMap((l) => Object.keys(l.record)))].filter((k) => !known.has(k));
    return extra.length ? [...sections, { title: 'TWO-RUN MONTH (EACH PART)', color: 'FF808080', keys: extra }] : sections;
  }, [sections, lines]);
  // Code and name live in the frozen first column.
  const allCols = allSections.map((s) => ({ ...s, keys: s.keys.filter((k) => k !== 'EMP CODE' && k !== 'EMPLOYEE NAME') }))
    .filter((s) => s.keys.length);
  const allKeys = allCols.flatMap((s) => s.keys);
  // A check view shows only its columns (in the sheet's order).
  const viewKeys = CHECK_VIEWS.find((v) => v.id === view)?.keys || null;
  const cols = viewKeys
    ? allCols.map((s) => ({ ...s, keys: s.keys.filter((k) => viewKeys.includes(k)) })).filter((s) => s.keys.length)
    : allCols;
  const keys = cols.flatMap((s) => s.keys);

  const pad2 = (n) => String(n).padStart(2, '0');
  const ctx = {
    lowPaid: Number(lowPaid) || 0,
    lowPresent: Number(lowPresent) || 0,
    monthStart: `${year}-${pad2(month + 1)}-01`,
    monthEnd: `${year}-${pad2(month + 1)}-${pad2(new Date(year, month + 1, 0).getDate())}`,
  };
  const numeric = useMemo(() => numericColumns(lines, allKeys), [lines, allKeys.join('|')]); // eslint-disable-line react-hooks/exhaustive-deps

  const q = search.trim().toLowerCase();
  const matchesIssue = (l) => {
    const f = findings[l.id] || [];
    if (filter === 'all') return true;
    if (filter === 'issues') return f.some((x) => x.level !== 'info');
    if (filter === 'error' || filter === 'warn') return f.some((x) => x.level === filter);
    return f.some((x) => x.code === filter);
  };
  const shown = applySheetFilters(
    lines.filter((l) => matchesIssue(l)
      && (!q || `${l.name} ${l.record['EMP CODE'] || ''} ${l.record.DEPARTMENT || ''} ${l.record.DIVISION || ''} ${l.record.OUTLET || ''}`.toLowerCase().includes(q))),
    { quick, ctx, columns: colFilters, numeric, sort },
  );
  // Working employees on top; the inactive ones only when HR opens their list.
  const shownActive = shown.filter((l) => !l.leaver);
  const shownInactive = shown.filter((l) => l.leaver);
  const visible = showInactive ? [...shownActive, ...shownInactive] : shownActive;
  const inactiveAll = lines.filter((l) => l.leaver).length;
  const inactiveErrors = lines.filter((l) => l.leaver && (findings[l.id] || []).some((x) => x.level === 'error')).length;
  // What the sidebar counts: the lists on screen (inactive only when open).
  const pool = lines.filter((l) => showInactive || !l.leaver);
  const poolCounts = anomalyCounts(Object.fromEntries(pool.filter((l) => findings[l.id]).map((l) => [l.id, findings[l.id]])));
  const countOf = (id) => pool.filter((l) => quickFilterMatches(l, id, ctx)).length;
  const sumOf = (list, k) => list.reduce((t, l) => t + (typeof l.record[k] === 'number' ? l.record[k] : 0), 0);
  const filtersOn = filter !== 'all' || !!q || quick.length > 0 || Object.values(colFilters).some((v) => String(v).trim());
  const clearFilters = () => { setFilter('all'); setSearch(''); setQuick([]); setColFilters({}); };
  const sortBy = (key) => setSort((cur) => (cur?.key !== key ? { key, dir: 1 } : cur.dir === 1 ? { key, dir: -1 } : null));
  const sortMark = (key) => (sort?.key === key ? (sort.dir === 1 ? ' ▲' : ' ▼') : '');
  const issueLabel = (f) => ANOMALY_TYPES[f]?.label || { issues: 'Issues', error: 'Errors', warn: 'Warnings' }[f];
  const sortLabel = sort ? `${sort.key === 'name' ? 'Name' : sort.key} ${sort.dir === 1 ? '▲' : '▼'}` : '';
  // Every filter on, as a pill HR can remove one by one.
  const pills = [
    filter !== 'all' && { id: 'issue', label: `Problem: ${issueLabel(filter)}`, remove: () => setFilter('all') },
    ...quick.map((id) => ({ id, label: filterLabel(id, ctx), remove: () => setQuick((cur) => cur.filter((x) => x !== id)) })),
    ...Object.entries(colFilters).filter(([, v]) => String(v).trim()).map(([k, v]) => ({
      id: `col:${k}`, label: `${k}: ${String(v).trim()}`,
      remove: () => setColFilters((cur) => { const next = { ...cur }; delete next[k]; return next; }),
    })),
    q && { id: 'search', label: `Search: "${search.trim()}"`, remove: () => setSearch('') },
    sort && { id: 'sort', label: `Sorted: ${sortLabel}`, remove: () => setSort(null), muted: true },
  ].filter(Boolean);
  // The filters on, in words, for the top of a "shown rows" download.
  const filterNote = () => [
    filter !== 'all' && issueLabel(filter),
    ...quick.map((id) => filterLabel(id, ctx)),
    ...Object.entries(colFilters).filter(([, v]) => String(v).trim()).map(([k, v]) => `${k} ${String(v).trim()}`),
    q && `search "${search.trim()}"`,
    sort && `sorted by ${sort.key === 'name' ? 'name' : sort.key} ${sort.dir === 1 ? '▲' : '▼'}`,
    showInactive && shownInactive.length ? `with ${shownInactive.length} inactive (listed last)` : 'working employees only',
  ].filter(Boolean).join(' · ');
  const downloadShown = () => onDownload(false, { ids: visible.map((l) => l.id), note: filterNote() });

  const netTotal = lines.reduce((s, l) => s + (Number(l.record['NET PAY']) || 0), 0);
  // PF and ESIC for the month, the way the challans need them.
  // On the rows on screen, so a filter (e.g. "PF only") shows its own totals.
  const total = (k, only) => visible.reduce((s, l) => s + (only && l.record[only] !== 'Y' ? 0 : Number(l.record[k]) || 0), 0);
  const statutory = [
    { name: 'PF', on: visible.filter((l) => l.record['PF (Y/N)'] === 'Y').length, wage: total('PF WAGE', 'PF (Y/N)'),
      ee: total('PF EMPLOYEE'), er: total('PF EMPLOYER'), eeRate: RANIWALA_RULES.pfEmployeeRate, erRate: RANIWALA_RULES.pfEmployerRate },
    { name: 'ESIC', on: visible.filter((l) => l.record['ESIC (Y/N)'] === 'Y').length, wage: total('ESIC WAGE', 'ESIC (Y/N)'),
      ee: total('ESIC EMPLOYEE'), er: total('ESIC EMPLOYER'), eeRate: RANIWALA_RULES.esicEmployeeRate, erRate: RANIWALA_RULES.esicEmployerRate },
  ];
  const notTied = counts.byCode.mismatch || 0;

  const finalize = () => {
    if (outletScoped) {
      return showToast(`Only ${outletScoped} is on screen — switch the outlet to All outlets to finalize the month for everyone`, 'warning');
    }
    if (counts.error) {
      setFilter('error');
      if (inactiveErrors) setShowInactive(true);
      return showToast(`${counts.error} employee(s) have a red error — correct them before finalizing`, 'error');
    }
    const warnText = counts.warn ? `\n\n${counts.warn} employee(s) still have a warning (amber). Finalize anyway?` : '';
    const msg = state === 'held'
      ? `Finalize the ${monthText} salary sheet and release the payslips to employees?\n\n${lines.length} employees · net pay ${fmt(netTotal)}${warnText}`
      : `Finalize the ${monthText} salary sheet?\n\nPayroll is processed from exactly these figures for all ${lines.length} employees`
        + ` — net pay ${fmt(netTotal)} — and the payslips are released to employees.`
        + ` To change anything after this, use Reopen for corrections.${warnText}`;
    if (!confirm(msg)) return;
    onFinalize();
  };

  const stickyCol = (extra = {}) => ({ position: 'sticky', left: 0, zIndex: 2, background: 'var(--surface)', ...extra });
  const th = { padding: '6px 8px', fontSize: 11, whiteSpace: 'nowrap', borderBottom: '1px solid var(--border)', background: 'var(--surface)' };

  const renderCell = (l, key) => {
    const value = l.record[key];
    if (canEdit && !(daysLocked && isDayKey(key))) {
      if (key === 'PAID DAYS') {
        return (
          <input className="form-input" type="number" min="0" step="0.5" value={paidDaysOf(l.id)}
            onChange={(e) => onPaidDays(l.id, parseFloat(e.target.value) || 0)}
            style={{ width: 64, padding: '3px 6px', fontSize: 12 }} title="Paid days after the late deduction — saved as you type" />
        );
      }
      if (key === 'LATE DEDUCTION DAYS') {
        return (
          <input className="form-input" type="number" min="0" step="0.5" placeholder="0" value={lateOf(l.id) || ''}
            onChange={(e) => onLate(l.id, Math.max(0, parseFloat(e.target.value) || 0))}
            style={{ width: 56, padding: '3px 6px', fontSize: 12 }} title="Days taken off the paid days for late coming" />
        );
      }
      if (key === 'TDS') {
        return (
          <>
            <TdsCell value={tdsOf(l.id)} onSave={(n) => onTds(l.id, n)} />
            {Number(value) !== Number(tdsOf(l.id) || 0) && <div style={small}>taken {fmt(value || 0)}</div>}
          </>
        );
      }
    }
    return show(key, value);
  };

  const banner = state === 'final'
    ? { color: 'var(--success)', bg: 'var(--success-light)', icon: 'fa-lock', text: <>This is the <strong>final salary sheet</strong> for {monthText}{releasedAt ? `, released to employees on ${new Date(releasedAt).toLocaleString('en-IN')}` : ''}. These are the figures on the employees&apos; payslips.</> }
    : state === 'held'
      ? { color: 'var(--warning)', bg: 'var(--warning-light)', icon: 'fa-eye-slash', text: <>Payroll is processed but <strong>not released</strong>: employees cannot see their payslips yet. To correct a figure, use <strong>Reopen for corrections</strong>; when it is right, <strong>Finalize &amp; release</strong>.</> }
      : { color: 'var(--primary)', bg: 'var(--primary-light)', icon: 'fa-pen', text: readOnly
        ? <>Draft — payroll is not processed yet. Read only.</>
        : <>Draft — check every figure. Paid days, late deduction days and TDS can be changed right here; arrears, advance, retention and PF in <strong>Details</strong>. Every figure is worked out again as you change them. When it is right, <strong>Finalize</strong>.</> };

  // Sidebar groups: Working / Inactive are the two lists, not filters here.
  const groups = FILTER_GROUPS
    .map((g) => ({ ...g, items: g.items.filter((it) => it.id !== 'active' && it.id !== 'inactive') }))
    .filter((g) => g.items.length)
    .map((g) => ({ ...g, exclusive: g.exclusive && g.items.length > 1 }));

  // One filter line in the sidebar: tick / radio, label, how many match.
  const sideRow = ({ key, on, radio, label, count, dot, onClick }) => (
    <label key={key} style={{
      display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', borderRadius: 6, cursor: 'pointer', fontSize: 12,
      background: on ? 'var(--primary-light)' : 'transparent', color: on ? 'var(--primary-dark)' : 'var(--text)',
      fontWeight: on ? 600 : 400, opacity: count === 0 && !on ? 0.45 : 1,
    }}>
      <input type={radio ? 'radio' : 'checkbox'} checked={on} onChange={onClick} style={{ margin: 0, accentColor: 'var(--primary)' }} />
      {dot && <span style={{ width: 8, height: 8, borderRadius: '50%', background: dot, flexShrink: 0 }} />}
      <span style={{ flex: 1, lineHeight: 1.3 }}>{label}</span>
      {count != null && (
        <span style={{
          fontSize: 11, minWidth: 24, textAlign: 'center', padding: '1px 6px', borderRadius: 10,
          background: on ? 'var(--primary)' : 'var(--bg)', color: on ? '#fff' : 'var(--text-secondary)',
        }}>{count}</span>
      )}
    </label>
  );
  // A foldable sidebar section; the badge counts the filters on in it.
  const sideSection = (id, title, onCount, body) => {
    const closed = collapsed.includes(id);
    return (
      <div key={id} style={{ borderTop: '1px solid var(--border)', padding: '6px 0' }}>
        <button type="button" onClick={() => setCollapsed((c) => (closed ? c.filter((x) => x !== id) : [...c, id]))}
          style={{
            display: 'flex', width: '100%', alignItems: 'center', gap: 6, background: 'none', border: 'none', padding: '4px 8px',
            cursor: 'pointer', fontSize: 11, fontWeight: 700, letterSpacing: 0.5, textTransform: 'uppercase', color: 'var(--text-secondary)',
          }}>
          <i className={`fas fa-chevron-${closed ? 'right' : 'down'}`} style={{ fontSize: 9, width: 10 }} />
          <span style={{ flex: 1, textAlign: 'left' }}>{title}</span>
          {onCount > 0 && <span style={{ background: 'var(--primary)', color: '#fff', borderRadius: 10, padding: '0 6px', fontSize: 10 }}>{onCount}</span>}
        </button>
        {!closed && <div style={{ marginTop: 2 }}>{body}</div>}
      </div>
    );
  };

  // One grid: the working employees, and again for the inactive list.
  const renderGrid = (list, emptyText) => (
        <div style={{ overflow: 'auto', maxHeight: 'calc(100vh - 290px)', border: '1px solid var(--border)', borderRadius: 8 }}>
          <table style={{ borderCollapse: 'separate', borderSpacing: 0, fontSize: 12, minWidth: '100%' }}>
            <thead>
              <tr>
                <th rowSpan={showColFilters ? 3 : 2} onClick={() => sortBy('name')} title="Sort by name"
                  style={{ ...th, ...stickyCol({ zIndex: 4, top: 0, position: 'sticky', minWidth: 210 }), cursor: 'pointer' }}>Employee{sortMark('name')}</th>
                {cols.map((s) => (
                  <th key={s.title} colSpan={s.keys.length}
                    style={{ ...th, position: 'sticky', top: 0, zIndex: 3, background: argb(s.color), color: '#fff', textAlign: 'center', letterSpacing: 0.5 }}>
                    {s.title}
                  </th>
                ))}
              </tr>
              <tr>
                {keys.map((k) => (
                  <th key={k} title={`${notes[k] ? `${notes[k]}\n\n` : ''}Click to sort`} onClick={() => sortBy(k)}
                    style={{ ...th, position: 'sticky', top: 27, zIndex: 3, textAlign: isTextKey(k) ? 'left' : 'right', cursor: 'pointer', userSelect: 'none' }}>
                    {k}{sortMark(k)}
                  </th>
                ))}
              </tr>
              {showColFilters && (
                <tr>
                  {keys.map((k) => {
                    const text = colFilters[k] || '';
                    const bad = parseColumnFilter(text, numeric.has(k)) === false;
                    return (
                      <th key={k} style={{ ...th, position: 'sticky', top: 54, zIndex: 3, padding: '3px 4px' }}>
                        <input className="form-input" value={text} onChange={(e) => setColFilters((cur) => ({ ...cur, [k]: e.target.value }))}
                          placeholder={numeric.has(k) ? '<20 · >0 · 10-20' : /\(Y\/N\)/.test(k) ? 'Y or N' : 'contains…'}
                          title={numeric.has(k)
                            ? 'Numbers: <20, >0, >=5, =0 (or 0), !=0, 10-20, blank, !blank'
                            : 'Text: part of the value; =exact; !not containing; blank; !blank'}
                          style={{ width: '100%', minWidth: 70, padding: '2px 5px', fontSize: 11, fontWeight: 400, borderColor: bad ? 'var(--danger)' : text ? 'var(--primary)' : undefined }} />
                      </th>
                    );
                  })}
                </tr>
              )}
            </thead>
            <tbody>
              {list.length === 0 && (
                <tr><td colSpan={keys.length + 1} style={{ textAlign: 'center', padding: 28, ...muted }}>{emptyText}{filtersOn ? ' — ' : ''}{filtersOn && <button className="btn btn-outline btn-sm" onClick={clearFilters}>Clear all filters</button>}</td></tr>
              )}
              {list.map((l) => {
                const f = findings[l.id] || [];
                const worst = worstLevel(f.filter((x) => x.level !== 'info'));
                const byKey = {};
                f.forEach((x) => { (byKey[x.key] || (byKey[x.key] = [])).push(x); });
                return (
                  <tr key={l.id}>
                    <td style={{ ...stickyCol(), padding: '6px 8px', borderBottom: '1px solid var(--border)', borderLeft: worst ? `3px solid ${LEVEL_FG[worst]}` : '3px solid transparent' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{l.name}</div>
                          <div style={small}>
                            {[l.record['EMP CODE'], l.record.OUTLET].filter(Boolean).join(' · ')}
                            {l.leaver && <span style={{ color: 'var(--danger)' }}> · Inactive</span>}
                            {worst && (
                              <span title={f.filter((x) => x.level !== 'info').map((x) => `• ${ANOMALY_TYPES[x.code]?.label}: ${x.text}`).join('\n')}
                                style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, color: LEVEL_FG[worst], border: `1px solid ${LEVEL_FG[worst]}`, borderRadius: 10, padding: '0 6px', cursor: 'help' }}>
                                <i className={`fas ${LEVEL_ICON[worst]}`} /> {f.filter((x) => x.level !== 'info').length}
                              </span>
                            )}
                          </div>
                        </div>
                        {l.slip ? (
                          <button className="btn btn-outline btn-sm" style={{ padding: '2px 6px' }} title="View payslip" onClick={() => onViewSlip(l.slip)}><i className="fas fa-eye" /></button>
                        ) : canEdit ? (
                          <button className="btn btn-outline btn-sm" style={{ padding: '2px 6px', fontSize: 11 }} title="Arrear / incentive, advance, retention, PF / ESIC, TDS" onClick={() => onDetails(l.id)}>
                            <i className="fas fa-edit" /> Details
                          </button>
                        ) : null}
                      </div>
                    </td>
                    {keys.map((k) => {
                      const cell = byKey[k] || [];
                      const lv = worstLevel(cell);
                      return (
                        <td key={k} title={cell.map((x) => x.text).join('\n') || undefined}
                          style={{
                            padding: '5px 8px', borderBottom: '1px solid var(--border)', whiteSpace: k === 'ARREAR REMARK' ? 'normal' : 'nowrap',
                            textAlign: isTextKey(k) ? 'left' : 'right', background: lv ? LEVEL_BG[lv] : undefined,
                            fontWeight: k === 'NET PAY' ? 700 : undefined, maxWidth: k === 'ARREAR REMARK' ? 220 : undefined,
                          }}>
                          {lv && lv !== 'info' && <i className={`fas ${LEVEL_ICON[lv]}`} style={{ color: LEVEL_FG[lv], marginRight: 4, fontSize: 10 }} />}
                          {renderCell(l, k)}
                          {cell.filter((x) => x.level !== 'info').map((x, i) => (
                            <div key={i} style={{ fontSize: 10, color: LEVEL_FG[x.level], whiteSpace: 'normal', maxWidth: 200, textAlign: 'left' }}>{x.text}</div>
                          ))}
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
            </tbody>
            {list.length > 0 && (
              <tfoot>
                <tr>
                  <td style={{ ...stickyCol({ bottom: 0, zIndex: 3 }), padding: '6px 8px', fontWeight: 700, borderTop: '2px solid var(--border)' }}>
                    Total · {list.length}
                  </td>
                  {keys.map((k) => (
                    <td key={k} style={{ position: 'sticky', bottom: 0, background: 'var(--surface)', padding: '6px 8px', fontWeight: 700, textAlign: 'right', borderTop: '2px solid var(--border)', whiteSpace: 'nowrap' }}>
                      {isDayKey(k) || isTextKey(k) || !sumOf(list, k) ? '' : fmt(sumOf(list, k))}
                    </td>
                  ))}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
  );

  return (
    <Modal
      show={open} onClose={onClose} fullScreen className="modal-wide"
      title={`Salary Sheet review — ${monthText}`}
      footer={<>
        <span style={{ marginRight: 'auto', fontSize: 12, ...muted, display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
          <span><strong style={{ color: 'var(--text)' }}>{lines.length}</strong> employees · net pay <strong style={{ color: 'var(--text)' }}>{fmt(netTotal)}</strong></span>
          {state === 'draft' && !readOnly && inputsStatus === 'saving' && <span><i className="fas fa-spinner fa-spin" /> Saving…</span>}
          {state === 'draft' && !readOnly && inputsStatus === 'error' && <span style={{ color: 'var(--danger)' }}><i className="fas fa-exclamation-circle" /> Not saved</span>}
          {state === 'draft' && !readOnly && unsavedCount > 0 && (
            <button className="btn btn-outline btn-sm" onClick={onSaveInputs} disabled={inputsStatus === 'saving'}><i className="fas fa-save" /> Save ({unsavedCount})</button>
          )}
        </span>
        <button className="btn btn-outline btn-sm" onClick={() => onDownload(false)} disabled={busy}>
          <i className="fas fa-file-excel" /> {state === 'final' ? 'Download final salary sheet' : state === 'held' ? 'Download (not released)' : 'Download draft'}
        </button>
        <button className={`btn btn-sm ${filtersOn ? 'btn-primary' : 'btn-outline'}`} onClick={downloadShown} disabled={busy || !visible.length}
          title="Download only the rows on screen now (inactive ones only when their list is open), in this order, with the filters written on the sheet">
          <i className="fas fa-filter" /> Download shown rows ({visible.length})
        </button>
        {lines.some((l) => l.leaver) && (
          <button className="btn btn-outline btn-sm" onClick={() => onDownload(true)} disabled={busy}>
            <i className="fas fa-file-excel" /> Inactive sheet
          </button>
        )}
        {!readOnly && state !== 'draft' && (
          <button className="btn btn-outline btn-sm" style={{ color: 'var(--danger)' }} onClick={onReopen} disabled={busy}
            title={state === 'final' ? 'Deletes the processed payslips (employees stop seeing them) so the figures can be corrected and finalized again' : 'Deletes the processed payslips so the figures can be corrected'}>
            <i className="fas fa-undo" /> Reopen for corrections
          </button>
        )}
        {!readOnly && state !== 'final' && (
          <button className="btn btn-success btn-sm" onClick={finalize} disabled={busy || !lines.length}
            title={outletScoped ? 'Switch to All outlets to finalize' : counts.error ? 'Correct the red errors first' : 'Process the payroll from these figures and release the payslips to employees'}>
            {busy
              ? <><div className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} /> Finalizing…</>
              : <><i className="fas fa-check-double" /> {state === 'held' ? 'Finalize & release' : 'Finalize salary sheet'}</>}
          </button>
        )}
      </>}
    >
      <div style={{ display: 'flex', gap: 10, padding: '10px 14px', borderRadius: 8, marginBottom: 12, fontSize: 13, background: banner.bg, color: 'var(--text)' }}>
        <i className={`fas ${banner.icon}`} style={{ color: banner.color, marginTop: 3 }} />
        <span>
          {banner.text}
          {state === 'draft' && canEdit && daysLocked && <> Two-run month: paid days are set in each part, not here.</>}
          {outletScoped && state !== 'final' && !readOnly && (
            <div style={{ marginTop: 4, color: 'var(--warning)' }}>
              <i className="fas fa-store" /> Only <strong>{outletScoped}</strong> is shown. Switch to All outlets to finalize — the final sheet covers every employee.
            </div>
          )}
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 10, marginBottom: 12 }}>
        {statutory.map((st) => (
          <div key={st.name} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: '8px 12px', fontSize: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontWeight: 700, marginBottom: 4 }}>
              <span>{st.name} · {st.on} of {visible.length} employees{filtersOn || !showInactive ? ' shown' : ''}</span>
              <span>Wage {fmt(st.wage)}</span>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <span>Employee {st.eeRate}% <strong style={{ color: 'var(--danger)' }}>{fmt(st.ee)}</strong></span>
              <span>Company {st.erRate}% <strong>{fmt(st.er)}</strong></span>
              <span>To deposit <strong>{fmt(st.ee + st.er)}</strong></span>
            </div>
          </div>
        ))}
        <div style={{ border: `1px solid ${notTied ? 'var(--danger)' : 'var(--success)'}`, borderRadius: 8, padding: '8px 12px', fontSize: 12 }}
          title={ties.map((t) => `${t.key} = ${t.label}`).join('\n')}>
          <div style={{ fontWeight: 700, marginBottom: 4, color: notTied ? 'var(--danger)' : 'var(--success)' }}>
            <i className={`fas ${notTied ? 'fa-times-circle' : 'fa-check-circle'}`} />{' '}
            {notTied ? `${notTied} employee(s) do not add up` : `Every line adds up (${lines.length})`}
          </div>
          <div style={muted}>
            Checked on each line: earned gross = Basic + HRA, total earnings, PF / ESIC on their wage, total deductions, net pay, earned CTC, advance balance. Hover for the list.
          </div>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start', flexWrap: 'wrap' }}>
        {showSidebar && (
          <aside style={{
            flex: '0 0 250px', position: 'sticky', top: 0, maxHeight: 'calc(100vh - 190px)', overflowY: 'auto',
            border: '1px solid var(--border)', borderRadius: 10, background: 'var(--surface)', padding: '10px 6px',
          }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '0 8px 8px' }}>
              <strong style={{ fontSize: 13, flex: 1 }}><i className="fas fa-sliders-h" style={{ color: 'var(--primary)' }} /> Filters</strong>
              {filtersOn && <button className="btn btn-outline btn-sm" style={{ padding: '1px 8px', fontSize: 11 }} onClick={clearFilters}>Clear all</button>}
              <button type="button" className="btn btn-outline btn-sm" style={{ padding: '1px 7px', fontSize: 11 }} onClick={() => setShowSidebar(false)} title="Hide filters — more room for the sheet">
                <i className="fas fa-angle-double-left" />
              </button>
            </div>
            <div style={{ padding: '0 8px 8px', position: 'relative' }}>
              <i className="fas fa-search" style={{ position: 'absolute', left: 18, top: 9, fontSize: 11, ...muted }} />
              <input className="form-input" placeholder="Name, code, dept, outlet" value={search} onChange={(e) => setSearch(e.target.value)}
                style={{ width: '100%', padding: '5px 8px 5px 28px', fontSize: 12 }} />
            </div>

            {sideSection('problems', 'Problems', filter !== 'all' ? 1 : 0, <>
              {sideRow({ key: 'any', radio: true, on: filter === 'all', label: 'Any', onClick: () => setFilter('all') })}
              {sideRow({ key: 'error', radio: true, on: filter === 'error', label: 'Errors — stop Finalize', count: poolCounts.error, dot: LEVEL_FG.error, onClick: () => setFilter('error') })}
              {sideRow({ key: 'warn', radio: true, on: filter === 'warn', label: 'Warnings', count: poolCounts.warn, dot: LEVEL_FG.warn, onClick: () => setFilter('warn') })}
              {Object.entries(ANOMALY_TYPES).filter(([code]) => poolCounts.byCode[code] || filter === code).map(([code, t]) => sideRow({
                key: code, radio: true, on: filter === code, label: t.label, count: poolCounts.byCode[code] || 0, dot: LEVEL_FG[t.level], onClick: () => setFilter(code),
              }))}
            </>)}

            {groups.map((g) => sideSection(g.id, g.label, g.items.filter((it) => quick.includes(it.id)).length, <>
              {g.exclusive && sideRow({
                key: 'any', radio: true, on: !g.items.some((it) => quick.includes(it.id)), label: 'Any',
                onClick: () => setQuick((cur) => cur.filter((id) => !g.items.some((it) => it.id === id))),
              })}
              {g.items.map((it) => sideRow({
                key: it.id, radio: g.exclusive, on: quick.includes(it.id), label: filterLabel(it.id, ctx), count: countOf(it.id),
                onClick: () => setQuick((cur) => toggleQuickFilter(cur, it.id)),
              }))}
              {g.id === 'days' && (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 64px', gap: 6, alignItems: 'center', padding: '6px 8px 2px', ...small }}>
                  <span>&quot;Low&quot; paid days: below</span>
                  <input className="form-input" type="number" min="0" step="0.5" value={lowPaid} onChange={(e) => setLowPaid(e.target.value)}
                    style={{ padding: '2px 6px', fontSize: 11 }} />
                  <span>&quot;Low&quot; present days: below</span>
                  <input className="form-input" type="number" min="0" step="0.5" value={lowPresent} onChange={(e) => setLowPresent(e.target.value)}
                    style={{ padding: '2px 6px', fontSize: 11 }} />
                </div>
              )}
            </>))}

            <div style={{ borderTop: '1px solid var(--border)', padding: '8px 8px 0', ...small }}>
              <strong>Filter any column:</strong> type under its name — numbers <code>&lt;20</code> <code>&gt;0</code> <code>10-20</code> <code>=0</code> <code>blank</code>;
              text: part of it, <code>=exact</code>, <code>!not</code>. Click a column name to sort.
            </div>
          </aside>
        )}

        <div style={{ flex: '1 1 600px', minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
            {!showSidebar && (
              <button className="btn btn-outline btn-sm" onClick={() => setShowSidebar(true)}>
                <i className="fas fa-sliders-h" /> Filters{pills.length ? ` (${pills.length})` : ''}
              </button>
            )}
            <div role="tablist" aria-label="Check view" style={{ display: 'inline-flex', flexWrap: 'wrap', border: '1px solid var(--border)', borderRadius: 8, overflow: 'hidden' }}>
              {CHECK_VIEWS.map((v, i) => {
                const on = view === v.id;
                return (
                  <button key={v.id} type="button" role="tab" aria-selected={on} title={v.hint} onClick={() => setView(v.id)}
                    style={{
                      padding: '5px 12px', fontSize: 12, border: 'none', borderLeft: i ? '1px solid var(--border)' : 'none', cursor: 'pointer',
                      background: on ? 'var(--primary)' : 'transparent', color: on ? '#fff' : 'var(--text)', fontWeight: on ? 600 : 400,
                    }}>
                    <i className={`fas ${v.icon}`} style={{ marginRight: 5, opacity: on ? 1 : 0.7 }} />{v.label}
                  </button>
                );
              })}
            </div>
            <button className={`btn btn-sm ${showColFilters ? 'btn-primary' : 'btn-outline'}`} style={{ marginLeft: 'auto' }} onClick={() => setShowColFilters((v) => !v)}
              title="A filter box under every column: <20, >0, 10-20, =0, blank, or text">
              <i className="fas fa-filter" /> Column filters
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', padding: '7px 10px', marginBottom: 8, borderRadius: 8, background: 'var(--bg)', fontSize: 12 }}>
            <span style={{ marginRight: 4 }}>
              Showing <strong>{shownActive.length}</strong> of {lines.length - inactiveAll} working
              {showInactive ? <> + <strong>{shownInactive.length}</strong> of {inactiveAll} inactive</> : ''}
            </span>
            {pills.map((pl) => (
              <span key={pl.id} style={{
                display: 'inline-flex', alignItems: 'center', gap: 2, padding: '2px 2px 2px 10px', borderRadius: 14, fontSize: 11, fontWeight: 600,
                background: pl.muted ? 'var(--surface)' : 'var(--primary-light)', color: pl.muted ? 'var(--text-secondary)' : 'var(--primary-dark)',
                border: `1px solid ${pl.muted ? 'var(--border)' : 'transparent'}`,
              }}>
                {pl.label}
                <button type="button" onClick={pl.remove} aria-label={`Remove ${pl.label}`} title="Remove"
                  style={{ border: 'none', background: 'transparent', cursor: 'pointer', color: 'inherit', width: 20, height: 20, borderRadius: '50%', fontSize: 10 }}>
                  <i className="fas fa-times" />
                </button>
              </span>
            ))}
            {pills.length > 1 && (
              <button type="button" onClick={() => { clearFilters(); setSort(null); }}
                style={{ border: 'none', background: 'none', color: 'var(--primary)', cursor: 'pointer', fontSize: 12, textDecoration: 'underline' }}>
                Clear all
              </button>
            )}
            {filtersOn ? (
              <button className="btn btn-primary btn-sm" style={{ marginLeft: 'auto', padding: '3px 10px' }} onClick={downloadShown} disabled={busy || !visible.length}>
                <i className="fas fa-file-excel" /> Download these {visible.length}
              </button>
            ) : (
              <span style={{ ...muted, marginLeft: 'auto' }}>No filter — pick one on the left, or type under any column</span>
            )}
          </div>

      {renderGrid(shownActive, 'No working employees match these filters')}

      {/* User, 26 Nov 2026: inactive employees stay out of the sheet on screen
          until HR asks for them, in a list of their own. */}
      {inactiveAll > 0 && (
        <div style={{ marginTop: 14 }}>
          <button className={`btn btn-sm ${showInactive ? 'btn-primary' : 'btn-outline'}`} onClick={() => setShowInactive((v) => !v)}>
            <i className={`fas ${showInactive ? 'fa-eye-slash' : 'fa-user-slash'}`} />{' '}
            {showInactive ? 'Hide' : 'Show'} inactive employees ({inactiveAll})
            {inactiveErrors > 0 && <span style={{ color: showInactive ? undefined : 'var(--danger)' }}> · {inactiveErrors} with errors</span>}
          </button>
          {showInactive && (
            <div style={{ marginTop: 10, border: '1px solid var(--danger)', borderRadius: 8, padding: 10 }}>
              <div style={{ display: 'flex', gap: 16, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8, fontSize: 12 }}>
                <strong style={{ color: 'var(--danger)' }}><i className="fas fa-user-slash" /> Inactive employees · {monthText}</strong>
                <span style={muted}>Left or leaving this month, paid up to their last day. Processed in the same payroll as everyone else.</span>
                <span>{shownInactive.length} shown · net pay <strong>{fmt(sumOf(shownInactive, 'NET PAY'))}</strong></span>
              </div>
              {renderGrid(shownInactive, 'No inactive employees match these filters')}
            </div>
          )}
        </div>
      )}
        </div>
      </div>
      <div style={{ ...small, marginTop: 8 }}>
        Pick a check view (PF, ESIC, Days…) to see only the columns for that check; the badge by a name counts its problems in every column.
        Hover a column name for what it means, or a coloured cell for what looks wrong. Red stops Finalize; amber is a warning; blue is a note.
        The downloaded sheet has exactly these columns and figures.
      </div>
    </Modal>
  );
}
