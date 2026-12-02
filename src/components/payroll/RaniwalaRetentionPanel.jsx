import { useState, useEffect, useRef } from 'react';
import { showToast } from '@/components/Toast';
import { useOutletView } from '@/context/OutletViewContext';
import { fmt, monthLabel, fullName } from '@/lib/helpers';
import {
  RANIWALA_RULES, fmtYmd, retentionLastMonth, monthsThrough, retentionReview, retentionDecided,
} from '@/lib/raniwalaPayroll';
import { savePayrollSettings } from '@/services/payrollSettingsService';
import { fetchMonthRetention } from '@/services/payrollService';

const muted = { color: 'var(--text-muted)' };
const small = { fontSize: 11, ...muted };

/** None / 5% / 10% buttons. Shared with the Run Payroll table and Details pop-up. */
export function RetentionPicker({ value, disabled, onPick }) {
  return (
    <div style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden' }}>
      {RANIWALA_RULES.retentionOptions.map((p) => {
        const on = value === p;
        return (
          <button
            key={p} type="button" disabled={disabled} onClick={() => onPick(p)}
            style={{
              padding: '4px 10px', fontSize: 12, border: 'none', cursor: disabled ? 'not-allowed' : 'pointer',
              background: on ? 'var(--primary)' : 'transparent', color: on ? '#fff' : 'var(--text)',
              fontWeight: on ? 700 : 400, opacity: disabled && !on ? 0.5 : 1,
            }}
          >
            {p ? `${p}%` : 'None'}
          </button>
        );
      })}
    </div>
  );
}

const GROUP_BADGE = {
  taken: { cls: 'badge-success', text: 'Taken' },
  needs: { cls: 'badge-warning', text: 'Needs retention' },
  ended: { cls: 'badge-info', text: 'Ended' },
};

/**
 * One employee: rate and probation end date, each saved as soon as it is
 * changed (the date once a full date is typed). The payroll above uses the
 * saved values for this month and every month until probation completes.
 */
