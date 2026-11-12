import React, { useMemo } from 'react';
import { fmt } from '@/lib/helpers';
import { fmtYmd } from '@/lib/raniwalaPayroll';
import { salaryByMonth, salarySteps } from '@/lib/salaryIncrements';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const small = { fontSize: 11, color: 'var(--text-muted)' };
const money = (v) => (Number(v) ? fmt(v) : '—');
const signed = (v) => `${v > 0 ? '+' : '−'}${fmt(Math.abs(v))}`;

/** 'YYYY-MM' of today. */
export const thisMonthKey = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
};

/**
 * Every increment of one employee (newest first): increment date (effective
 * from), old → new gross and CTC, increment amount and %, where it was
 * entered. `revisions` = that employee's employee_salary_history rows.
 */
export function IncrementTable({ revisions }) {
  const steps = useMemo(() => salarySteps(revisions).filter((s) => s.kind === 'increment').reverse(), [revisions]);
  if (!steps.length) return <div style={{ color: 'var(--text-muted)', padding: '8px 0' }}>No increment on record yet.</div>;
  const fromTo = (a, b) => (Number(a) > 0 && Number(a) !== Number(b) ? <>{fmt(a)} → <strong>{money(b)}</strong></> : money(b));
  return (
    <div className="table-container">
      <table>
        <thead>
          <tr>
            <th>Increment Date</th>
            <th style={{ textAlign: 'right' }}>Gross</th>
            <th style={{ textAlign: 'right' }}>Increment Amount</th>
            <th style={{ textAlign: 'right' }}>CTC</th>
            <th>Entered</th>
          </tr>
        </thead>
        <tbody>
          {steps.map((s, i) => (
            <tr key={`${s.effective}-${i}`}>
              <td style={{ whiteSpace: 'nowrap' }}>
                <strong>{fmtYmd(s.effective)}</strong>
                <div style={small}>{MONTHS[Number(s.effective.slice(5, 7)) - 1]} {s.effective.slice(0, 4)} salary onwards</div>
              </td>
              <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                {fromTo(s.from.gross, s.to.gross)}
                {(s.to.actual_gross > 0 || s.from.actual_gross > 0) && <div style={small}>actual {fromTo(s.from.actual_gross, s.to.actual_gross)}</div>}
              </td>
              <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                {s.amount ? (<>
                  <strong style={{ color: 'var(--success)' }}>{signed(s.amount)}</strong>
                  {s.percent != null && <div style={{ ...small, color: 'var(--success)' }}>{s.percent.toFixed(1)}%</div>}
                </>) : <span style={small}>CTC only</span>}
              </td>
              <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                {fromTo(s.from.ctc, s.to.ctc)}
                {s.ctcAmount ? <div style={small}>{signed(s.ctcAmount)}</div> : null}
              </td>
              <td>
                {s.changed_at ? new Date(s.changed_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '—'}
                <div style={small}>{s.source}</div>
                {s.note && <div style={{ ...small, fontStyle: 'italic', whiteSpace: 'normal' }}>{s.note}</div>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** "was ₹x" under a figure that changed this month. */
function Was({ from, to }) {
  if (!(Number(from) > 0) || Number(from) === Number(to)) return null;
  return <div style={small}>was {fmt(from)}</div>;
}

/**
 * An employee's salary month by month (newest first): the gross and CTC each
 * month is paid on, and in the month a change takes effect what it was
 * before, by how much it moved and where the change came from.
 * `revisions` = that employee's employee_salary_history rows.
 */
export default function SalaryMonthwise({ revisions, maxHeight = '50vh' }) {
  const rows = useMemo(() => salaryByMonth(revisions, thisMonthKey()).reverse(), [revisions]);
  const hasActual = rows.some((r) => r.actual_gross > 0);
  const current = thisMonthKey();

  if (rows.length === 0) return <div style={{ color: 'var(--text-muted)', padding: '8px 0' }}>No salary on record yet.</div>;

  return (
    <div className="table-container" style={{ maxHeight, overflowY: 'auto' }}>
      <table>
        <thead>
          <tr>
            <th>Month</th>
            <th style={{ textAlign: 'right' }}>Monthly Gross</th>
            <th style={{ textAlign: 'right' }}>Monthly CTC</th>
            {hasActual && <th style={{ textAlign: 'right' }}>Actual Gross</th>}
            <th>Change in this month</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => {
            const c = r.change;
            const up = c?.kind === 'increment';
            const color = up ? 'var(--success)' : 'var(--danger)';
            return (
              <tr key={r.ym} style={c ? { background: up ? 'rgba(22, 163, 74, 0.07)' : 'rgba(220, 38, 38, 0.06)' } : undefined}>
                <td style={{ whiteSpace: 'nowrap' }}>
                  <strong>{MONTHS[r.month - 1]} {r.year}</strong>
                  {r.ym === current && <div style={small}>current month</div>}
                </td>
                <td style={{ textAlign: 'right' }}>
                  <strong>{money(r.gross)}</strong>
                  {c && <Was from={c.from.gross} to={r.gross} />}
                </td>
                <td style={{ textAlign: 'right' }}>
                  {money(r.ctc)}
                  {c && <Was from={c.from.ctc} to={r.ctc} />}
                </td>
                {hasActual && (
                  <td style={{ textAlign: 'right' }}>
                    {money(r.actual_gross)}
                    {c && <Was from={c.from.actual_gross} to={r.actual_gross} />}
                  </td>
                )}
                <td>
                  {!c ? <span style={small}>No change</span> : (
                    <>
                      <span style={{ color, fontWeight: 700 }}>
                        <i className={`fas fa-arrow-${up ? 'up' : 'down'}`} style={{ marginRight: 5 }} />
                        {up ? 'Increment' : 'Reduced'}
                        {c.amount !== 0 && ` ${signed(c.amount)}`}
                        {c.amount !== 0 && c.percent != null && ` (${Math.abs(c.percent).toFixed(1)}%)`}
                      </span>
                      {c.ctcAmount ? <div style={small}>CTC {signed(c.ctcAmount)}</div> : null}
                      <div style={small}>
                        {c.effective ? `From ${fmtYmd(c.effective)}` : ''}{c.source ? ` · ${c.source}` : ''}
                      </div>
                      {c.note && <div style={{ ...small, fontStyle: 'italic', whiteSpace: 'normal' }}>{c.note}</div>}
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
