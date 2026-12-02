import { useMemo, useState } from 'react';
import { showToast } from '@/components/Toast';
import { setSandwichExemptDates } from '@/services/leaveService';

/**
 * Settings › Sandwich Rule: HR picks a date range inside one month and takes
 * it out of the sandwich rule (e.g. Diwali 8 - 11 Nov 2026, when the company
 * allows the days off). Applies to every employee of the company. The list
 * lives in tenants.sandwich_exempt_dates, which Run Payroll, the attendance
 * screens, the Master Report and the mobile app all read (20261115_1).
 */
const fmt = (d) => new Date(`${d}T00:00:00`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const monthLabel = (ym) => new Date(`${ym}-01T00:00:00`).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const lastDay = (ym) => {
  const [y, m] = ym.split('-').map(Number);
  return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
};

export default function SandwichExemptDates({ dates = [], onChanged }) {
  const today = new Date();
  const [month, setMonth] = useState(`${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [busy, setBusy] = useState(false);

  // Exempt dates grouped by month, newest month first.
  const byMonth = useMemo(() => {
    const groups = {};
    [...dates].sort().forEach((d) => { (groups[d.slice(0, 7)] ||= []).push(d); });
    return Object.entries(groups).sort((a, b) => b[0].localeCompare(a[0]));
  }, [dates]);

  const pickMonth = (ym) => { setMonth(ym); setFrom(''); setTo(''); };

  const run = async (fromDate, toDate, exempt) => {
    const range = fromDate === toDate ? fmt(fromDate) : `${fmt(fromDate)} to ${fmt(toDate)}`;
    const ask = exempt
      ? `Take ${range} out of the sandwich rule for all employees?\n\nThese days stay paid off days. Leave or absent days around them will not turn them into leave / absent, and any Earned Leave or Comp Off already charged for them goes back to the employee with a notice.`
      : `Put ${range} back in the sandwich rule?\n\nLeave on both sides will charge these days again, as on approval.`;
    if (!window.confirm(ask)) return;
    setBusy(true);
    const { data, error } = await setSandwichExemptDates(fromDate, toDate, exempt);
    setBusy(false);
    if (error) return showToast(error.message, 'error');
    if (exempt) {
      const back = data?.given_back || 0;
      showToast(back
        ? `Removed from the sandwich rule. ${back} leave day${back === 1 ? '' : 's'} given back to ${data.employees} employee${data.employees === 1 ? '' : 's'}.`
        : 'Removed from the sandwich rule.', 'success');
      setFrom(''); setTo('');
    } else {
      showToast('Back in the sandwich rule.', 'success');
    }
    onChanged?.();
  };

  const submit = () => {
    if (!from) return showToast('Pick the from date', 'error');
    const end = to || from;
    if (end < from) return showToast('The to date is before the from date', 'error');
    run(from, end, true);
  };

  return (
    <div style={{ marginTop: 10, padding: 12, border: '1px solid var(--border-light)', borderRadius: 8, background: 'var(--surface-hover)' }}>
      <div style={{ fontWeight: 600, fontSize: 13, marginBottom: 2 }}>Days out of the sandwich rule</div>
      <div className="form-hint" style={{ marginBottom: 10 }}>
        For days the company allows off (e.g. Diwali). Pick a month, then the days. For all employees: they stay paid
        off days on the web, in payroll and in the app.
      </div>

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'flex-end' }}>
        <div className="form-group" style={{ margin: 0 }}>
          <label className="form-label">Month</label>
          <input className="form-input" type="month" value={month} onChange={(e) => e.target.value && pickMonth(e.target.value)} />
        </div>
        <div className="form-group" style={{ margin: 0 }}>
          <label className="form-label">From</label>
          <input className="form-input" type="date" value={from} min={`${month}-01`} max={lastDay(month)}
            onChange={(e) => { setFrom(e.target.value); if (to && to < e.target.value) setTo(''); }} />
        </div>
        <div className="form-group" style={{ margin: 0 }}>
          <label className="form-label">To</label>
          <input className="form-input" type="date" value={to} min={from || `${month}-01`} max={lastDay(month)}
            onChange={(e) => setTo(e.target.value)} />
        </div>
        <button type="button" className="btn btn-primary btn-sm" disabled={busy || !from} onClick={submit}>
          {busy ? 'Saving…' : 'Remove sandwich rule'}
        </button>
      </div>

      {byMonth.length > 0 && (
        <div style={{ marginTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {byMonth.map(([ym, list]) => (
            <div key={ym}>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4 }}>{monthLabel(ym)}</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {list.map((d) => (
                  <span key={d} className="badge" style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 8px', borderRadius: 999, background: 'var(--primary-light)', color: 'var(--primary)', fontSize: 12 }}>
                    {fmt(d)}
                    <button type="button" title="Put this day back in the sandwich rule" disabled={busy}
                      onClick={() => run(d, d, false)}
                      style={{ border: 0, background: 'transparent', color: 'inherit', cursor: 'pointer', padding: 0, lineHeight: 1 }}>
                      <i className="fas fa-times" />
                    </button>
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