function RetentionRow({ row, review, outletName, tenant, year, month, prev, slipAmount, readOnly, onSettingsSaved, onTouched }) {
  const { emp, settings, pay } = row;
  const ret = pay.retention;
  const [date, setDate] = useState(settings?.probation_end_date || '');
  const [status, setStatus] = useState('idle'); // idle | saving | saved | error
  const savedDate = useRef(settings?.probation_end_date || '');

  // Another screen (table picker, Details pop-up) saved a new date.
  useEffect(() => {
    const now = settings?.probation_end_date || '';
    if (now !== savedDate.current) { savedDate.current = now; setDate(now); }
  }, [settings?.probation_end_date]);

  const save = async (patch) => {
    setStatus('saving');
    onTouched(emp.id);
    const { data, error } = await savePayrollSettings(tenant.id, emp.id, patch);
    if (error) {
      setStatus('error');
      return showToast('Could not save: ' + error.message, 'error');
    }
    if ('probation_end_date' in patch) savedDate.current = data.probation_end_date || '';
    setStatus('saved');
    onSettingsSaved(data);
  };

  const badDate = !!date && !!emp.join_date && date <= emp.join_date;
  useEffect(() => {
    if (readOnly || date === savedDate.current) return undefined;
    if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
    if (badDate) { setStatus('error'); return undefined; }
    const t = setTimeout(() => save({ probation_end_date: date || null }), 600);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [date, badDate, readOnly]);

  const last = retentionLastMonth(ret.probationEnd);
  const left = monthsThrough(year, month, last);
  const amount = slipAmount ?? ret.amount;
  const fromMonths = !settings?.probation_end_date && ret.probationEnd;

  return (
    <tr>
      <td>
        <div className="emp-name">{fullName(emp)}</div>
        <div className="emp-role">{[emp.employee_id, emp.department, outletName].filter(Boolean).join(' · ')}</div>
      </td>
      <td style={{ whiteSpace: 'nowrap' }}>{fmtYmd(emp.join_date)}</td>
      <td style={{ minWidth: 200 }}>
        <span className={`badge ${GROUP_BADGE[review?.group]?.cls || 'badge-secondary'}`}>{GROUP_BADGE[review?.group]?.text || 'No retention'}</span>
        {review?.reason && <div style={{ ...small, marginTop: 4 }}>{review.reason}</div>}
      </td>
      <td>
        <RetentionPicker value={ret.chosen} disabled={readOnly || status === 'saving'}
          onPick={(p) => { if (p !== ret.chosen || !retentionDecided(settings)) save({ retention_percent: p }); }} />
        {prev && <div style={small}>Last month: {prev.percent ? `${prev.percent}% · ` : ''}{fmt(prev.amount)}</div>}
      </td>
      <td>
        <input type="date" className="form-input" value={date} disabled={readOnly}
          min={emp.join_date || undefined}
          onChange={(e) => setDate(e.target.value)}
          style={{ padding: '4px 8px', fontSize: 12, width: 150, borderColor: badDate ? 'var(--danger)' : undefined }} />
        <div style={{ ...small, color: badDate ? 'var(--danger)' : small.color }}>
          {badDate ? 'Must be after the joining date — not saved'
            : fromMonths ? `Blank: joining + ${Number(emp.probation_months) > 0 ? emp.probation_months : RANIWALA_RULES.probationMonths} months = ${fmtYmd(ret.probationEnd)} · a later date extends probation`
              : !date && ret.chosen ? 'Fill to start the retention' : ''}
        </div>
      </td>
      <td style={{ whiteSpace: 'nowrap', color: amount ? 'var(--danger)' : undefined }}>
        {amount ? `-${fmt(amount)}` : '—'}
        {amount ? <div style={small}>{ret.percent || ''}{ret.percent ? '% of earned gross' : ''}</div> : null}
      </td>
      <td style={{ whiteSpace: 'nowrap' }}>
        {ret.chosen && last && left > 0
          ? <>{monthLabel(last.month, last.year)}<div style={small}>{left} month{left === 1 ? '' : 's'} incl. {monthLabel(month, year)}</div></>
          : <span style={muted}>—</span>}
      </td>
      <td style={{ width: 24, fontSize: 12 }}>
        {status === 'saving' && <i className="fas fa-spinner fa-spin" style={muted} title="Saving" />}
        {status === 'saved' && <i className="fas fa-check" style={{ color: 'var(--success)' }} title="Saved" />}
        {status === 'error' && <i className="fas fa-exclamation-circle" style={{ color: 'var(--danger)' }} title="Not saved" />}
      </td>
    </tr>
  );
}

/**
 * Retention panel on Raniwala Run Payroll: who has retention taken this
 * month, who still needs it set (incl. those whose retention last month has
 * no rate now, and new joiners), and whose retention has ended. Rate and
 * probation end date are filled here and saved automatically; the payroll
 * takes retention every month until the month before probation completes.
 * Follows the month picked on the page, so later months can be checked too.
 */
export default function RaniwalaRetentionPanel({ tenant, month, year, rows, processed, readOnly, leavers = {}, onSettingsSaved }) {
  const { outletProfileIds, outlets } = useOutletView();
  const [prevByEmp, setPrevByEmp] = useState({});
  const [tab, setTab] = useState(null);
  const [open, setOpen] = useState(true);
  const [touched, setTouched] = useState(() => new Set());

  // Last month's processed payslips: whose retention would stop if not set.
  useEffect(() => {
    if (!tenant?.id) return undefined;
    let live = true;
    const pm = month === 0 ? 11 : month - 1;
    const py = month === 0 ? year - 1 : year;
    fetchMonthRetention(tenant.id, pm, py).then(({ data }) => { if (live) setPrevByEmp(data || {}); });
    return () => { live = false; };
  }, [tenant?.id, month, year]);

  useEffect(() => { setTouched(new Set()); }, [month, year, tab]);

  const outletName = Object.fromEntries((outlets || []).map((o) => [o.id, o.name]));
  const slipRet = processed
    ? Object.fromEntries((processed.payslips || []).map((s) => {
      const b = typeof s.breakdown === 'string' ? JSON.parse(s.breakdown || '{}') : (s.breakdown || {});
      return [s.profile_id, Number(b?.raniwala?.retentionAmount) || 0];
    }))
    : null;

  const items = rows
    .filter((r) => !outletProfileIds || outletProfileIds.has(r.emp.id))
    .map((r) => {
      const prev = prevByEmp[r.emp.id] || null;
      let review = retentionReview({ emp: r.emp, retention: r.pay.retention, prev, year, month, decided: retentionDecided(r.settings) });
      // Leaving this month: nothing to start for them.
      if (review?.group === 'needs' && leavers[r.emp.id]) review = null;
      return { row: r, prev, review };
    });
  const groups = { needs: [], taken: [], ended: [] };
  items.forEach((it) => { if (it.review) groups[it.review.group].push(it); });
  const takenTotal = groups.taken.reduce((s, it) => s + ((slipRet ? slipRet[it.row.emp.id] : it.row.pay.retention.amount) || 0), 0);

  // Opens on who still needs retention only (HR, 26 Nov 2026): employees with
  // a rate filled are saved and taken every month until probation ends, so
  // they are listed only when the Taken tab is opened.
  const current = tab ?? 'needs';
  // A row edited in this tab stays listed (with its new status) until the tab changes.
  const list = items
    .filter((it) => it.review?.group === current || touched.has(it.row.emp.id))
    .sort((a, b) => {
      if (current === 'needs') return String(b.row.emp.join_date || '').localeCompare(String(a.row.emp.join_date || ''));
      return (outletName[a.row.emp.outlet_id] || '').localeCompare(outletName[b.row.emp.outlet_id] || '')
        || fullName(a.row.emp).localeCompare(fullName(b.row.emp));
    });
  const markTouched = (id) => setTouched((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
  const monthText = monthLabel(month, year);

  const tabs = [
    ['needs', `Needs retention · ${monthText} joiners (${groups.needs.length})`],
    ['taken', `Taken (${groups.taken.length}${takenTotal ? ` · ${fmt(takenTotal)}` : ''})`],
    ['ended', `Ended (${groups.ended.length})`],
  ];

  return (
    <div className="card" style={{ marginBottom: 16, borderColor: groups.needs.length ? 'var(--warning)' : undefined }}>
      <div className="card-header">
        <div>
          <h3 style={{ margin: 0 }}>Retention · {monthText}</h3>
          <div style={{ fontSize: 12, ...muted, marginTop: 2 }}>
            Pick the rate and the probation end date here — saved as you change them. Payroll takes the retention every month
            until the month before probation completes, then stops by itself.
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          {groups.needs.length > 0 && <span className="badge badge-warning">{groups.needs.length} need retention</span>}
          <button className="btn btn-outline btn-sm" onClick={() => setOpen((v) => !v)}>
            <i className={`fas fa-chevron-${open ? 'up' : 'down'}`} /> {open ? 'Hide' : 'Show'}
          </button>
        </div>
      </div>
      {open && (
        <>
          {processed && (
            <div style={{ padding: '10px 20px', borderBottom: '1px solid var(--border)', fontSize: 13, background: 'var(--warning-light)' }}>
              <i className="fas fa-lock" style={{ marginRight: 8 }} />
              {monthText} is processed: its payslips keep the retention they took. Changes here count from the next payroll month
              (or Revert and process again).
            </div>
          )}
          <div style={{ display: 'flex', gap: 8, padding: '12px 20px', borderBottom: '1px solid var(--border)', flexWrap: 'wrap' }}>
            {tabs.map(([key, label]) => (
              <button key={key} className={`btn btn-sm ${current === key ? 'btn-primary' : 'btn-outline'}`} onClick={() => setTab(key)}>{label}</button>
            ))}
          </div>
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Employee</th>
                  <th>Joined</th>
                  <th>Status</th>
                  <th>Retention</th>
                  <th>Probation end date</th>
                  <th>{monthText}</th>
                  <th>Taken till</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list.length === 0 && (
                  <tr><td colSpan={8} style={{ textAlign: 'center', padding: 24, ...muted }}>
                    {current === 'needs'
                      ? <>Every {monthText} joiner has retention filled.{groups.taken.length > 0 && ` ${groups.taken.length} employee${groups.taken.length === 1 ? '' : 's'} with retention filled are under Taken — it is taken every month until their probation ends.`}</>
                      :current === 'taken' ? `No retention is taken in ${monthText}.` : 'No retention has ended.'}
                  </td></tr>
                )}
                {list.map((it) => (
                  <RetentionRow
                    key={it.row.emp.id}
                    row={it.row} review={it.review} prev={it.prev}
                    outletName={outletName[it.row.emp.outlet_id]}
                    tenant={tenant} year={year} month={month}
                    slipAmount={slipRet ? (slipRet[it.row.emp.id] || 0) : null}
                    readOnly={readOnly}
                    onSettingsSaved={onSettingsSaved}
                    onTouched={markTouched}
                  />
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
